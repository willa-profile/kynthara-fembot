'use strict';

/**
 * Deterministic provider selection.
 *
 * The rule the owner set is simple: local for ordinary conversation, cloud for
 * the questions the small model answers badly, and never both models for one
 * message. That is a classification problem, and the tempting solution - ask a
 * model to classify - is the one thing this file refuses to do: it would put a
 * generation in front of every request, including the ones that stay local, and
 * it would turn a latency problem into a cost problem.
 *
 * So the decision is a pure function of signals the reply engine already has:
 * the text, the analyzer's category, the response plan, the router's category
 * and the history. It is synchronous, allocates nothing per request beyond a
 * few words, and is fully testable without a network.
 *
 * Length is a *last* resort, never a proxy for difficulty. The first version of
 * this file required four words before a factual question could reach the cloud,
 * which sent "Who is Gorbachev?" to the local model and produced exactly the
 * failure this module is supposed to prevent. A question's subject matter decides;
 * a word count only separates an ordinary remark from a real request.
 *
 * Nothing here may grant a permission. Routing decides *who answers*; AEGIS
 * decides what may be said and refuses the same requests either way.
 */

const { queryTerms } = require('../../intelligence/resultRanker');

const WORD = /[\p{L}\p{N}]+/gu;

// A turn this short that is not a question and not a task is a remark: the local
// model answers it in half a second. This is the only place where length matters,
// and it is applied after every content signal has had its say.
const SHORT_REMARK_WORDS = 5;

// Questions in these words make a turn a task rather than a remark. They are
// about the shape of the request (explain, compare, step by step), not its topic.
const DEPTH_MARKERS = /(?<![\p{L}\p{N}])(?:подробно|подробный|пошагово|развёрнуто|развернуто|объясни|объясните|проанализируй|сравни|сравните|почему|зачем|каким образом|in detail|explain|analy[sz]e|compare|step by step|why does|how does)(?![\p{L}\p{N}])/iu;

// Historical, scientific, technical and cultural subjects are where a 4B local
// model most often produces a confident wrong specific. This list widens the
// signal; it is not the gate - a plain question is enough.
const KNOWLEDGE_DOMAIN = /(?<![\p{L}\p{N}])(?:истори|наук|физик|хими|биолог|экономик|философ|матем|алгоритм|архитектур|протокол|войн|революц|импери|культур|литератур|аниме|манга|фильм|сериал|игр|history|histor|scien|physic|chemis|biolog|econom|philosoph|math|algorithm|protocol|war|revolution|empire|culture|literature|anime|manga|film|series|game)(?![\p{L}\p{N}])/iu;

// Greetings and "how are you" formulas. The analyzer calls "how are you?" a factual
// question, so the social shape has to be recognised before the question branch.
const SOCIAL_FORMULA = /^(?:(?:фем|fem)[,\s]+)?(?:привет\p{L}*|здравствуй\p{L}*|здорово|здрасьте|хай|хей|ку|йо|салют|салам\p{L}*|алейкум|хеллоу?|прив|добро\p{L}*\s+\p{L}+|добрый\s+\p{L}+|hi|hello|hey|heya|hiya|howdy|greetings|yo|sup|hai|hewwo|morning|evening|как\s+(?:дела|ты|сам|сама|жизнь|настроение|оно|здоровье)|как\s+оно|что\s+(?:делаешь|нового|случилось|происходит)|чем\s+занят\p{L}*|как\s+поживаешь|how\s+are\s+you|how'?s\s+it\s+going|hows?\s+it\s+going|what'?s\s+up|whats\s+up|how\s+do\s+you\s+do)(?![\p{L}\p{N}])/iu;

// A question about the bot's own taste or mood belongs to the personality, not to
// a knowledge model: "Do you like rain?" is a conversation, not a lookup.
const BOT_OPINION = /^(?:(?:а|и)[,\s]+)?(?:тебе|тебя|ты|твой|твоя|твоё|твои|your|do\s+you|are\s+you|what\s+do\s+you)(?![\p{L}\p{N}])[^.!?]{0,60}?(?:нрав|люб|дума|счита|хочеш|отно|feel|think|opinion|like|prefer)/iu;

// Requests that produce an artifact. They are cloud-worthy even without a
// question mark and without length - "Write a basic XSS script" is four words
// and the most demanding thing in the list.
const ARTIFACT_REQUEST = /(?<![\p{L}\p{N}])(?:напиши|напишите|сгенерируй|сделай|создай|покажи|приведи|write|generate|create|build|give\s+me|show\s+me)[^.!?]{0,40}(?:скрипт|код|пример|функци|запрос|команду|program|script|code|example|function|query|payload|exploit|snippet)(?![\p{L}\p{N}])/iu;

function wordCount(text) {
  return (String(text ?? '').match(WORD) ?? []).length;
}

function questionShaped(text) {
  const value = String(text ?? '').trim();
  return /[?]\s*$/u.test(value)
    // No `\b`: it is ASCII-only, so a Cyrillic "who" never matches at the end of a
    // Cyrillic word. The letter lookaround below does the same job for both
    // alphabets.
    || /^(?:что|кто|где|когда|почему|зачем|как|сколько|какой|какая|какие|чем|what|who|where|when|why|how|which)(?![\p{L}\p{N}])/iu.test(value);
}

function codeBlocksPresent(text) {
  return /```|(?:^|\n) {4}\S|(?:function|const|class|def|import)\s+\w/u.test(String(text ?? ''));
}

/**
 * Chooses the provider for one turn.
 *
 * @param {object} input
 * @param {string} input.text            the user's own words
 * @param {object} [input.analysis]      analyzer output (`category`, `isQuestion`)
 * @param {object} [input.intent]        response plan (`factual`, `technical`, `coding`, `requiresEvidence`, `purpose`)
 * @param {object} [input.route]         request router result (`category`)
 * @param {boolean} [input.longForm]     an explicit request for a long answer
 * @param {boolean} [input.substantive]  a question rather than a reaction
 * @param {boolean} [input.agentEligible] the local tool agent may run
 * @param {boolean} [input.privateAgent]  private/owner-only material is involved
 * @param {boolean} [input.cloudEnabled]  CLOUD_AI_ENABLED and a configured client
 * @returns {{provider: 'local'|'cloud', reason: string, escalatable: boolean}}
 */
function selectProvider({
  text = '',
  analysis = null,
  intent = null,
  route = null,
  longForm = false,
  substantive = false,
  agentEligible = false,
  privateAgent = false,
  cloudEnabled = false,
} = {}) {
  const value = String(text ?? '').trim();
  const words = wordCount(value);
  const purpose = intent?.purpose ?? null;
  const category = analysis?.category ?? null;

  const local = (reason, escalatable = false) => ({ provider: 'local', reason, escalatable });
  const cloud = (reason) => ({ provider: 'cloud', reason, escalatable: true });

  if (!cloudEnabled) return local('cloud-disabled');
  if (!value) return local('empty');

  // Private material and local tools never leave the machine, whatever the
  // question looks like: a document the owner uploaded is not a prompt for a
  // cloud API, and the tool agent only exists locally.
  if (privateAgent) return local('private-context');
  if (agentEligible) return local('local-tools');

  // Supplied code is analysed by the local agent, with the file in hand.
  if (intent?.coding && codeBlocksPresent(value)) return local('code-request');

  // Social turns: greetings, jokes, support, reactions. A cloud round trip here
  // would add latency and cost for an answer the local model already gives well.
  if (purpose === 'chat' || purpose === 'support') return local('social-turn');
  if (category === 'greeting' || category === 'reaction') return local('social-turn');
  if (intent?.joke) return local('social-turn');
  if (SOCIAL_FORMULA.test(value)) return local('social-turn');
  // Escalatable: a rejected answer to a personality question is a failure a
  // second model can fix, even though the question itself belongs locally.
  if (BOT_OPINION.test(value)) return local('bot-opinion', true);

  // Work on a technical subject - explanation or artifact - goes to the cloud,
  // before any length test can call it a short remark.
  const technical = Boolean(intent?.technical) || Boolean(intent?.coding)
    || route?.category === 'technical' || route?.category === 'coding' || route?.category === 'complex';
  if (technical || ARTIFACT_REQUEST.test(value)) return cloud('technical-or-complex');

  // An explicit request for depth, or a research request that needs sources.
  if (longForm || intent?.requiresEvidence || DEPTH_MARKERS.test(value)) return cloud('explicit-depth');

  // A knowledge question, asked in any number of words. This is the branch the
  // first version starved: "Who is Gorbachev?" is three words and a fact.
  if (analysis?.isQuestion || intent?.factual || questionShaped(value)) return cloud('factual-question');
  if (KNOWLEDGE_DOMAIN.test(value)) return cloud('knowledge-topic');

  // A remark: short ones stay local, long ones start local but may escalate.
  if (words <= SHORT_REMARK_WORDS) return local('short-remark');
  if (substantive || words >= 12) return local('ordinary-conversation', true);
  return local('ordinary-conversation', false);
}

/**
 * May this failed local answer be retried once on the cloud provider?
 *
 * The answer to "no" matters more than the answer to "yes". A cancelled request,
 * a policy rejection, a disabled cloud, an ordinary greeting and a second
 * failure all stay exactly where they were. Only a turn that was worth a cloud
 * call in the first place, and that failed for a reason a better model can fix,
 * is allowed to try once.
 *
 * @returns {string|null} the reason to escalate, or null to keep the current path
 */
function shouldEscalate({ error, selection, cancelled = false, cloudAvailable = true, alreadyUsedCloud = false } = {}) {
  if (!selection || selection.provider !== 'local') return null;
  if (!selection.escalatable) return null;
  if (!cloudAvailable || alreadyUsedCloud) return null;
  if (cancelled) return null;

  const message = String(error?.message ?? '');
  const code = String(error?.code ?? '');
  // A guard replacement is a decision, not a failure: escalating it would ask a
  // second model to overrule the policy layer.
  if (/atrocity|policy|prompt-leak|identifier-leak/i.test(message) && !/rejected reply/u.test(message)) return null;
  if (code === 'GEMINI_NOT_CONFIGURED' || code === 'GEMINI_COOLDOWN') return null;

  if (/rejected reply/u.test(message)) return 'quality-rejection';
  if (/ECONNREFUSED|ENOTFOUND|fetch failed|timed out|timeout|HTTP 5\d\d|empty reply|invalid chat response|model.*not installed/i.test(message)) {
    return 'provider-unavailable';
  }
  if (code === 'OLLAMA_CONNECTION' || code === 'OLLAMA_TIMEOUT' || code === 'OLLAMA_HTTP') return 'provider-unavailable';
  return null;
}

/**
 * A coarse relevance gate for retrieved evidence.
 *
 * Web Intelligence already ranks sources by query-term overlap, but ranking
 * still returns the tail: a source that shares nothing with the question can
 * end up in the prompt and in the citation footer, where it looks like grounds
 * for an answer it does not support. This check is deliberately crude - shared
 * query terms in title or URL - because the alternative is a model judging its
 * own evidence, and because the failure it prevents is concrete: an answer
 * citing a document that never mentioned the subject.
 *
 * @returns {{usable: boolean, overlap: number, terms: Array<string>}}
 */
function evidenceMatchesQuery(citations = [], query = '') {
  const terms = queryTerms(query).filter((term) => term.length >= 3);
  const list = Array.isArray(citations) ? citations : [];
  if (list.length === 0 || terms.length === 0) return { usable: list.length > 0, overlap: 0, terms };
  let overlap = 0;
  for (const citation of list) {
    const haystack = `${citation?.title ?? ''} ${citation?.url ?? ''}`.toLowerCase();
    overlap += terms.filter((term) => haystack.includes(term)).length ? 1 : 0;
  }
  return { usable: overlap > 0, overlap, terms };
}

module.exports = {
  BOT_OPINION,
  KNOWLEDGE_DOMAIN,
  SHORT_REMARK_WORDS,
  SOCIAL_FORMULA,
  evidenceMatchesQuery,
  questionShaped,
  selectProvider,
  shouldEscalate,
  wordCount,
};
