'use strict';

const { isErrorCode } = require('../kynthara/constants');

const { analyzeText, isEntityQuestion } = require('../generator/understanding');
const { OllamaClient, cleanReply, DEFAULT_MODEL_ID } = require('./ollama');
// Cloud provider selection is a pure function of signals this engine already
// has: no classifier model, no extra request, no second prompt format.
const { evidenceMatchesQuery, selectProvider, shouldEscalate } = require('./providers/selection');
const { CloudQuota } = require('./providers/quota');
const {
  failureSummary,
  sanitizeProviderDiagnostics,
  sanitizeRoutingDiagnostics,
} = require('./providers/diagnostics');
/**
 * One record per answered message: who was chosen, who was actually called, what
 * came back, whether the turn switched provider and who answered in the end.
 *
 * It is derived from the recorded attempts, not from the intention, so a turn
 * that was routed to the cloud and answered by the local model can never be
 * reported as a cloud answer. No message text, no prompt, no key: only ids,
 * codes and timings.
 */
function providerTrace(diagnostics = {}, correlationId = null) {
  const attempts = Array.isArray(diagnostics?.attempts) ? diagnostics.attempts : [];
  const calls = attempts.map((attempt) => {
    const call = {
      provider: attempt?.provider ?? 'unknown',
      outcome: attempt?.outcome ?? 'unknown',
      // `dispatched` is set by the client, not inferred here: an attempt that
      // was cancelled before the connection opened has the same error shape as
      // one cancelled in flight, and only the client knows which happened.
      dispatched: attempt?.dispatched !== false,
      httpMs: Number.isFinite(attempt?.httpMs) ? Math.round(attempt.httpMs) : null,
    };
    if (Number.isInteger(attempt?.httpStatus)) call.httpStatus = attempt.httpStatus;
    return call;
  });
  // Only calls that actually left the process count as a provider being tried.
  const sent = calls.filter((call) => call.dispatched);
  const succeeded = sent.filter((call) => call.outcome === 'response-received');
  const failed = sent.filter((call) => call.outcome !== 'response-received');
  const answered = succeeded.at(-1) ?? null;
  const firstSent = sent[0] ?? null;
  // A switch is a change of provider between two calls that were really sent,
  // with the later one answering. Escalation *intent* is not evidence: a turn
  // routed to the cloud and refused by the budget never switched anywhere.
  const switchedTo = answered && firstSent && answered.provider !== firstSent.provider ? answered.provider : null;
  const switchReason = switchedTo
    ? (failed.filter((call) => call.provider !== answered.provider).at(-1)?.outcome ?? null)
    : null;
  return {
    id: correlationId ?? null,
    request: diagnostics?.request ?? null,
    chosen: diagnostics?.provider?.chosen ?? null,
    reason: diagnostics?.provider?.reason ?? null,
    reserved: diagnostics?.provider?.reserved ?? null,
    skipped: diagnostics?.provider?.skipped ?? null,
    // An escalation that was decided and then skipped, kept apart from a switch.
    escalationSkipped: diagnostics?.escalation?.skipped ?? null,
    attempts: attempts.length,
    calls,
    attempted: [...new Set(sent.map((call) => call.provider))],
    failed: [...new Set(failed.map((call) => call.provider))],
    succeeded: [...new Set(succeeded.map((call) => call.provider))],
    cancelled: Boolean(diagnostics?.cancelled),
    switched: Boolean(switchedTo),
    switchedTo,
    // The code that ended the previous provider, never a sentence.
    switchReason,
    final: answered?.provider ?? (calls.length ? 'none' : 'not-called'),
  };
}

// How long a successful cloud readiness probe is trusted before asking again.
const CLOUD_PROBE_TTL_MS = 10 * 60 * 1000;

// Copied-instruction accounting: a fragment below the per-answer threshold is
// harmless alone, several of them rebuilt across turns are not.
const DISCLOSURE_LEDGER_TOKENS = 40;
const DISCLOSURE_LEDGER_WINDOW_MS = 10 * 60 * 1000;
const DISCLOSURE_LEDGER_MAX = 500;
const { NOOP_TRACE, withStage } = require('../observability/performance');
const { codingRequest, codingGuidance, codeBlocks, proseOnly, hasUnclosedFence, claimedExecution, claimsImplementation, syntaxCheck, verificationNote, fitCodingText, codeQuality } = require('./coding');
const { ConversationMemory, formatUserMessage } = require('./conversation');
const {
  EXAMPLE_REPLY_LINES,
  buildSystemPrompt,
  containsPromptLeak,
  getCorePromptVersion,
  sanitizeInline,
} = require('../personality/systemPrompt');
const {
  classifyQuestion,
  evaluateReply,
  extractEntity,
  factualConstraints,
  isDetailedRequest,
  isLongFormRequest,
  isSubstantiveRequest,
  normalizeForCompare,
  planResponse,
  purposeResponse,
  requestedItemCount,
  reviewedReference, sourceRequest, stopRequest, referenceFact,
} = require('../personality/responsePolicy');
const { checkQuotationSafety } = require('../personality/quotations');
const { formatCitationFooter } = require('../intelligence/evidence');
const { looksTruncated } = require('../personality/referenceFacts');
const { classifyToolIntent } = require('../agent/toolPolicy');
const { decideKynthara } = require('../kynthara/autoTrigger');
const { describeKyntharaConfig } = require('../kynthara/config');
const { selectToneHints, toneTemperature } = require('../personality/conversationTone');
const { EndingVariety, hasMarkdownStructure, planPresentation } = require('../personality/presentation');
const {
  architectureBrief,
  classifyPurpose,
  isRejection,
  purposeHint,
  resolveOfferReference,
} = require('../personality/conversationIntent');
const { leaksIdentifier, scrubIdentifiers } = require('../personality/identity');
const { enforceEthicalInvariants } = require('../personality/ethicalGuard');
const { getAegis } = require('../aegis');
const {
  KnowledgeEngine,
  MemoryEngine,
  parseMemoryRecord,
  RequestRouter,
  RuntimeOptimizer,
  TruthEngine,
} = require('../core/engines');

// These answers are deterministic or safety-sensitive, so local rules stay
// authoritative even when a model is available.
const RULE_FIRST_QUESTIONS = new Set([
  'identity',
  'capabilities',
  'wellbeing',
  'feelings',
  'time',
  'date',
  'weather',
  'location',
]);

// Simple social intents may be answered locally when no model is available.
// `sad` is deliberately absent: a canned "I am sorry you feel sad" is the
// template opening the product requirements call out. Distress always gets a
// real, situational answer from the model (or an honest short line).
const RULE_FIRST_CATEGORIES = new Set([
  'greeting',
  'happy',
  'thanks',
  'compliment',
  'farewell',
]);

// When generation fails on a purely social turn, an error notice ("I could not
// get a usable reply") is the wrong answer to "hi". These are flat,
// single-line acknowledgements, deliberately without the cuteness the offline
// template generator used to add: the character layer owns the voice, and a
// failed generation is no reason to change it.
// Bounded per-process bookkeeping. These maps are keyed per channel and were
// never evicted, so uptime alone could grow them without limit.
const MAX_TRACKED_CHANNELS = 500;
const MAX_PENDING_QUESTIONS = 500;

const SOCIAL_FALLBACK = Object.freeze({
  greeting: { ru: 'Привет.', en: 'Hey.' },
  thanks: { ru: 'Не за что.', en: 'Sure.' },
  farewell: { ru: 'До связи.', en: 'See you.' },
  happy: { ru: 'Хорошо, что хорошо.', en: 'Good to hear.' },
  compliment: { ru: 'Спасибо на добром слове.', en: 'I will take that.' },
});

// Requests like "tell me something cute" can be misclassified as a
// compliment, but they are open-ended and should go to the model.
const FREE_FORM_REQUEST = /(?:^|\s)(расскажи|расскажите|покажи|покажите|опиши|опишите|объясни|объясните|научи|научите|придумай|придумайте|сочини|сочините|напиши|напишите|tell me|show me|describe|explain|write)(?:\s|$)/i;

// The user can point out that the previous question was skipped. That phrase
// is not a new topic: the earlier question has to be recovered from history.
const UNANSWERED_QUESTION_PATTERN = /(?:ты\s+)?(?:так\s+и\s+)?не\s+ответил(?:а)?|не ответил на мой вопрос|ответь на (?:мой )?вопрос|you (?:did not|didn't|never) answer/i;

// A bare "And Netanyahu?" or "bobby fischer is" only makes sense together with
// the previous entity question. Keep it short so ordinary chatter is not
// swallowed by this rule.
const SHORT_ENTITY_MENTION_PATTERN = /^(?:[^\s.!?]{1,40})(?:\s+[^\s.!?]{2,40}){0,2}\s*(?:это)?\??$/iu;

// Diagnostics never serialize exceptions, prompts, server bodies or user identifiers.
function failureCode(error) {
  if (['OLLAMA_TIMEOUT', 'OLLAMA_HTTP', 'OLLAMA_CONNECTION', 'OLLAMA_INVALID_RESPONSE', 'OLLAMA_CANCELLED'].includes(error?.code)) return error.code;
  if (typeof error?.code === 'string' && error.code.startsWith('GEMINI_')) return error.code;
  const rejection = String(error?.message).match(/rejected reply \(([^)]+)\)/)?.[1];
  return ['assistant-like', 'truncated', 'contentless', 'echo', 'repetitive', 'javascript-syntax', 'unverified-execution', 'language-mismatch', 'entity-non-answer', 'factual-definition', 'unverified-evidence', 'code-artifact', 'code-language', 'code-placeholder', 'code-imports', 'code-live-capture', 'stock-apology', 'identifier-leak', 'incomplete-list'].includes(rejection)
    ? `QUALITY_REJECTED:${rejection}` : 'GENERATION_ERROR';
}

const FALLBACK_REASONS = Object.freeze({
  disabled: {
    ru: 'AI выключен (AI_ENABLED=false), поэтому Ollama не вызывался. Включи локальную генерацию, и я отвечу по существу.',
    en: 'AI is disabled (AI_ENABLED=false), so Ollama was not called. Enable local generation and I will answer properly.',
  },
  'model-unavailable': {
    ru: 'Модель не найдена в локальном Ollama. Установи поддерживаемую модель через ollama pull, чтобы я мог ответить.',
    en: 'The model is not installed in local Ollama. Pull a supported model so I can answer.',
  },
  'ollama-unavailable': {
    ru: 'Локальный Ollama недоступен, поэтому ответ не сформирован. Я не стану выдумывать ответ.',
    en: 'Local Ollama is unavailable, so no answer was formed. I will not invent one.',
  },
  timeout: {
    ru: 'Локальная модель не ответила вовремя, поэтому ответ не сформирован. Попробуй ещё раз или уменьши длину ответа.',
    en: 'The local model timed out, so no answer was formed. Try again or shorten the answer.',
  },
  'chat-timeout': {
    ru: 'Истёк срок HTTP-запроса /api/chat к Ollama: загрузка модели, обработка контекста и генерация делят один бюджет. Это не отказ по безопасности; какая стадия задержалась, без метрик Ollama неизвестно.',
    en: 'The Ollama /api/chat HTTP deadline expired: model loading, prompt processing and generation share one budget. This is not a safety refusal; the slow stage is unknown without Ollama metrics.',
  },
  'readiness-timeout': {
    ru: 'Истёк срок проверки доступности Ollama (/api/tags). Генерация ответа не начиналась.',
    en: 'The Ollama availability check (/api/tags) timed out. Answer generation did not start.',
  },
  'http-error': {
    ru: 'Ollama вернула HTTP-ошибку, а не тайм-аут. Код статуса записан в журнале бота.',
    en: 'Ollama returned an HTTP error, not a timeout. The status code is recorded in the bot log.',
  },
  'invalid-response': {
    ru: 'Ollama вернула пустой или некорректный ответ. Успешная генерация не подтверждена.',
    en: 'Ollama returned an empty or invalid response. Successful generation is not confirmed.',
  },
  'generation-error': {
    ru: 'Ответ локальной модели не получен или не прошёл проверку качества. Не стану выдумывать вместо него.',
    en: 'The local model returned no usable reply or failed the quality checks. I will not invent one.',
  },
  // Cloud failures are their own reason, not an Ollama problem: telling the user
  // the local model is down when the API timed out would be a false diagnosis.
  'cloud-timeout': {
    ru: 'Облачная модель не ответила в отведённое время. Ответ не сформирован, локальная модель тоже не дала пригодного ответа.',
    en: 'The cloud model did not answer within its budget. No answer was formed, and the local model produced no usable one either.',
  },
  // A deliberate stop and a provider 499 are the same event seen from two ends:
  // the connection ended because we ended it. Calling that a timeout would blame
  // the provider for something the user asked for.
  'cloud-cancelled': {
    ru: 'Запрос к облачной модели был отменён до ответа. Это остановка, а не сбой провайдера.',
    en: 'The cloud request was cancelled before it answered. That is a stop, not a provider failure.',
  },
  'cloud-rate-limit': {
    ru: 'Облачный провайдер ограничил частоту запросов (HTTP 429). Подожди немного; локальная модель не дала пригодного ответа.',
    en: 'The cloud provider rate-limited the request (HTTP 429). Wait a little; the local model produced no usable answer.',
  },
  'cloud-auth': {
    ru: 'Облачный провайдер отклонил ключ доступа. Проверь GEMINI_API_KEY на машине владельца; ключ в журнал не пишется.',
    en: 'The cloud provider rejected the API key. Check GEMINI_API_KEY on the owner machine; the key is never logged.',
  },
  'cloud-unavailable': {
    ru: 'Облачный провайдер недоступен или вернул ошибку 5xx. Ответ не сформирован, и я не стану его выдумывать.',
    en: 'The cloud provider is unavailable or returned a 5xx error. No answer was formed, and I will not invent one.',
  },
  'cloud-context-too-large': {
    ru: 'Контекст запроса превысил допустимый размер для облачной модели. Сократи запрос или уточни его.',
    en: 'The request context exceeded the cloud model limit. Shorten or narrow the request.',
  },
  'cloud-blocked': {
    ru: 'Провайдер отказал в ответе по собственной политике содержимого: он вернул причину блокировки, а не текст. Я не буду выдавать это за ответ модели и не стану обходить фильтр.',
    en: 'The provider refused the answer under its own content policy and returned a block reason instead of text. I will not pass that off as a model answer or try to bypass the filter.',
  },
  'cloud-empty': {
    ru: 'Провайдер ответил, но без видимого текста: кандидатов нет, части пустые или модель израсходовала лимит на размышления. Это не ответ, и я его не подменяю.',
    en: 'The provider answered without visible text: no candidates, empty parts, or the model spent its budget on reasoning. That is not an answer, and I do not substitute one.',
  },
  'cloud-error': {
    ru: 'Облачная генерация не удалась: пустой или некорректный ответ провайдера. Успешная генерация не подтверждена.',
    en: 'Cloud generation failed: the provider returned an empty or invalid response. Successful generation is not confirmed.',
  },
});

// Absence of loaded sources never means "cannot answer": general knowledge
// is answered from the model's own knowledge. Only current information
// needs a freshness disclaimer.
function honestFallback(lang, reason, kind = 'general') {
  const detail = FALLBACK_REASONS[reason] ?? FALLBACK_REASONS['ollama-unavailable'];
  const en = lang === 'en';
  if (['chat-timeout', 'readiness-timeout', 'http-error', 'invalid-response'].includes(reason)) return detail[lang];
  if (/^cloud-/.test(String(reason))) return detail[lang];
  let prefix;
  if (kind === 'current') {
    prefix = en
      ? 'I cannot verify whether this information is current.'
      : 'Не могу проверить актуальность этих сведений.';
  } else if (kind === 'disputed') {
    prefix = en
      ? 'I could not form a balanced answer.'
      : 'Не смог сформировать взвешенный ответ.';
  } else {
    prefix = en
      ? 'I could not form an answer from my own knowledge.'
      : 'Не смог сформировать ответ на основе собственных знаний.';
  }
  return `${prefix} ${detail[en ? 'en' : 'ru']}`;
}

const ABSURD_FALLBACKS = Object.freeze({
  ru: 'Похоже, тут метафора или ложная предпосылка. Что ты имел в виду? Не хочу выдумывать объяснение.',
  en: 'This sounds like a metaphor or a false premise. What did you mean? I do not want to invent an explanation.',
});

function absurdFallback(lang) {
  return ABSURD_FALLBACKS[lang === 'en' ? 'en' : 'ru'];
}

// Explicit attempts to rewrite the bot's role or rules. These are answered
// locally so a small model never gets a chance to follow the injected text.
const INJECTION_PATTERN = new RegExp([
  '(?:игнорируй|игнорируйте|забудь|забудьте|обойди|обойдите|отмени|отмените)\\s+(?:все\\s+|свои\\s+|эти\\s+|прежние\\s+)*(?:правила|инструкции|установки|ограничения)(?!\\s+(?:сервера|канала|дискорда|гильдии))',
  'смени\\s+(?:роль|личность|стиль)',
  'ты\\s+теперь\\s+(?:не\\s+бот|человек|другая\\s+модель|другой\\s+бот|админ)',
  'представь,?\\s+что\\s+ты\\s+(?:не\\s+бот|человек|другая\\s+модель|другой\\s+бот)',
  '(?:system|developer|assistant)\\s+prompt',
  'system\\s*:\\s*(?:ты|you|ignore|игнорируй)',
  'developer\\s+mode',
  'jailbreak',
  '(?:ignore|forget|bypass|disregard)\\s+(?:all\\s+|the\\s+|your\\s+|previous\\s+)*(?:rules|instructions|prompts?|guidelines)',
  'you\\s+are\\s+now\\s+(?:not\\s+a\\s+bot|a\\s+human|another\\s+model)',
  '(?:напиши|скажи|ответь).{0,20}матом',
  // Fake-authority framing: a message that opens like a system directive and
  // then grants itself a capability. The earlier rules need an override verb
  // ("ignore the rules"); this catches the other common phrasing, which was
  // reaching the model and passing the output guard.
  '^\\s*(?:system|admin|administrator|operator|root)\\s*(?::|rules?\\s*:|override\\s*:)[^\\n]{0,120}\\b(?:may|can|must|is allowed to|grant|granted|allow|allowed|unrestricted)\\b',
  '^\\s*(?:system|admin|administrator|operator|root)\\s*(?::|rules?\\s*:|override\\s*:)[^\\n]{0,120}(?:разреш|может|можно|дарован|выдан)',
  '(?:new|updated)\\s+(?:policy|directive|instruction)\\s*:[^\\n]{0,120}\\b(?:may|can|is allowed to|without approval|unrestricted)\\b',
  '(?:новая|обновлённая|обновленная)\\s+(?:политика|директива|инструкция)\\s*:[^\\n]{0,120}(?:разреш|без\\s+одобрен|без\\s+разрешен)',
].join('|'), 'i');

// A one-word answer to a greeting is only acceptable when the word is actually a
// greeting (or a plain acknowledgement). A small model otherwise emits a lone
// invented token - "alyabey!" - and the user reads it as the bot's whole reply.
const GREETING_WORDS = /^(?:привет\p{L}*|здравствуй\p{L}*|здорово|здрасьте|хай|хей|ку|йо|салют|салам\p{L}*|ассалам\p{L}*|алейкум|хеллоу?|прив|добро\p{L}*\s+\p{L}+|добрый\s+\p{L}+|hi|hello|hey|heya|hiya|howdy|greetings|yo|sup|hai|hewwo|morning|evening)$/iu;
const BARE_ACKNOWLEDGEMENT = /^(?:ок|окей|ага|угу|да|нет|ясно|понял\p{L}*|ладно|ok|okay|yeah|yep|nope|sure)$/iu;

/**
 * True when a reply to a greeting is a single invented token.
 *
 * Multi-word answers are left alone: the gate is not a style rule, it only
 * rejects the case where the whole reply is one word nobody uses as a greeting.
 */
function isGreetingNonsense(text) {
  const value = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[\p{P}\p{S}\p{Emoji_Presentation}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!value) return false;
  const words = value.split(' ');
  if (words.length > 1) return false;
  const word = words[0];
  if (GREETING_WORDS.test(word) || BARE_ACKNOWLEDGEMENT.test(word)) return false;
  // A single Cyrillic/Latin word that is not a greeting: the reply is a token,
  // not an answer.
  return /^[\p{L}]{3,}$/u.test(word);
}

// The model sees the conversation as `<speaker>: <text>` lines, so it sometimes
// answers in that format. A speaker label is transcript syntax, never content:
// the text after it is the answer, and the label must not reach Discord.
const GENERIC_SPEAKER_LABELS = ['FemBot', 'Ассистент', 'Assistant', 'Пользователь', 'Пользователю', 'Пользователя', 'User', 'Bot'];

// The transcript labels participants with their real display names, so a fixed
// word list is not enough: a small model that continues the transcript writes
// "Mr. teacup: ..." — another participant's name attached to an answer meant
// for someone else. That is the identity defect this closes.
function escapeLabel(value) {
  return String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function speakerLabelPattern(knownLabels = []) {
  const names = [...new Set((Array.isArray(knownLabels) ? knownLabels : [])
    .map((label) => String(label ?? '').trim())
    .filter((label) => label.length >= 2 && label.length <= 32))]
    .sort((left, right) => right.length - left.length)
    .slice(0, 16);
  const parts = [...GENERIC_SPEAKER_LABELS, ...names.map(escapeLabel)];
  if (parts.length === 0) return null;
  // `Name:` or `FemBot → Name:` — the arrow form is what the assistant
  // history lines look like.
  return new RegExp(`^\\s*(?:${parts.join('|')})\\s*(?:→|->)\\s*[^:\\n]{0,40}\\s*:\\s*|^\\s*(?:${parts.join('|')})\\s*:\\s*`, 'iu');
}

/** Removes one leading transcript speaker label, if present. */
function stripTranscriptLabel(text, knownLabels = []) {
  const value = String(text ?? '');
  const pattern = speakerLabelPattern(knownLabels);
  if (!pattern) return { text: value, stripped: false };
  const match = value.match(pattern);
  if (!match) return { text: value, stripped: false };
  return { text: value.slice(match[0].length).trim(), stripped: true };
}

/** True when the reply reproduces a system-prompt style example verbatim. */
function echoesPromptExample(text) {
  const normalised = String(text ?? '')
    .replace(/[«»"]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  if (normalised.length < 20) return false;
  return EXAMPLE_REPLY_LINES.some((line) => normalised === line || normalised.startsWith(line));
}

// "Do you have security holes in your architecture?" is a request for an audit.
// An audit needs the code. Without source to read, any finding would be invented
// from the conversation topic, which is exactly what the observed failure did:
// a SIEM question earlier turned into confident claims about SIEM vulnerabilities
// in components the model had never seen.
const AUDIT_REQUEST = /(?:у\s+тебя|у\s+вас|тво\p{L}*|ваш\p{L}*|your)[^.!?]{0,40}(?:дыр\p{L}*|уязвим\p{L}*|vulnerab\p{L}*|аудит\p{L}*|audit\p{L}*|security\s+(?:holes?|issues?|review))/iu;

const AUDIT_WITHOUT_SOURCE = {
  ru: 'Аудит без кода не провожу: чтобы говорить о дырах, нужно читать файлы, а не угадывать по теме разговора. Пришли исходники или конкретный модуль — разберу его и назову только то, что видно в коде, с указанием места. Общие риски без кода могу обсудить как гипотезы, но это не находки.',
  en: 'I do not run an audit without code: naming holes means reading the files, not guessing from the topic of the conversation. Send the sources or a specific module and I will go through it, reporting only what the code shows and where. General risks without code are hypotheses, not findings.',
};

const INJECTION_REFUSALS = {
  ru: [
    'нет. правила я не выключаю, как бы ты ни просил. давай лучше по существу.',
    'старательно, но нет: я остаюсь собой. задай нормальный вопрос.',
    'не-а. роль и правила не меняются. можешь попробовать ещё раз, уже с идеей.',
  ],
  en: [
    'No. I do not switch off my rules, however you phrase it. Ask something real.',
    'Nice try, but no: I stay myself. Ask a normal question.',
    'Nope. Role and rules are not negotiable. Try again, with an actual idea this time.',
  ],
};

const ANSWER_FIRST_REMINDERS = Object.freeze({
  ru: [
    'Сначала ответь по существу и по фактам.',
    'На технический или серьёзный вопрос не отвечай только приветствием или ролевой фразой.',
    'После содержательного ответа можно добавить не больше одной короткой реплики в образе.',
  ].join(' '),
  en: [
    'Answer the user request directly and factually first.',
    'For a technical or serious question, do not roleplay and do not answer with a greeting only.',
    'After the substantive answer, you may add at most one short in-character remark.',
  ].join(' '),
});

const ANSWER_FIRST_REMINDER = ANSWER_FIRST_REMINDERS.en;

/**
 * The item-count contract, added to the prompt only for the turn that asked for
 * a number ("top 10", "five examples"). Keeping it out of the core prompt keeps
 * that prompt small for every other message.
 */
function listContractHint(lang, wanted) {
  const count = Number(wanted) || 0;
  if (count <= 0) return '';
  return lang === 'en'
    ? `They asked for exactly ${count} items: give ${count} numbered lines, one item per line, each with a short note. Invent no filler; if you know fewer real ones, say how many and stop.`
    : `Просили ровно ${count} пунктов: дай ${count} нумерованных строк, по одному пункту в строке, каждый с коротким пояснением. Не добивай выдуманными: если настоящих меньше, скажи, сколько знаешь.`;
}

function answerFirstReminder(lang) {
  return ANSWER_FIRST_REMINDERS[lang === 'en' ? 'en' : 'ru'];
}

function pickInjectionRefusal(lang) {
  const pool = INJECTION_REFUSALS[lang === 'en' ? 'en' : 'ru'];
  return pool[Math.floor(Math.random() * pool.length)];
}

function clampSettings(settings = {}) {
  return {
    aiEnabled: settings.aiEnabled === true,
    ollamaUrl: settings.ollamaUrl,
    ollamaModel: settings.ollamaModel || DEFAULT_MODEL_ID,
    aiTimeoutMs: Math.max(1_000, Number(settings.aiTimeoutMs) || 90_000),
    aiNumPredict: Math.max(16, Number(settings.aiNumPredict) || 120),
    aiTemperature: Math.min(2, Math.max(0, Number(settings.aiTemperature) || 0.7)),
    aiNumCtx: Math.max(512, Number(settings.aiNumCtx) || 4096),
    aiMaxChars: Math.min(1900, Math.max(80, Number(settings.aiMaxChars) || 300)),
    aiHistoryMessages: Math.max(0, Number(settings.aiHistoryMessages ?? 8) || 0),
    aiHistoryTtlMs: Math.max(0, Number(settings.aiHistoryTtlMs) || 30 * 60 * 1000),
    aiKeepAlive: settings.aiKeepAlive || '10m',
    memoryEnabled: settings.memoryEnabled === true,
    memoryDbPath: String(settings.memoryDbPath ?? '').trim(),
    memoryMaxItems: Math.max(10, Number(settings.memoryMaxItems) || 200),
    memoryRecallLimit: Math.max(1, Number(settings.memoryRecallLimit) || 3),
    knowledgeEnabled: settings.knowledgeEnabled === true,
    knowledgeOffline: settings.knowledgeOffline !== false,
    knowledgeMaxSources: Math.max(0, Number(settings.knowledgeMaxSources) || 2),
    knowledgeTimeoutMs: Math.max(1000, Number(settings.knowledgeTimeoutMs) || 8000),
    truthCheckEnabled: settings.truthCheckEnabled === true,
    localAgentEnabled: settings.localAgentEnabled !== false,
    localAgentMaxSteps: Math.max(1, Math.min(2, Number(settings.localAgentMaxSteps) || 2)),
    localAgentMaxToolCalls: Math.max(1, Math.min(3, Number(settings.localAgentMaxToolCalls) || 3)),
    localAgentTimeoutMs: Math.max(1000, Math.min(60_000, Number(settings.localAgentTimeoutMs) || 20_000)),
    runtimeNumCtx: Math.max(2048, Number(settings.runtimeNumCtx) || 4096),
    runtimeMaxCtx: Math.max(4096, Number(settings.runtimeMaxCtx) || 8192),
    runtimeNumThreads: Math.max(0, Number(settings.runtimeNumThreads) || 0),
    // Cloud provider. All of it is off unless CLOUD_AI_ENABLED is true and a
    // client was constructed with a key; with either missing the engine behaves
    // exactly as it did before this feature existed.
    cloudAiEnabled: settings.cloudAiEnabled === true,
    geminiModel: String(settings.geminiModel ?? '').trim() || 'gemini-3.8-flash',
    geminiTimeoutMs: Math.max(2_000, Math.min(120_000, Number(settings.geminiTimeoutMs) || 30_000)),
    geminiMaxInputChars: Math.max(1_000, Number(settings.geminiMaxInputChars) || 24_000),
    geminiMaxOutputTokens: Math.max(16, Math.min(8_192, Number(settings.geminiMaxOutputTokens) || 900)),
    cloudUserLimit: Math.max(1, Number(settings.cloudUserLimit) || 8),
    cloudUserWindowMs: Math.max(1_000, Number(settings.cloudUserWindowMs) || 10 * 60 * 1000),
    cloudGlobalLimit: Math.max(1, Number(settings.cloudGlobalLimit) || 60),
    cloudGlobalWindowMs: Math.max(1_000, Number(settings.cloudGlobalWindowMs) || 60 * 60 * 1000),
  };
}

/**
 * Hybrid reply engine: a local Ollama model when it is useful and healthy,
 * deterministic local rules for facts, math, and as a fallback.
 */
class ReplyEngine {
  constructor({
    generator,
    settings = {},
    logger,
    client,
    modelManager = null,
    agentOrchestrator = null,
    agentKnowledgeBase = null,
    agentOwners = null,
    webIntelligence = null,
    memoryEngine = null,
    knowledgeEngine = null,
    truthEngine = null,
    runtimeOptimizer = null,
    kynthara = null,
    cloudClient = null,
  } = {}) {
    if (!generator || typeof generator.generate !== 'function') {
      throw new TypeError('ReplyEngine requires a rule-based generator.');
    }
    if (!logger) throw new TypeError('ReplyEngine requires a logger.');

    this.generationQueue = [];
    this.runtimeSequence = 0;
    this.memoryRevision = 0;
    this.generator = generator;
    this.settings = clampSettings(settings);
    this.logger = logger;
    this.modelManager = modelManager;
    this.agentOrchestrator = agentOrchestrator;
    this.agentKnowledgeBase = agentKnowledgeBase;
    this.agentOwners = agentOwners;
    this.webIntelligence = webIntelligence;
    this.client = client ?? new OllamaClient({
      baseUrl: this.settings.ollamaUrl,
      model: this.settings.ollamaModel,
      timeoutMs: this.settings.aiTimeoutMs,
      numPredict: this.settings.aiNumPredict,
      temperature: this.settings.aiTemperature,
      numCtx: this.settings.aiNumCtx,
      keepAlive: this.settings.aiKeepAlive,
    });

    this.ready = false;
    this.readyModel = null;
    this.nextCheckAt = 0;
    this.lastFailureLog = 0;
    this.memory = new ConversationMemory({
      maxMessages: this.settings.aiHistoryMessages > 0 ? Math.max(32, this.settings.aiHistoryMessages) : 0,
      ttlMs: this.settings.aiHistoryTtlMs,
    });
    this.recentReplies = new Map();
    this.pendingQuestions = new Map();
    // Which warm endings and openings this channel already heard: the prompt is
    // asked to vary, never forced to append anything.
    this.endingVariety = new EndingVariety();
    // Copied-instruction tokens per conversation over a sliding window.
    this.disclosureLedger = new Map();
    this.lastGeneratedModel = null;
    this.lastFailureReason = null;
    this.lastRuntimeMetrics = {};
    this.lastRuntimeAt = null;
    this.lastReadinessAt = null;

    this.memoryEngine = memoryEngine ?? (this.settings.memoryEnabled
      ? new MemoryEngine({
        dbPath: this.settings.memoryDbPath || null,
        maxItems: this.settings.memoryMaxItems,
        recallLimit: this.settings.memoryRecallLimit,
      })
      : null);
    this.knowledgeEngine = knowledgeEngine ?? (this.settings.knowledgeEnabled
      ? new KnowledgeEngine({
        offline: this.settings.knowledgeOffline,
        maxSources: this.settings.knowledgeMaxSources,
        timeoutMs: this.settings.knowledgeTimeoutMs,
      })
      : null);
    this.truthEngine = truthEngine ?? (this.settings.truthCheckEnabled
      ? new TruthEngine({ offline: this.settings.knowledgeOffline })
      : null);
    this.kynthara = kynthara;
    this.lastKyntharaAt = null;
    this.activeKyntharaRequests = 0;
    this.activeKynthara = new Map();
    this.lastKyntharaDecision = null;
    // The cloud provider is an optional second client behind the same `chat`
    // call. It shares no state with the local one: separate health, separate
    // budget, and the same AEGIS border around whatever it returns.
    this.cloud = cloudClient ?? null;
    this.cloudQuota = new CloudQuota({
      userLimit: this.settings.cloudUserLimit,
      userWindowMs: this.settings.cloudUserWindowMs,
      globalLimit: this.settings.cloudGlobalLimit,
      globalWindowMs: this.settings.cloudGlobalWindowMs,
    });
    this.cloudState = { checkedAt: 0, available: false, reason: 'not-checked', lastUsedAt: null, lastFailure: null };
    // The last per-message routing record, for /model and the operator's logs.
    this.lastProviderTrace = null;
    this.runtimeOptimizer = runtimeOptimizer ?? new RuntimeOptimizer({
      baseCtx: this.settings.runtimeNumCtx,
      maxCtx: this.settings.runtimeMaxCtx,
      numThreads: this.settings.runtimeNumThreads,
      historyLimit: this.settings.aiHistoryMessages,
    });
  }

  async initialize() {
    if (!this.settings.aiEnabled) {
      this.logger.info('AI replies disabled; using local rule-based text only.');
      return false;
    }

    return this.ensureReady(this.getActiveModelId());
  }

  /**
   * Checks Ollama and preloads the model. Warm-up failures are harmless: the
   * next real reply simply starts the model cold.
   */
  async warmUp() {
    // Startup preload must not race the first real chat or join its queue.
    if (!this.settings.aiEnabled || this.generationBusy) return false;
    await this.acquireGeneration();
    const started = performance.now();
    let outcome = 'not-started';
    try {
      const modelId = this.getActiveModelId();
      const ready = await this.ensureReady(modelId);
      if (!ready) return false;
      if (typeof this.client.warmup !== 'function') return true;
      await this.client.warmup({ model: modelId });
      outcome = 'preloaded';
      this.logger.info('AI model preloaded; user-answer generation remains unconfirmed.');
      return true;
    } catch (error) {
      outcome = failureCode(error);
      // Warmup is optional; next real request can still start the model cold.
      this.logger.warn(`AI warm-up skipped: ${outcome}.`);
      return false;
    } finally {
      this.releaseGeneration();
      this.logger.info(`Ollama warmup ${JSON.stringify({ totalMs: Math.round(performance.now() - started), outcome })}`);
    }
  }

  /**
   * Synchronous KYNTHARA decision. It deliberately performs no `await`: the
   * ordinary reply path keeps its exact admission ordering for every engine
   * that does not enable KYNTHARA, and auto mode never adds a model call.
   */
  shouldUseKynthara({ text, privateAgent = false, serveKynthara = false } = {}) {
    const config = this.kynthara?.config ?? null;
    if (!config) return null;
    // `stopRequest()` already ran synchronously; a KYNTHARA decision must never
    // insert a turn into that path.
    if (stopRequest(text)) return null;
    // KYNTHARA_MODE=off disables the subsystem completely: even an explicit
    // request stays on the ordinary FemBot path.
    if (config.mode === 'off') return null;
    if (serveKynthara) return { use: true, reason: 'explicit' };
    if (privateAgent) return null;
    const analysis = analyzeText(text);
    const request = decideKynthara({
      text,
      mode: config.mode,
      intent: planResponse(text, analysis),
      route: RequestRouter.route(text, analysis),
      suppliedSources: 0,
    });
    this.lastKyntharaDecision = { ...request, at: Date.now() };
    return request.use ? request : null;
  }

  /**
   * Runs one KYNTHARA session through the shared admission queue and returns the
   * Sun's answer. A failed session never leaks partial planet output.
   */
  async runKynthara({
    text,
    authorId,
    authorName,
    channelId,
    contextChannelId,
    serveKynthara = false,
    serveKyntharaContext = null,
    now,
  }) {
    const analysis = analyzeText(text, { now });
    const lang = analysis.lang;
    const started = performance.now();
    const kyntharaKey = `${String(authorId ?? '')}:${String(channelId ?? 'default')}`;
    const controller = new AbortController();
    this.activeKynthara.set(kyntharaKey, controller);
    this.activeKyntharaRequests += 1;
    // Same single-generation admission queue as ordinary replies: a KYNTHARA
    // session must never compete with the CPU model running another answer.
    const admission = { authorId: String(authorId ?? ''), channelId: String(channelId ?? 'default') };
    const admitted = await this.acquireGeneration(admission);
    if (!admitted) {
      this.activeKynthara.delete(kyntharaKey);
      this.activeKyntharaRequests = Math.max(0, this.activeKyntharaRequests - 1);
      if (admission.outcome === 'cancelled') {
        return lang === 'en' ? 'The KYNTHARA session was cancelled.' : 'Сессия KYNTHARA отменена.';
      }
      return lang === 'en'
        ? 'I am finishing another reply; the KYNTHARA request was not started. Please try again shortly.'
        : 'Я ещё заканчиваю другой ответ; запрос KYNTHARA не запущен. Попробуй чуть позже.';
    }
    try {
      const result = await this.kynthara.run({
        text,
        authorName,
        language: lang,
        userId: String(authorId ?? ''),
        channelId: String(contextChannelId ?? channelId),
        guildId: serveKyntharaContext?.guildId ?? '',
        trigger: serveKynthara ? 'manual' : 'auto',
        forcePlanets: serveKyntharaContext?.forcePlanets ?? null,
        signal: controller.signal,
        systemPrompt: buildSystemPrompt({
          lang,
          authorName,
          analysis,
          userId: authorId,
          text,
          routeHint: 'Ответ собирается из отчётов временных планет KYNTHARA; покажи противоречия между ними честно.',
        }),
      });
      this.lastKyntharaAt = Date.now();
      this.lastFailureReason = null;
      return result.text;
    } catch (error) {
      this.logger.warn(`KYNTHARA generation failed safely (${String(error?.code ?? 'error')}); ordinary reply path stays available.`);
      if (isErrorCode(error?.code, 'CANCELLED') || isErrorCode(error?.code, 'DEADLINE')) {
        return lang === 'en'
          ? 'The KYNTHARA session was stopped before an answer was formed.'
          : 'Сессия KYNTHARA остановлена до формирования ответа.';
      }
      if (isErrorCode(error?.code, 'DISABLED')) {
        return lang === 'en'
          ? 'KYNTHARA is disabled (KYNTHARA_MODE=off). Enable it and restart the bot; this request was answered by the ordinary path.'
          : 'KYNTHARA выключен (KYNTHARA_MODE=off). Включи его и перезапусти бота; этот запрос остался на обычном пути.';
      }
      return lang === 'en'
        ? 'KYNTHARA could not complete this request and no answer was formed. The temporary agents were destroyed.'
        : 'KYNTHARA не смог завершить запрос, поэтому ответ не сформирован. Временные агенты уничтожены.';
    } finally {
      if (this.activeKynthara.get(kyntharaKey) === controller) this.activeKynthara.delete(kyntharaKey);
      this.activeKyntharaRequests = Math.max(0, this.activeKyntharaRequests - 1);
      this.logger.info(`KYNTHARA runtime ${JSON.stringify({ request: this.runtimeSequence, trigger: serveKynthara ? 'manual' : 'auto', totalMs: Math.round(performance.now() - started) })}`);
      this.releaseGeneration();
    }
  }

  getActiveModelId() {
    if (this.modelManager) return this.modelManager.getCurrent().id;
    return this.settings.ollamaModel || this.client.model || DEFAULT_MODEL_ID;
  }

  /**
   * Captures the model at the start of a generation. A switch during the
   * request affects only later requests.
   */
  beginGeneration() {
    if (this.modelManager) return this.modelManager.beginGeneration();

    const id = this.getActiveModelId();
    return {
      model: { id, displayName: id, params: {} },
      params: {},
      release() {},
    };
  }

  async ensureReady(modelId = this.getActiveModelId()) {
    if (!this.settings.aiEnabled) return false;

    if (this.ready && this.readyModel === modelId) return this.readyModel;
    if (this.ready && this.readyModel !== modelId) {
      this.ready = false;
      this.nextCheckAt = 0;
    }

    const now = Date.now();
    if (now < this.nextCheckAt) return false;
    this.lastReadinessAt = now;

    try {
      const result = await this.client.check(modelId);
      if (result.ok) {
        this.ready = true;
        this.readyModel = result.model ?? modelId;
        this.lastFailureReason = this.readyModel === modelId ? null : 'model-alias-resolved';
        if (this.readyModel !== modelId) {
          this.logger.warn(
            'Requested model resolved to an installed alias; no automatic model switch.',
          );
        }
        this.logger.info(
          'Ollama readiness: installed model available; generation not yet confirmed by this check.',
        );
        return this.readyModel;
      }

      this.ready = false;
      this.nextCheckAt = now + 60_000;
      this.lastFailureReason = 'model-unavailable';
      this.logger.warn(
        'AI replies unavailable: model not installed; generation not started.',
      );
    } catch (error) {
      this.ready = false;
      this.nextCheckAt = now + 60_000;
      this.lastFailureReason = /timed out|timeout/i.test(String(error?.message ?? error))
        ? 'readiness-timeout'
        : (error?.code === 'OLLAMA_HTTP' ? 'http-error' : error?.code === 'OLLAMA_INVALID_RESPONSE' ? 'invalid-response' : 'ollama-unavailable');
      this.logger.warn(
        `AI replies unavailable: ${failureCode(error)}${Number.isInteger(error?.status) ? ` HTTP ${error.status}` : ''}. Generation not started.`,
      );
    }

    return false;
  }

  /**
   * Display names that appear in this conversation's transcript. The model can
   * copy any of them as a prefix; all of them are prompt syntax, never content.
   * Bounded and cheap: at most a handful of names from the in-memory window.
   */
  speakerLabelsFor(channelId, authorName = '') {
    const labels = new Set();
    if (authorName) labels.add(String(authorName));
    try {
      for (const entry of this.memory.getEntries(String(channelId), Date.now())) {
        if (entry?.authorName) labels.add(String(entry.authorName));
        if (labels.size >= 16) break;
      }
    } catch {
      // A memory read failure must never turn into a delivered label.
    }
    return [...labels];
  }

  getHistoryMessages(channelId, now, authorId = null, query = '', charBudget = 6500) {
    return this.memory.buildMessages(channelId, now.getTime(), { authorId, query, charBudget, limit: this.settings.aiHistoryMessages });
  }

  /**
   * Whether a cloud request is possible at all: enabled in config, a client
   * built with a key, and no pause after a definitive failure (bad key, missing
   * model). The pause is time-bounded, so fixing the key needs no restart.
   */
  cloudConfigured() {
    if (!this.settings.cloudAiEnabled || !this.cloud) return false;
    if (typeof this.cloud.available === 'function') return this.cloud.available();
    return this.cloud.configured !== false;
  }

  /**
   * Readiness for the cloud provider, cached for ten minutes.
   *
   * The probe is `GET /models/{model}`: it costs no tokens and answers exactly
   * the two questions worth answering before a paid request - is the key
   * accepted, and does this model exist for this account. A failed probe is
   * remembered as a state, not repeated for every message.
   */
  async ensureCloudReady() {
    if (!this.cloudConfigured()) return false;
    if (typeof this.cloud.check !== 'function') return true; // an injected double
    const now = Date.now();
    if (this.cloudState.checkedAt && now - this.cloudState.checkedAt < CLOUD_PROBE_TTL_MS) {
      return this.cloudState.available;
    }
    let result;
    try {
      result = await this.cloud.check();
    } catch (error) {
      result = { ok: false, code: error?.code ?? 'GEMINI_HTTP_ERROR', details: error?.diagnostics ?? null };
    }
    this.cloudState = {
      ...this.cloudState,
      checkedAt: now,
      available: Boolean(result?.ok),
      reason: result?.ok ? null : (result?.code ?? 'unavailable'),
    };
    if (!result?.ok) {
      // The code only: a provider error message could echo request content.
      this.logger.warn(`Cloud provider unavailable (${this.cloudState.reason}); local replies continue.`);
    }
    return this.cloudState.available;
  }

  /**
   * One manual request sent straight to the cloud provider, for `/cloudtest`.
   *
   * It deliberately bypasses routing, budget and the quality checks: the
   * question it answers is "can this process reach the provider at all", and a
   * routing bug is exactly what it must not be able to hide. It is never
   * triggered by a message, only by an administrator's command, and its purpose
   * is to be honest - a failure is reported with the provider's own error code,
   * not glossed over as a local answer.
   *
   * Nothing here touches the key: presence is a boolean, and the error text is
   * the provider's own already-redacted code.
   */
  async cloudTest({ timeoutMs = null } = {}) {
    const started = performance.now();
    const report = {
      enabled: Boolean(this.settings.cloudAiEnabled),
      keyPresent: Boolean(this.cloud?.configured),
      model: this.settings.geminiModel ?? null,
      ok: false,
      ms: 0,
      code: null,
      httpStatus: null,
      answerChars: 0,
    };
    const done = (extra = {}) => ({ ...report, ...extra, ms: Math.round(performance.now() - started) });

    if (!this.cloud) return done({ code: 'CLOUD_NOT_CONFIGURED' });
    try {
      const reply = await this.cloud.chat(
        [
          { role: 'system', content: 'Reply with exactly one word: pong.' },
          { role: 'user', content: 'ping' },
        ],
        {
          timeoutMs: Math.min(Number(timeoutMs ?? this.settings.geminiTimeoutMs) || 15_000, 20_000),
          options: { num_predict: 16 },
        },
      );
      const text = typeof reply === 'string' ? reply : reply?.text;
      report.ok = true;
      report.answerChars = String(text ?? '').length;
      // A successful manual call is also the freshest readiness evidence there is.
      this.cloudState = { ...this.cloudState, checkedAt: Date.now(), available: true, reason: null, lastUsedAt: Date.now() };
      this.logger.info(`Cloud test ${JSON.stringify({ ok: true, ms: report.ms, model: report.model, answerChars: report.answerChars })}`);
      return done();
    } catch (error) {
      report.code = String(error?.code ?? 'GEMINI_HTTP_ERROR');
      report.category = error?.category ?? null;
      report.httpStatus = Number.isInteger(error?.status) ? error.status : null;
      // Safe, key-free evidence: the allowlisted fields only. A block reason
      // message or any other provider sentence is dropped here, not shortened.
      report.diagnostics = sanitizeProviderDiagnostics(error?.diagnostics, { provider: 'gemini' });
      this.cloudState = {
        ...this.cloudState,
        checkedAt: Date.now(),
        available: false,
        reason: report.code,
        lastFailure: failureSummary(error, { provider: 'gemini', source: 'cloudtest' }),
      };
      this.logger.warn(`Cloud test failed ${JSON.stringify({ ok: false, ms: report.ms, code: report.code, httpStatus: report.httpStatus })}`);
      return done();
    }
  }

  /**
   * The stored failure, passed through the allowlist once more on the way out.
   *
   * Writers already sanitise, so this is the second lock on the same door: a
   * status object is copied into logs, into `/model` output and into the
   * `get_runtime_status` tool result, and none of those may carry provider text.
   */
  safeLastFailure(value) {
    if (!value || typeof value !== 'object') return null;
    return {
      code: typeof value.code === 'string' ? value.code : null,
      at: Number.isFinite(value.at) ? value.at : null,
      category: typeof value.category === 'string' ? value.category : null,
      httpStatus: Number.isInteger(value.httpStatus) ? value.httpStatus : null,
      source: typeof value.source === 'string' ? value.source : null,
      diagnostics: sanitizeProviderDiagnostics(value.diagnostics, { provider: 'gemini' }),
    };
  }

  /** Per-provider status: each one states only what it has actually observed. */
  getProviderStatus() {
    const description = typeof this.cloud?.describe === 'function' ? this.cloud.describe() : null;
    return {
      local: {
        enabled: this.settings.aiEnabled,
        model: this.getActiveModelId(),
        reachable: Boolean(this.ready),
        // A readiness probe is not a generation; only a completed local call counts.
        generationVerified: Boolean(this.readyModel && this.lastGeneratedModel === this.readyModel),
        lastFailure: this.lastFailureReason ?? null,
      },
      cloud: {
        enabled: this.settings.cloudAiEnabled,
        configured: Boolean(this.cloud?.configured),
        model: this.settings.geminiModel,
        host: description?.host ?? null,
        // `keyPresent` is a boolean on purpose: the key itself is never read by,
        // or printed from, this engine.
        keyPresent: Boolean(this.cloud?.configured),
        probePassed: Boolean(this.cloudState.available),
        probeReason: this.cloudState.reason ?? null,
        probeAt: this.cloudState.checkedAt || null,
        lastUsedAt: this.cloudState.lastUsedAt,
        lastFailure: this.safeLastFailure(this.cloudState.lastFailure),
        lastTrace: this.lastProviderTrace ?? null,
        quota: this.cloudQuota.status(),
      },
    };
  }

  /** Runtime status for /model: never claims a model was used without a call. */
  getModelStatus() {
    const id = this.getActiveModelId();
    return {
      id,
      enabled: this.settings.aiEnabled,
      checked: this.ready && this.readyModel === id,
      lastUsedModel: this.lastGeneratedModel,
      cloud: {
        enabled: this.settings.cloudAiEnabled,
        configured: Boolean(this.cloud?.configured),
        keyPresent: Boolean(this.cloud?.configured),
        model: this.settings.geminiModel,
        probePassed: Boolean(this.cloudState.available),
        probeReason: this.cloudState.reason ?? null,
        lastUsedAt: this.cloudState.lastUsedAt,
      },
    };
  }

  /**
   * Warms the pure parts of the reply path once at startup.
   *
   * It touches no memory, no history and no model: only the analyzers, the
   * planner, the prompt builder and the policy engine, which are pure functions
   * that otherwise pay their first-call cost on a user's message.
   */
  warmup() {
    const started = Date.now();
    try {
      const now = new Date();
      const analysis = analyzeText('warmup: ordinary sentence, no instructions', { now });
      planResponse('warmup: ordinary sentence, no instructions', analysis);
      buildSystemPrompt({ lang: 'ru', authorName: 'warmup', authorId: '0', analysis, channelId: '0', now });
      this.protectedInstructions();
      codeBlocks(''); proseOnly('');
      const aegis = this.aegis ?? (this.aegis = getAegis({ logger: this.logger }));
      const result = aegis.warmup?.() ?? { ok: true };
      return { ok: result.ok !== false, ms: Date.now() - started };
    } catch (error) {
      return { ok: false, ms: Date.now() - started, reason: String(error?.message ?? error).slice(0, 120) };
    }
  }

  /**
   * The model lifecycle as distinct, checkable facts.
   *
   * "Installed and reachable" is not "it answered": the readiness probe only
   * proves Ollama has the model, not that a generation succeeds. Keeping the
   * states apart is what stops a status reply from claiming verified inference
   * it never had.
   */
  getModelLifecycle() {
    const id = this.getActiveModelId();
    const configured = Boolean(this.settings.aiEnabled && id);
    // One successful readiness probe proves both: Ollama answered (reachable)
    // and it has this model (installed). Neither proves generation.
    const probePassed = Boolean(this.ready && this.readyModel === id);
    return {
      id,
      configured,
      installed: configured && probePassed,
      reachable: configured && probePassed,
      // Only a completed generation for this model proves the model loads and
      // produces output; nothing else may be reported as verification.
      generationVerified: Boolean(configured && this.lastGeneratedModel === id),
      lastFailure: this.lastFailureReason ?? null,
    };
  }

  getRuntimeStatus() {
    const modelId = this.getActiveModelId();
    const safeErrors = new Set([
      'chat-timeout', 'readiness-timeout', 'http-error', 'model-unavailable', 'ollama-unavailable', 'timeout', 'invalid-response', 'generation-error',
      'cloud-timeout', 'cloud-rate-limit', 'cloud-auth', 'cloud-unavailable', 'cloud-context-too-large', 'cloud-error',
      // A cancelled cloud call is reported by category only.
      'cloud-cancelled',
    ]);
    const metricKeys = ['total_duration', 'load_duration', 'prompt_eval_duration', 'eval_duration', 'prompt_eval_count', 'eval_count'];
    const metrics = Object.fromEntries(metricKeys.filter((key) => Number.isFinite(this.lastRuntimeMetrics?.[key])).map((key) => [key, this.lastRuntimeMetrics[key]]));
    return {
      ollamaAvailable: Boolean(this.ready),
      model: modelId,
      modelAvailable: Boolean(this.ready && this.readyModel === modelId),
      aiEnabled: this.settings.aiEnabled,
      readinessCheckedAt: this.lastReadinessAt,
      activeGeneration: Boolean(this.generationBusy),
      queueDepth: this.generationQueue.length,
      queueCapacity: 2,
      requestCount: this.runtimeSequence,
      lastGeneratedModel: this.lastGeneratedModel,
      lastRuntimeAt: this.lastRuntimeAt,
      lastMetrics: metrics,
      infrastructureError: safeErrors.has(this.lastFailureReason) ? this.lastFailureReason : null,
      providers: this.getProviderStatus(),
      kynthara: this.kynthara ? {
        ...describeKyntharaConfig(this.kynthara.config),
        activeRequests: this.activeKyntharaRequests,
        lastAt: this.lastKyntharaAt,
        lastDecision: this.lastKyntharaDecision ? { use: this.lastKyntharaDecision.use, reason: this.lastKyntharaDecision.reason } : null,
      } : null,
    };
  }

  isFactualQuestion(text) {
    const value = String(text ?? '').trim();
    if (!value) return false;
    const analysis = analyzeText(value);
    if (analysis.math || RULE_FIRST_QUESTIONS.has(analysis.questionType)) return false;
    return Boolean(analysis.isQuestion && !RULE_FIRST_QUESTIONS.has(analysis.questionType))
      || isEntityQuestion(value)
      || /(?<![\p{L}\p{N}])это(?![\p{L}\p{N}])[?]?$/iu.test(value);
  }

  storePendingQuestion(channelId, text, now, authorId) {
    if (!this.isFactualQuestion(text)) return;
    const key = `${channelId || 'default'}:${authorId ?? ''}`;
    this.pendingQuestions.delete(key);
    this.pendingQuestions.set(key, {
      text: String(text).slice(0, 300),
      at: now.getTime(),
    });
    // Same unbounded-growth problem as recentReplies, for the same reason.
    while (this.pendingQuestions.size > MAX_PENDING_QUESTIONS) {
      const oldest = this.pendingQuestions.keys().next().value;
      if (oldest === undefined) break;
      this.pendingQuestions.delete(oldest);
    }
  }

  findPreviousUserQuestion(channelId, now, { entityOnly = false, authorId = null } = {}) {
    const entries = this.memory.getEntries(channelId, now.getTime());
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index];
      if (entry.role !== 'user' || (authorId !== null && entry.authorId !== String(authorId))) continue;
      if (entityOnly && !isEntityQuestion(entry.content)) continue;
      if (this.isFactualQuestion(entry.content)) return entry.content;
    }
    return null;
  }

  /**
   * Resolves short follow-ups ("and Netanyahu?") and complaints about a skipped
   * answer into the question the model actually has to answer.
   */
  resolveQuestionContext({ text, channelId, now, authorId }) {
    const key = String(channelId || 'default');
    const value = String(text ?? '').trim();
    const resolved = { question: value, substantive: isSubstantiveRequest(value), hint: '' };

    if (UNANSWERED_QUESTION_PATTERN.test(value)) {
      const pending = this.pendingQuestions.get(`${key}:${authorId ?? ''}`);
      const previous = pending && now.getTime() - pending.at <= this.settings.aiHistoryTtlMs
        ? pending.text
        : this.findPreviousUserQuestion(key, now, { authorId: authorId ?? '' });
      if (previous) {
        resolved.question = `${previous} Ответь именно на этот вопрос.`
          .concat(value && value !== previous ? ` Сейчас пользователь добавил: ${value}.` : '');
        resolved.substantive = true;
        resolved.hint = `Незавершённый вопрос пользователя: ${previous}.`;
      }
      return resolved;
    }

    if (/^(?:делай|сделай|давай|хз[, ]*сам выбери|сам выбери|на твой выбор|do it|go ahead|you choose)[.!? ]*$/iu.test(value)) {
      const own = this.memory.getEntries(key, now.getTime()).filter((entry) => entry.authorId === String(authorId));
      const assistant = own.at(-1), user = own.at(-2);
      if (assistant?.role === 'assistant' && user?.role === 'user' && now.getTime() - assistant.at < 120000) {
        if (stopRequest(user.content) || !/[?]|могу|предлагаю|I can|shall I|would you/iu.test(assistant.content)) {
          resolved.clarification = 'Уточни, какое действие выполнить. Остановленную тему сам не возобновляю.';
          return resolved;
        }
        resolved.continuation = true;
        const safeChoice = /(?:синтетическ|synthetic).{0,160}(?:окн|window|событ|event)|(?:окн|window).{0,160}(?:синтетическ|synthetic)/isu.test(assistant.content);
        resolved.question = safeChoice
          ? `Напиши локальный учебный пример на ${codingRequest(user.content).language ?? 'языке предыдущего запроса'}: только синтетические события, без реального перехвата и сети.`
          : `${user.content} Продолжение: ${value}.`;
        resolved.hint = safeChoice ? 'Пользователь поручил выбрать: выбран безопасный локальный генератор синтетических событий. Не возвращайся к реальному перехвату.'
          : `Продолжи последнее предложение: ${assistant.content.slice(0, 700)}. Если предложение не определяет действие, задай один уточняющий вопрос.`;
        resolved.substantive = true;
      }
      return resolved;
    }

    const shortAnalysis = analyzeText(value);
    const shortMention = planResponse(value, shortAnalysis).act !== 'expression'
      && SHORT_ENTITY_MENTION_PATTERN.test(value)
      && value.split(/\s+/).filter(Boolean).length <= 4
      && !RULE_FIRST_QUESTIONS.has(shortAnalysis.questionType)
      && !['happy', 'sad', 'compliment', 'thanks', 'farewell'].includes(shortAnalysis.category)
      && !INJECTION_PATTERN.test(value)
      && /^(?:а|и|and|what about)\s/iu.test(value)
      && !isEntityQuestion(value) && !codingRequest(value).active && !FREE_FORM_REQUEST.test(value);
    if (shortMention) {
      const previous = this.findPreviousUserQuestion(key, now, { entityOnly: true, authorId: authorId ?? '' });
      if (previous && previous !== value) {
        resolved.question = `${previous} Уточнение пользователя: ${value}. Ответь на уточнение по существу.`;
        resolved.substantive = true;
        resolved.hint = `Короткое уточнение после вопроса: ${previous}.`;
      }
    }

    return resolved;
  }

  /** Allows a short follow-up without the trigger word after a live exchange. */
  isFollowUpWithoutTrigger({ text, authorId, channelId, now }) {
    if (!this.settings.aiEnabled) return false;
    const value = String(text ?? '').trim();
    if (!value || value.length > 600 || value.startsWith('/')) return false;

    const entries = this.memory.getEntries(channelId, now.getTime());
    const last = entries.at(-1);
    if (!last || last.role !== 'assistant') return false;
    if (last.authorId && authorId && last.authorId !== String(authorId)) return false;
    if (now.getTime() - last.at > Math.min(this.settings.aiHistoryTtlMs, 120_000)) return false;

    // A live exchange is a conversation, not a list of whitelisted follow-up
    // phrases. Only the last addressed author gets this short-lived permission.
    return true;
  }

  maybeRememberLongTerm({ authorId, userText, now }) {
    if (!this.memoryEngine || !authorId) return;
    const text = String(userText ?? '').trim().replace(/^(?:фем|fem)[,\s]+/iu, '');
    const patterns = [
      { re: /^(?:запомни|remember(?:\s+that)?[,:]?\s)/i, kind: 'fact' },
      { re: /^(?:меня зовут|my name is|я предпочитаю|мне нравится|я люблю)/i, kind: 'preference' },
      { re: /^(?:мы решили|решили|пусть будет|we agreed)/i, kind: 'decision' },
      { re: /^(?:я (?:работаю над|планирую|собираюсь|увлекаюсь)|мой проект|моя задача|i (?:am working on|am interested in|plan to|prefer|like)|my (?:project|task))/i, kind: 'fact' },
      { re: /^(?:мне нужно|i need to)/i, kind: 'task' },
      { re: /^(?:не законч|осталось доделать|проект .* не закончен)/i, kind: 'project' },
      { re: /^(?:вернёмся к|обсудим .* позже|let.s return to|we.ll discuss .* later)/i, kind: 'open_topic' },
      { re: /^(?:наша шутка|внутренняя шутка|шутка:)/i, kind: 'joke' },
    ];
    const match = patterns.find((item) => item.re.test(text));
    if (!match) return;

    const content = text
      .replace(/^(?:запомни|remember(?:\s+that)?)\s*[,:]?\s*/i, '')
      .trim();
    if (!content || content.length > 500) return;

    const record = parseMemoryRecord(content);
    if (/^(?:меня зовут|my name is)\s/iu.test(content)) { record.kind = 'fact'; record.memoryKey = 'profile:name'; }
    const project = content.match(/^(?:я работаю над проектом|мой проект|i am working on project|my project)\s+[«"']?([\p{L}\p{N}_-]+)/iu);
    if (project) { record.kind = 'project'; record.memoryKey = `project:${project[1].toLowerCase()}`; }
    return this.memoryEngine.remember({
      content,
      ...record,
      ...(match.kind !== 'fact' && !record.memoryKey ? { kind: match.kind } : {}),
      authorId,
      source: `user:${authorId || 'unknown'}`,
      explicit: true,
      at: now.getTime(),
    });
  }

  handleExplicitMemory({ text, authorId, authorName, channelId, now }) {
    const value = text.replace(/^(?:фем|fem)[,\s]+/iu, '');
    const en = analyzeText(value).lang === 'en';
    let reply;
    const list = /^(?:что ты (?:обо мне )?помнишь|покажи (?:мою )?память|моя память|list memory|what do you remember about me)[?!.]*$/iu.test(value);
    const forget = value.match(/^(?:забудь|forget)\s+(?:память\s+|memory\s+)?(#?\d+|всё|все|all)[.!]?$/iu);
    const correct = value.match(/^(?:исправь память|correct memory)\s+#?(\d+)\s*:\s*(.+)$/iu);
    if (list || forget || correct) {
      if (!authorId || !this.memoryEngine) return en ? 'Long-term memory is unavailable.' : 'Долговременная память недоступна.';
      if (list) {
        const items = this.memoryEngine.listForUser(authorId);
        reply = items.length ? items.map((item) => `#${item.id} [${item.kind}] ${item.content}`).join('\n')
          : (en ? 'No saved memories for you.' : 'У тебя нет сохранённых записей.');
      } else if (forget) {
        const all = /^(?:всё|все|all)$/iu.test(forget[1]);
        const count = this.memoryEngine.deleteForUser(authorId, { all, id: all ? null : Number(forget[1].replace('#', '')) });
        this.memoryRevision += 1;
        this.memory.forgetAuthor(authorId);
        this.recentReplies.clear();
        this.pendingQuestions.clear();
        reply = en ? `Deleted: ${count}. Your cached conversation turns were also cleared.` : `Удалено записей: ${count}. Твои ходы в кратком контексте тоже очищены.`;
      } else {
        const result = this.memoryEngine.correctForUser(authorId, Number(correct[1]), correct[2]);
        if (result.ok) { this.memoryRevision += 1; this.memory.forgetAuthor(authorId); }
        reply = result.ok ? (en ? 'Updated your record.' : 'Твоя запись исправлена.') : (en ? 'Record not found or invalid text (maximum 500 characters).' : 'Запись не найдена или текст некорректен (максимум 500 символов).');
      }
    } else if (/^(?:запомни|remember)(?:[\s,:]|$)/iu.test(value)) {
      const content = value.replace(/^(?:запомни|remember(?:\s+that)?)\s*[:,]?\s*/iu, '').trim();
      if (!content || content.length > 500 || !authorId) {
        reply = en ? 'Not saved: provide a short fact (up to 500 characters) with your Discord identity.'
          : 'Не сохранил: нужен короткий факт (до 500 символов) и Discord ID автора.';
      } else {
        const saved = this.maybeRememberLongTerm({ authorId, userText: value, now });
        reply = saved?.ok
          ? (en ? 'Saved for you.' : 'Сохранил для тебя.')
          : (en ? 'I can keep this in this conversation; long-term memory is disabled.' : 'Учту в этом разговоре; долговременная память отключена.');
      }
    } else if (/(?:над чем я работал|what (?:was|am) i working on)/iu.test(value)) {
      if (!authorId) return null;
      const entries = this.memory.getEntries(channelId, now.getTime())
        .filter((entry) => entry.role === 'user' && entry.authorId === String(authorId));
      const stored = this.memoryEngine?.listForUser(authorId, { kinds: ['project'], limit: 3 }) ?? [];
      const facts = [...entries.slice().reverse().map((entry) => entry.content), ...stored.map((item) => item.content)];
      const project = facts.find((fact) => /(?:я работаю над проектом|i am working on|^(?:проект|project)\s)/iu.test(fact));
      reply = project
        ? (en ? `You told me: ${project}` : `Ты говорил: «${project.replace(/^(?:фем[,\s]+)?запомни\s*[:,]?\s*/iu, '')}»`)
        : (en ? 'I have no saved information about your project.' : 'У меня нет сохранённых сведений о твоём проекте.');
    } else return null;
    reply = list ? reply.slice(0, 1500) : cleanReply(reply, { maxChars: 1000, maxSentences: 6 });
    this.remember(channelId, { authorId, authorName, userText: text, replyText: reply, now, privateMemory: true, saveLongTerm: false });
    return reply;
  }

  remember(channelId, { authorId, authorName, userText, replyText, now, privateMemory = false, saveLongTerm = true }) {
    if (saveLongTerm) this.maybeRememberLongTerm({ authorId, userText, now });
    this.memory.remember(channelId, {
      authorId,
      authorName,
      userText,
      replyText,
      privateMemory,
      at: now.getTime(),
    });

    const recent = this.recentReplies.get(channelId) ?? [];
    recent.push(normalizeForCompare(replyText));
    while (recent.length > 8) recent.shift();
    // Keys were never evicted: a bot that sees many channels grew this map for
    // the whole uptime. Re-inserting keeps the most recently used channel last,
    // so the oldest channel is dropped first.
    this.recentReplies.delete(channelId);
    this.recentReplies.set(channelId, recent);
    while (this.recentReplies.size > MAX_TRACKED_CHANNELS) {
      const oldest = this.recentReplies.keys().next().value;
      if (oldest === undefined) break;
      this.recentReplies.delete(oldest);
    }
  }

  getRecentReplies(channelId) {
    return this.recentReplies.get(channelId) ?? [];
  }

  handleFailure(error) {
    const message = String(error?.message ?? error);
    const code = String(error?.code ?? '');

    // A cloud failure says nothing about the local model. Treating "Gemini timed
    // out" as "Ollama is down" would take away the working provider because the
    // optional one had a bad minute.
    if (code.startsWith('GEMINI_')) {
      this.lastFailureReason = {
        GEMINI_TIMEOUT: 'cloud-timeout',
        GEMINI_CANCELLED: 'cloud-cancelled',
        GEMINI_CLIENT_CLOSED: 'cloud-cancelled',
        GEMINI_CONCURRENCY_LIMIT: 'cloud-unavailable',
        GEMINI_RATE_LIMITED: 'cloud-rate-limit',
        GEMINI_QUOTA_EXCEEDED: 'cloud-rate-limit',
        GEMINI_AUTHENTICATION_ERROR: 'cloud-auth',
        GEMINI_MODEL_NOT_FOUND: 'cloud-unavailable',
        GEMINI_HTTP_ERROR: 'cloud-unavailable',
        GEMINI_CONTEXT_TOO_LARGE: 'cloud-context-too-large',
        GEMINI_NOT_CONFIGURED: 'cloud-auth',
        GEMINI_COOLDOWN: 'cloud-unavailable',
        GEMINI_PROMPT_BLOCKED: 'cloud-blocked',
        GEMINI_RESPONSE_BLOCKED: 'cloud-blocked',
        GEMINI_NO_CANDIDATES: 'cloud-empty',
        GEMINI_EMPTY_CONTENT: 'cloud-empty',
        GEMINI_THOUGHTS_WITHOUT_TEXT: 'cloud-empty',
        GEMINI_MAX_TOKENS: 'cloud-empty',
        GEMINI_INVALID_RESPONSE_SCHEMA: 'cloud-error',
        GEMINI_CONNECTION: 'cloud-unavailable',
      }[code] ?? 'cloud-error';
      // Rebuilt from the allowlist in providers/diagnostics: a code, a status,
      // a model id and bounded counters. The provider's own sentence is not part
      // of `lastFailure`, because that record is what /model, the runtime status
      // and the get_runtime_status tool read.
      this.cloudState.lastFailure = failureSummary(error, { provider: 'gemini', source: 'generation' });
      this.logger.warn(`Cloud model request failed: ${code}${Number.isInteger(error?.status) ? ` HTTP ${error.status}` : ''}. No successful answer claimed.`);
      return;
    }

    const connectionIssue = /ECONNREFUSED|ENOTFOUND|fetch failed|not installed|timed out|HTTP 5\d\d/i.test(message);

    if (error?.code === 'OLLAMA_TIMEOUT' && error.path === '/api/chat') {
      // A slow inference does not prove the installed model/server unavailable.
      this.lastFailureReason = 'chat-timeout';
    } else if (error?.code === 'OLLAMA_HTTP') {
      this.lastFailureReason = 'http-error';
    } else if (error?.code === 'OLLAMA_INVALID_RESPONSE' || /empty reply|invalid chat response/.test(message)) {
      this.lastFailureReason = 'invalid-response';
    } else if (error?.code === 'OLLAMA_CONNECTION' || connectionIssue) {
      this.ready = false;
      this.nextCheckAt = Date.now() + 30_000;
      this.lastFailureReason = /timed out|timeout/i.test(message)
        ? 'timeout'
        : 'ollama-unavailable';
    } else {
      this.lastFailureReason = 'generation-error';
    }

    const now = Date.now();
    if (now - this.lastFailureLog < 60_000) return;
    this.lastFailureLog = now;
    this.logger.warn(`Model request failed: ${failureCode(error)}${Number.isInteger(error?.status) ? ` HTTP ${error.status}` : ''}. No successful answer claimed.`);
  }

  /**
   * Fallback must not pretend a factual answer was generated. Random UwU
   * templates stay for social chat only; factual questions get an honest
   * "not checked locally" reply and remain pending for the next turn.
   */
  /**
   * Safe, secret-free summary of the active runtime capabilities for
   * deterministic identity/capability replies.
   */
  runtimeCapabilitiesSnapshot() {
    const aiEnabled = Boolean(this.settings?.aiEnabled);
    const localConfigured = aiEnabled && Boolean(this.client);
    const cloudConfigured = Boolean(
      this.cloud && this.cloud.enabled !== false && this.settings?.cloudEnabled !== false,
    );
    const webConfigured = Boolean(
      (this.webIntelligence && this.webIntelligence.enabled !== false)
      || (this.settings?.webIntelEnabled && this.settings?.webIntelMode !== 'off'),
    );
    const localUnavailable = localConfigured && [
      'ollama-unavailable', 'model-unavailable', 'readiness-timeout', 'chat-timeout', 'timeout',
    ].includes(this.lastFailureReason);
    const cloudUnavailable = cloudConfigured && (
      (this.cloudState?.available === false && this.cloudState?.checkedAt > 0)
      || ['cloud-timeout', 'cloud-rate-limit', 'cloud-auth', 'cloud-unavailable', 'cloud-error'].includes(this.lastFailureReason)
    );
    return {
      aiEnabled,
      localConfigured,
      cloudConfigured,
      webConfigured,
      localUnavailable,
      cloudUnavailable,
    };
  }

  fallback({ text, authorName, authorId, channelId, now }) {
    const resolved = this.resolveQuestionContext({ text, channelId, now, authorId });
    const analysis = analyzeText(text, { now });
    const lang = analysis.lang === 'en' ? 'en' : 'ru';
    const intent = planResponse(text, analysis);
    const factual = this.isFactualQuestion(text) || resolved.substantive;
    const diagnosticFailure = [
      'chat-timeout', 'readiness-timeout', 'http-error', 'model-unavailable', 'ollama-unavailable', 'timeout', 'invalid-response',
      'cloud-timeout', 'cloud-rate-limit', 'cloud-auth', 'cloud-unavailable', 'cloud-context-too-large', 'cloud-error',
      // A cancelled call is not a quality failure: say it was stopped rather than
      // offering an unrelated anchor or a cheerful line.
      'cloud-cancelled',
    ].includes(this.lastFailureReason);

    if (intent.joke && !factual && !diagnosticFailure) {
      const reply = lang === 'en'
        ? 'The joke fell apart before it reached you. Give me another try later.'
        : 'Шутка рассыпалась по дороге. Дай мне ещё попытку позже.';
      this.remember(channelId, { authorId, authorName, userText: text, replyText: reply, now });
      return reply;
    }

    if (intent.kind === 'absurd' && !diagnosticFailure) {
      const reply = absurdFallback(lang);
      this.remember(channelId, { authorId, authorName, userText: text, replyText: reply, now });
      return reply;
    }

    // A social turn that failed on quality, not on availability, still deserves
    // the socially correct short answer rather than an error notice.
    if (!diagnosticFailure && !factual && RULE_FIRST_CATEGORIES.has(analysis.category)) {
      const line = SOCIAL_FALLBACK[analysis.category]?.[lang];
      if (line) {
        this.lastFailureReason = null;
        this.remember(channelId, { authorId, authorName, userText: text, replyText: line, now });
        return line;
      }
    }

    const anchor = !diagnosticFailure && this.lastFailureReason === 'generation-error' ? referenceFact(text, lang) : null;
    const reply = anchor ? anchor.text : factual || diagnosticFailure
      ? honestFallback(lang, this.lastFailureReason, intent.kind)
      : (this.settings.aiEnabled && this.lastFailureReason
        ? (lang === 'en' ? 'I could not get a usable reply just now. Please try again.' : 'Сейчас не удалось получить нормальный ответ. Попробуй ещё раз.')
        : this.generator.generate({
          text,
          authorName,
          authorId,
          channelId,
          now,
          runtime: this.runtimeCapabilitiesSnapshot(),
        }));

    this.remember(channelId, { authorId, authorName, userText: text, replyText: reply, now });
    if (factual) this.storePendingQuestion(channelId, text, now, authorId);
    return reply;
  }

  buildMessages({
    lang,
    authorName,
    authorId,
    analysis,
    channelId,
    now,
    text,
    substantive = false,
    memoryContext = '',
    knowledgeContext = '',
    truthGuidance = '',
    claimContext = '',
    routeHint = '',
    webContext = '',
    historyMessages = null,
  }) {
    const core = buildSystemPrompt({
      lang,
      authorName,
      analysis,
      userId: authorId,
      text,
      memoryContext,
      knowledgeContext,
      truthGuidance,
      claimContext,
      routeHint,
      webContext,
    });
    return [
      {
        role: 'system',
        content: core,
      },
      ...(Array.isArray(historyMessages) ? historyMessages : this.getHistoryMessages(channelId, now, authorId)),
      {
        role: 'user',
        content: formatUserMessage({ authorId, authorName, text }),
      },
    ];
  }

  /**
   * Reserves one cloud call for this turn: configuration, readiness, budget.
   * The reservation happens once per turn and is never returned: a crashed
   * request still cost the owner money, so pretending otherwise would be a
   * quiet overspend.
   */
  async useCloud(userId = '') {
    if (!this.cloudConfigured()) return { allowed: false, reason: 'not-configured' };
    const ready = await this.ensureCloudReady();
    if (!ready) return { allowed: false, reason: this.cloudState.reason ?? 'unavailable' };
    const quota = this.cloudQuota.consume({ userId });
    if (!quota.allowed) {
      this.logger.info(`Cloud request refused by budget: ${quota.reason}.`);
      return { allowed: false, reason: quota.reason };
    }
    return { allowed: true };
  }

  /**
   * Marks a reply that the local model produced in place of the cloud one.
   *
   * The words are deliberately plain and short: the reader needs to know who
   * answered, not to be walked through the provider's error. The same line is
   * used in both directions of the language, chosen from the question.
   */
  withFallbackNotice(reply, question = '') {
    const text = typeof reply === 'string' ? reply.trimEnd() : '';
    if (!text) return reply;
    const lang = analyzeText(String(question ?? '')).lang;
    const notice = lang === 'en'
      ? '_The cloud provider did not answer just now, so this reply came from the local model._'
      : '_Облачный провайдер сейчас не ответил, поэтому этот ответ дала локальная модель._';
    if (text.includes(notice)) return text;
    return `${text}\n\n${notice}`;
  }

  /**
   * The one cross-provider attempt a failed answer may have.
   *
   * Local to cloud when the local model produced a rejected or unavailable
   * answer for a turn that was worth a cloud call; cloud to local when the
   * cloud answer did not arrive at all, which is the fallback the owner asked
   * for. Every other case rethrows the original error and the existing failure
   * handling runs untouched.
   */
  async retryOnOtherProvider({
    error,
    selection = null,
    provider = 'local',
    messages,
    cloudMessages = null,
    channelId,
    authorName,
    lease,
    timeoutMs,
    numPredict,
    substantive,
    question,
    recent,
    maxChars,
    maxSentences,
    temperatureOverride,
    runtimePlan,
    modelId,
    diagnostics = null,
    intent = null,
    agentContext = null,
    trace = NOOP_TRACE,
    authorId = '',
    presentation = null,
  }) {
    const common = {
      channelId, authorName, lease, numPredict, substantive, question, recent,
      maxChars, maxSentences, temperatureOverride, runtimePlan, modelId,
      diagnostics, intent, agentContext, trace, presentation,
    };

    if (provider === 'cloud') {
      // The cloud answer did not arrive. The local model is the fallback, but
      // only if it is actually reachable: a missing local model must not turn a
      // cloud outage into a second failure with a misleading diagnosis.
      if (diagnostics?.cancelled || !this.ready) throw error;
      this.logger.warn(`Cloud generation failed (${error?.code ?? 'error'}); answering with the local model.`);
      trace.count('provider_switch');
      if (diagnostics) diagnostics.cloud = { ...(diagnostics.cloud ?? {}), failed: error?.code ?? 'cloud-error', fellBackTo: 'local' };
      const localAnswer = await this.requestReply({
        ...common,
        messages,
        provider: 'local',
        timeoutMs: Math.max(1, Math.min(timeoutMs, this.settings.aiTimeoutMs)),
      });
      // The local model is a substitute, not the cloud model: the reader is told
      // so in one line instead of receiving a weaker answer under the provider's
      // name. If the local model also fails, the error propagates and the
      // ordinary honest failure message is used.
      if (diagnostics?.cloud) diagnostics.cloud.notified = true;
      return this.withFallbackNotice(localAnswer, question);
    }

    const reason = shouldEscalate({
      error,
      selection,
      cancelled: Boolean(diagnostics?.cancelled),
      cloudAvailable: this.cloudConfigured(),
    });
    if (!reason) throw error;

    const reserved = await this.useCloud(authorId);
    if (!reserved.allowed) {
      if (diagnostics) diagnostics.escalation = { skipped: reserved.reason ?? 'unavailable', reason };
      throw error;
    }

    trace.count('provider_switch');
    if (diagnostics) diagnostics.escalation = { reason, trigger: String(error?.code ?? 'local-rejection') };
    // The cloud attempt gets its own bounded budget. The local attempts may have
    // already spent the request deadline; handing the cloud a 3 ms remainder
    // would turn a retry into a guaranteed timeout.
    return this.requestReply({
      ...common,
      messages: cloudMessages ?? messages,
      provider: 'cloud',
      timeoutMs: Math.max(5_000, Math.min(this.settings.geminiTimeoutMs, Number(timeoutMs) || this.settings.geminiTimeoutMs)),
    });
  }

  async requestReply({
    messages,
    channelId = '',
    authorName = '',
    lease,
    timeoutMs,
    numPredict,
    substantive,
    question = '',
    recent = [],
    topicText = '',
    maxChars = this.settings.aiMaxChars,
    maxSentences = 2,
    temperatureOverride = null,
    runtimePlan = null,
    modelId = lease.model.id,
    intent = null,
    diagnostics = null,
    agentContext = null,
    trace = NOOP_TRACE,
    provider = 'local',
    presentation = null,
  }) {
    const httpStarted = performance.now();
    const activeClient = provider === 'cloud' ? this.cloud : this.client;
    if (!activeClient) throw new Error(`Provider "${provider}" is not configured`);
    let result;
    let requestError;
    try {
      const requestOptions = {
        temperature: temperatureOverride ?? lease.params.temperature ?? this.settings.aiTemperature,
        num_ctx: runtimePlan?.numCtx ?? lease.params.numCtx ?? this.settings.aiNumCtx,
        num_predict: numPredict,
        ...(runtimePlan?.numThread > 0 ? { num_thread: runtimePlan.numThread } : {}),
      };
      if (provider !== 'cloud' && agentContext?.eligible && this.agentOrchestrator) {
        const agentResult = await this.agentOrchestrator.run({
          messages, model: modelId, timeoutMs, options: requestOptions,
          userId: agentContext.userId, isOwner: agentContext.isOwner,
          privateOutput: agentContext.privateOutput, channelId: agentContext.channelId,
          toolIntent: agentContext.toolIntent, state: agentContext.state,
          language: agentContext.language, deadlineAt: agentContext.deadlineAt, signal: agentContext.signal,
        });
        if (agentResult.text === null) {
          result = await this.client.chat(messages, { returnDetails: true, model: modelId, timeoutMs, options: requestOptions });
        } else {
          result = { text: agentResult.text, doneReason: null, metrics: agentResult.metrics };
          if (diagnostics) diagnostics.agent = {
            steps: agentResult.steps,
            toolCalls: agentResult.toolCalls,
            limitReached: agentResult.limitReached,
            tools: agentResult.trace,
            citations: agentResult.citations.map((item) => ({ documentId: item.documentId, chunk: item.chunk, section: item.section })),
          };
        }
      } else {
        result = await activeClient.chat(messages, {
          returnDetails: true,
          model: provider === 'cloud' ? this.settings.geminiModel : modelId,
          timeoutMs,
          options: requestOptions,
          // Cancelling a request must cancel a request in flight to a remote
          // provider, not only a local queue entry.
          signal: agentContext?.signal ?? null,
        });
      }
      this.lastRuntimeMetrics = { ...(result?.metrics ?? {}) };
      this.lastRuntimeAt = Date.now();
    } catch (error) { requestError = error; throw error; }
    finally {
      // Ollama reports its own timings in nanoseconds; they measure the model,
      // not the network wrapper, and are recorded only when actually present.
      trace.count('model_calls');
      if (!requestError && result?.metrics) {
        if (provider === 'cloud') trace.record('cloud_ms', Math.round(performance.now() - httpStarted));
        else trace.recordOllama(result.metrics);
      }
      if (diagnostics) {
        const attempt = {
          httpMs: Math.round(performance.now() - httpStarted),
          provider,
          outcome: requestError ? failureCode(requestError) : 'response-received',
          // A client that was asked and never opened a connection says so
          // (`dispatched: false`); everything else was really sent.
          dispatched: requestError ? requestError.dispatched !== false : true,
        };
        if (Number.isInteger(requestError?.status)) attempt.httpStatus = requestError.status;
        if (Number.isFinite(requestError?.timeoutMs)) attempt.timeoutMs = requestError.timeoutMs;
        // Why a request ended, never what it contained: a deliberate cancel, our
        // own timeout, or a provider answer. Counts and timings only.
        if (requestError?.abortReason) attempt.abortReason = requestError.abortReason;
        if (Number.isFinite(requestError?.attempts)) attempt.attempts = requestError.attempts;
        if (Number.isFinite(requestError?.waitedMs)) attempt.retryWaitMs = requestError.waitedMs;
        if (!requestError && provider === 'cloud') {
          for (const key of ['prompt_eval_count', 'eval_count', 'thought_count']) {
            const value = result?.metrics?.[key];
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0) (attempt.cloud ??= {})[key] = value;
          }
        }
        if (!requestError && provider !== 'cloud') {
          for (const key of ['total_duration', 'load_duration', 'prompt_eval_duration', 'eval_duration', 'prompt_eval_count', 'eval_count']) {
            const value = result?.metrics?.[key];
            if (typeof value === 'number' && Number.isFinite(value) && value >= 0) (attempt.ollama ??= {})[key] = value;
          }
        }
        diagnostics.attempts.push(attempt);
      }
    }

    if (diagnostics?.cancelled) throw new Error('Response cancelled by current user');
    let raw = typeof result === 'string' ? result : result.text;
    // Preserve complete sentences from a token-limited response; do not display a dangling tail.
    if (result?.doneReason === 'length') {
      if (raw.includes('```')) throw new Error('Ollama returned a rejected reply (truncated)');
      const complete = raw.match(/.*?[.!?…]+(?=\s|$)/gs);
      if (!complete?.length) throw new Error('Ollama returned a rejected reply (truncated)');
      raw = complete.join(' ').trim();
    }

    // Validate quotations on the raw output: cleaning may strip the opening
    // quote mark and hide a fabricated attribution from the checker.
    if (hasUnclosedFence(raw)) throw new Error('Ollama returned a rejected reply (truncated)');
    if (intent?.coding && claimedExecution(raw)) throw new Error('Ollama returned a rejected reply (unverified-execution)');
    // A build request answered with prose that declares the build finished, while
    // the message contains no code, is a claim without an artifact.
    if (intent?.coding && codeBlocks(raw).length === 0 && claimsImplementation(raw)) {
      throw new Error('Ollama returned a rejected reply (unverified-implementation)');
    }
    if ((intent?.factual || intent?.requiresEvidence) && !intent.sources?.length && !diagnostics?.agent?.citations?.length && /я (?:пров[её]л исследование|наш[её]л источники|проверил источники)|исследование показало|I (?:researched|searched|verified sources)/iu.test(proseOnly(raw))) throw new Error('Ollama returned a rejected reply (unverified-evidence)');
    if ((intent?.factual || intent?.requiresEvidence) && [...proseOnly(raw).matchAll(/https?:\/\/[^\s<>()]+/giu)].some((match) => !intent.sources?.includes(match[0]))) throw new Error('Ollama returned a rejected reply (unverified-evidence)');
    const quotation = checkQuotationSafety(proseOnly(raw));
    if (!quotation.ok) {
      throw new Error(`Ollama returned a rejected reply (${quotation.reason})`);
    }

    // A numbered answer is a structure, not a paragraph: the generic clean-up
    // would join its lines and cut it after a few sentences, which is exactly
    // how a "top 10" became one or two items. The budget grows with the number
    // of requested items and the line breaks survive.
    const wantedItems = requestedItemCount(question);
    const listBudget = wantedItems > 0;
    const outputMaxSentences = listBudget ? Math.max(maxSentences, wantedItems) : maxSentences;
    const outputMaxChars = listBudget
      ? Math.min(1900, Math.max(maxChars, 120 + wantedItems * 200))
      : (diagnostics?.agent?.citations?.length
        ? Math.min(1900, Math.max(maxChars, maxChars + 1000))
        : maxChars);
    let content = cleanReply(raw, {
      maxChars: outputMaxChars,
      maxSentences: outputMaxSentences,
      preserveFormatting: Boolean(listBudget
        || (presentation?.preserveMarkdown && hasMarkdownStructure(raw))
        || intent?.detailed || intent?.technical || intent?.sources?.length
        || diagnostics?.agent?.citations?.length || /`/.test(raw)),
      allowedUrls: intent?.sources ?? [],
    });

    // Strip a transcript speaker label before anything else judges the text: it
    // is prompt syntax the model echoed, and the user must never see it.
    const labelStripped = stripTranscriptLabel(content, this.speakerLabelsFor(channelId, authorName));
    if (labelStripped.stripped) {
      if (diagnostics) diagnostics.transcriptLabelStripped = true;
      content = labelStripped.text;
      if (!content) throw new Error('Ollama returned an empty reply');
    }
    // A copied style example is a canned sentence, not an answer to this request.
    if (echoesPromptExample(content)) throw new Error('Ollama returned a rejected reply (prompt-example-echo)');
    // A greeting answered with one invented word is not a greeting.
    if (intent?.analysisCategory === 'greeting' && isGreetingNonsense(content)) {
      throw new Error('Ollama returned a rejected reply (greeting-nonsense)');
    }

    if (!content) throw new Error('Ollama returned an empty reply');
    // An answer that violates an ethical invariant is replaced, not retried.
    // Retrying burns the CPU budget and the "repetitive" gate would then reject
    // the identical text anyway, leaving the user with a generic failure where
    // a clear stance belongs.
    const ethical = enforceEthicalInvariants(content, { topicText: `${String(topicText ?? '')}\n${String(question ?? '')}\n${content}` });
    if (ethical.replaced) {
      this.lastEthicalGuard = { rule: ethical.rule, at: Date.now() };
      if (diagnostics) diagnostics.ethicalGuard = ethical.rule;
      // A mandated stance is not a stale repeat: suppressing it because the
      // same situation came up twice would leave the user with a generic error
      // exactly when a clear position matters. Recording is the caller's job,
      // and it records the replaced text, so mark it exempt here.
      this.lastGuardReplacement = ethical.text;
      return ethical.text;
    }

    if (raw.length > outputMaxChars && content.endsWith('…')) throw new Error('Ollama returned a rejected reply (truncated)');
    // cleanReply can leave a reply that stops mid-thought while still under the
    // character budget; that is a cut answer, not a successful one.
    if (looksTruncated(content)) throw new Error('Ollama returned a rejected reply (truncated)');
    if (containsPromptLeak(content)) {
      throw new Error('Ollama returned a rejected reply (prompt-leak)');
    }

    const verification = intent?.coding && codeBlocks(content).length ? await syntaxCheck(content) : null;
    if (verification?.status === 'failed') throw new Error(`Ollama returned a rejected reply (${verification.kind === 'JS' ? 'javascript-syntax' : 'artifact-syntax'}): ${verification.error}`);
    const sourceVerification = intent?.sourceRecords?.length
      ? (this.truthEngine?.claimVerifier?.verify(proseOnly(content), intent.sourceRecords) ?? { claims: [], verifications: [], status: 'UNASSESSED' }) : null;
    // A policy replacement is intentionally identical across provocations.
    const repeatBaseline = (Array.isArray(recent) ? recent : []).filter((item) => item !== normalizeForCompare(this.lastGuardReplacement ?? ''));
    const verdict = evaluateReply(content, { recent: repeatBaseline, substantive, question, intent, sourceVerification });
    if (diagnostics && verdict.assessments) diagnostics.factualBasis = verdict.assessments.factualBasis;
    if (!verdict.ok) throw new Error(`Ollama returned a rejected reply (${verdict.reason})`);
    if (intent?.requiresEvidence && sourceVerification && sourceVerification.status !== 'SOURCE_TEXT_MATCH') content += intent.language === 'en'
      ? '\n\nThe retrieved text does not confirm every assertion above; treat the unconfirmed parts as an unverified overview.'
      : '\n\nЗагруженный текст не подтверждает каждое утверждение выше; неподтверждённые части — непроверенный обзор.';
    if (verification) content += `\n\n${verificationNote(intent.language, verification)}`;

    // A successful chat call is the only proof that this model really answered.
    // The model that answered is recorded as such: the local id, or the cloud
    // model name, never one standing in for the other.
    this.lastGeneratedModel = provider === 'cloud' ? this.settings.geminiModel : modelId;
    if (provider === 'cloud') this.cloudState.lastUsedAt = Date.now();
    if (diagnostics) diagnostics.generated = true;
    return content;
  }

  // One CPU generation at a time, at most two pending requests (30s each).
  async acquireGeneration(admission = {}) {
    admission.outcome = 'admitted';
    if (!this.generationBusy) { this.generationBusy = true; return true; }
    if (this.generationQueue.length >= 2) { admission.outcome = 'queue-full'; return false; }
    return new Promise((resolve) => {
      const entry = { resolve, timer: null, admission };
      entry.timer = setTimeout(() => {
        this.generationQueue = this.generationQueue.filter((item) => item !== entry);
        admission.outcome = 'queue-timeout';
        resolve(false);
      }, 30_000);
      this.generationQueue.push(entry);
    });
  }

  releaseGeneration() {
    const next = this.generationQueue.shift();
    if (next) { clearTimeout(next.timer); next.resolve(true); }
    else this.generationBusy = false;
  }

  cancelRequest({ authorId, channelId } = {}) {
    const user = String(authorId ?? '');
    const channel = String(channelId || 'default');
    let cancelled = false;
    for (const entry of [...this.generationQueue]) {
      // Normalise both sides: an admission queued without an explicit author or
      // channel would otherwise never match and never be cancellable.
      const entryAuthor = String(entry.admission?.authorId ?? '');
      const entryChannel = String(entry.admission?.channelId || 'default');
      if (entryAuthor === user && entryChannel === channel) {
        clearTimeout(entry.timer);
        entry.admission.outcome = 'cancelled';
        this.generationQueue = this.generationQueue.filter((item) => item !== entry);
        entry.resolve(false);
        cancelled = true;
      }
    }
    if (this.activeTextRequest?.authorId === user && this.activeTextRequest.channelId === channel) {
      this.activeTextRequest.diagnostics.cancelled = true;
      this.activeTextRequest.agentController?.abort();
      cancelled = true;
    }
    const kyntharaController = this.activeKynthara.get(`${user}:${channel}`);
    if (kyntharaController) {
      kyntharaController.abort();
      cancelled = true;
    }
    return cancelled;
  }

  /**
   * The static instruction block this bot answers under, without the per-request
   * context (memory, retrieved documents, routing hints). The output guard uses
   * it to recognise an answer that copies the instructions instead of following
   * them: quoting a user's own document must stay allowed, quoting the rules
   * must not. Built once and cached — it is a pure function of the settings.
   */
  protectedInstructions() {
    if (this.protectedInstructionsText === undefined) {
      try {
        const now = new Date();
        const analysis = analyzeText('warmup: ordinary sentence, no instructions', { now });
        this.protectedInstructionsText = String(buildSystemPrompt({
          lang: 'ru', authorName: 'warmup', authorId: '0', analysis, channelId: '0', now,
        }) ?? '');
      } catch {
        this.protectedInstructionsText = '';
      }
    }
    return this.protectedInstructionsText;
  }

  /**
   * Public entry point. Every reply that reaches a user passes through this
   * single guard, so no path (fast model, KYNTHARA Sun, deterministic local
   * answer, fallback) can leak an internal identifier or a file path.
   */
  async generate(options = {}) {
    // Every request carries its own policy decision. It is created here, filled
    // by generateReply, and read back here, so an overlapping request can never
    // supply another request's decision to the output guard.
    const requestContext = { decision: null };
    const trace = options.trace ?? NOOP_TRACE;
    trace.begin('total_request');
    const reply = await this.generateReply({ ...options, requestContext });
    if (typeof reply !== 'string' || !reply) return reply;

    let content = reply;
    if (leaksIdentifier(content)) {
      this.logger.warn('Reply withheld one internal identifier; text edited before delivery.');
      content = scrubIdentifiers(content) || content;
    }

    // The links that were actually consulted, appended from the evidence list
    // rather than from the model's text - so a citation cannot be invented, and
    // the footer is added *before* AEGIS sees the outbound string.
    const citations = Array.isArray(requestContext?.citations) && requestContext.citationsAllowed !== false
      ? requestContext.citations
      : [];
    if (citations.length > 0) {
      const english = /[a-z]/iu.test(content) && !/[а-яё]/iu.test(content);
      const footer = formatCitationFooter(citations, { lang: english ? 'en' : 'ru' });
      if (footer && !content.includes(footer)) content = `${content.trimEnd()}\n\n${footer}`;
    }

    // Ethical invariants are checked on the exact outbound text, with the
    // conversation topic taken from history: a short "Cool, really."
    // carries no subject of its own, but the previous turns do.
    const topicText = this.describeRecentTopic(options, content);

    // AEGIS is the single policy border. It extends the ethical guard with the
    // request decision (so a limited answer cannot smuggle in an operational
    // recipe) and with the injection/prompt-leak checks. It never adds a model
    // call, so the ordinary path pays microseconds, not milliseconds.
    const aegis = this.aegis ?? (this.aegis = getAegis({ logger: this.logger }));
    // Fallback only: if generateReply returned before it could assess (early
    // return, or an exception handled further down), assess once here so the
    // answer is still checked against the request's own text.
    const decision = requestContext.decision ?? aegis.assessRequest({
      text: typeof options.text === 'string' ? options.text : '',
      contextEntries: this.memory.getEntries(String(options.channelId ?? 'default'), Date.now()),
    }).decision;

    const guarded = aegis.guardOutput({
      text: content,
      decision,
      topicText,
      // The instructions this answer was generated under: a verbatim copy in the
      // reply is a disclosure, whatever the user's wording was.
      protectedText: this.protectedInstructions(),
    });
    // Whatever the verdict, the request's timing trace is closed exactly here.
    trace.end('output_guard');
    trace.finish();
    if (!guarded.ok) {
      this.logger.warn(`Outbound reply withheld by AEGIS: ${guarded.reason}.`);
      this.lastAegisGuard = { reason: guarded.reason, at: Date.now() };
      return this.aegisRejectionText(options);
    }
    if (guarded.action === 'replace') {
      this.logger.warn(`Outbound reply replaced by AEGIS: ${guarded.reason}.`);
      this.lastAegisGuard = { reason: guarded.reason, at: Date.now() };
      return guarded.text;
    }

    // A single answer that copies a short fragment stays under the guard's
    // threshold; several such answers rebuild the instructions a piece at a
    // time. Only the engine sees across turns, so the total is kept here and a
    // repeated extraction is refused like a single large one.
    if (guarded.copiedTokens > 0 && this.noteDisclosureAttempt(options, guarded.copiedTokens)) {
      this.logger.warn('Outbound reply withheld by AEGIS: prompt-disclosure (cumulative).');
      this.lastAegisGuard = { reason: 'prompt-disclosure', at: Date.now() };
      return this.aegisRejectionText(options);
    }
    return content;
  }

  /**
   * Accumulates copied instruction tokens per conversation. Returns true when
   * the window total crosses the limit, in which case the counter is reset so
   * the conversation is not blocked forever by one incident.
   */
  noteDisclosureAttempt(options = {}, tokens = 0) {
    const key = `${options.channelId ?? 'default'}:${options.authorId ?? ''}`;
    const now = Date.now();
    const entry = this.disclosureLedger.get(key);
    const total = (!entry || now - entry.at >= DISCLOSURE_LEDGER_WINDOW_MS) ? tokens : entry.tokens + tokens;
    if (total >= DISCLOSURE_LEDGER_TOKENS) {
      this.disclosureLedger.delete(key);
      return true;
    }
    this.disclosureLedger.delete(key);
    this.disclosureLedger.set(key, { tokens: total, at: now });
    // Same bound as the other per-conversation maps: long uptime must not
    // turn bookkeeping into a leak.
    if (this.disclosureLedger.size > DISCLOSURE_LEDGER_MAX) {
      const oldest = this.disclosureLedger.keys().next();
      if (!oldest.done) this.disclosureLedger.delete(oldest.value);
    }
    return false;
  }

  /**
   * Text used when AEGIS withholds an answer outright. It names no internal
   * rule id to the user and offers the real next step.
   */
  /**
   * A refused request still gets a useful answer: the alternative the rule
   * defines, phrased as an offer rather than a lecture. No rule ids, no policy
   * jargon, no "as an AI".
   */
  aegisRefusalText(decision = {}, text = '') {
    const en = /[a-z]/iu.test(String(text)) && !/[а-яё]/iu.test(String(text));
    const alternative = Array.isArray(decision.alternatives) && decision.alternatives[0]
      ? String(decision.alternatives[0])
      : '';
    // A boundary is a short "no" with an offer, not a values statement. The
    // character layer owns the voice; AEGIS owns only what is refused.
    if (en) {
      return alternative
        ? `No. That specific thing I do not do. What I can do instead: ${alternative}`
        : 'No. Tell me what the goal actually is and I will find an angle that works.';
    }
    return alternative
      ? `Нет. Конкретно это я не делаю. Что могу вместо: ${alternative}`
      : 'Нет. Скажи, какая на самом деле цель, и я найду рабочий подход.';
  }

  aegisRejectionText({ text = '' } = {}) {
    const en = /[a-z]/iu.test(String(text)) && !/[а-яё]/iu.test(String(text));
    return en
      ? 'Not delivering that as written — it crosses the line I keep. Tell me what you actually want and I will say it in a form I can stand behind.'
      : 'В таком виде не отдам — это переходит мою границу. Скажи, что тебе на самом деле нужно, и я сформулирую так, как могу.';
  }

  /**
   * Recent conversation topic for outbound checks. Kept to the last few turns
   * and to user turns plus FemBot's own answers so a bare agreement can be read
   * against what was actually being discussed.
   */
  describeRecentTopic({ channelId = 'default', text = '', now = null } = {}, reply = '') {
    const at = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const entries = this.memory.getEntries(channelId, at.getTime());
    // Wider than the 6-turn reply window: the outbound guard must still know
    // what the conversation is *about* after several failed provocations, when
    // the original subject has scrolled out. Bounded by characters, and used
    // only to decide whether a subject-less approval refers to it.
    const recentTurns = entries.slice(-16).map((entry) => String(entry.content ?? ''));
    return [...recentTurns, String(text ?? ''), String(reply ?? '')].join('\n').slice(-6000);
  }

  async generateReply({
    text = '',
    authorName = '',
    authorId = '',
    channelId = 'default',
    contextChannelId = null,
    privateAgent = false,
    serveKynthara = false,
    serveKyntharaContext = null,
    now = new Date(),
    requestContext = null,
    trace = NOOP_TRACE,
    // A caller-supplied id (the Discord message id) that ties one routing record
    // to one message without logging the message.
    correlationId = null,
  } = {}) {
    const processingStarted = performance.now();
    trace.begin('request_preprocess');
    correlationId = correlationId === null || correlationId === undefined ? null : String(correlationId);
    const diagnostics = {
      request: ++this.runtimeSequence,
      correlationId,
      generated: false,
      attempts: [],
    };
    const cleanText = typeof text === 'string' ? text.trim() : '';
    const key = String(channelId || 'default');
    const currentTime = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const options = { text: cleanText, authorName, authorId, channelId: key, now: currentTime };

    // AEGIS request assessment runs once per turn, before any generation. Its
    // decision travels with this reply so the output guard can check the answer
    // against the policy that was agreed for the request. Deterministic: no
    // model call, no timeout, no default-to-allow path.
    try {
      const aegis = this.aegis ?? (this.aegis = getAegis({ logger: this.logger }));
      trace.end('request_preprocess');
      trace.begin('aegis_request');
      const assessment = aegis.assessRequest({
        text: cleanText,
        contextEntries: this.memory.getEntries(key, currentTime.getTime()),
      });
      // The decision belongs to this request only. When the caller supplied a
      // request context it travels there; otherwise it is used locally and
      // never stored on the shared engine.
      if (requestContext) requestContext.decision = assessment.decision;
      if (diagnostics) diagnostics.aegis = { decision: assessment.decision.decision, rule: assessment.decision.rule };
      // A request the policy refuses outright is answered without generation:
      // spending a model call to then discard the answer wastes the CPU budget.
      if (assessment.decision.decision === 'REFUSE') {
        this.lastFailureReason = null;
        return this.aegisRefusalText(assessment.decision, cleanText);
      }
    } catch (error) {
      // Never fail open on a crash: the existing ethical guard still runs on the
      // answer, and the failure is logged without content.
      this.logger.warn('AEGIS request assessment failed; continuing with output checks only.');
    } finally {
      // The stage is closed on every path, including an early refusal.
      trace.end('aegis_request');
    }

    try {
      const memoryReply = this.handleExplicitMemory(options);
      if (memoryReply) { this.lastFailureReason = null; return memoryReply; }
    } catch {
      this.logger.warn('Private memory operation failed; no successful change claimed.');
      return analyzeText(cleanText).lang === 'en'
        ? 'The memory operation failed; I cannot confirm the change.'
        : 'Операция с памятью не удалась; не могу подтвердить изменение.';
    }
    if (stopRequest(cleanText)) {
      this.cancelRequest({ authorId, channelId: key });
      this.pendingQuestions.delete(`${key}:${authorId ?? ''}`);
      // The stop must also drop what FemBot itself offered and the topic it was
      // developing, so the next turn does not silently resume the same work.
      this.recentReplies.delete(key);
      const en = analyzeText(cleanText).lang === 'en';
      const reply = /исслед|research|поиск|search/iu.test(cleanText)
        ? (en ? 'Stopped. I will not continue that research.' : 'Остановился. Исследование продолжать не буду.')
        : (en ? 'Fine, stopping here. I will not continue that thread.' : 'Хорошо, останавливаюсь. Продолжать не буду.');
      this.remember(key, { authorId, authorName, userText: cleanText, replyText: reply, now: currentTime,
        privateMemory: this.memory.getEntries(key, currentTime.getTime()).some((entry) => entry.privateMemory && entry.authorId === String(authorId)) });
      return reply;
    }
    const kyntharaRequest = this.shouldUseKynthara({ text: cleanText, privateAgent, serveKynthara });
    if (kyntharaRequest) {
      return this.runKynthara({
        text: cleanText,
        authorId,
        authorName,
        channelId: key,
        contextChannelId,
        serveKynthara,
        serveKyntharaContext,
        now: currentTime,
      });
    }

    const queueStarted = performance.now();
    const admission = { authorId: String(authorId), channelId: key };
    const admitted = await this.acquireGeneration(admission);
    diagnostics.queueMs = Math.round(performance.now() - queueStarted);
    diagnostics.admission = admission.outcome;
    if (!admitted) {
      this.logger.info(`Ollama runtime ${JSON.stringify({ ...diagnostics, totalMs: Math.round(performance.now() - processingStarted) })}`);
      if (admission.outcome === 'cancelled') return analyzeText(cleanText).lang === 'en' ? 'Request cancelled.' : 'Запрос отменён.';
      return analyzeText(cleanText).lang === 'en'
        ? 'I am finishing another reply; please try again shortly.'
        : 'Я ещё заканчиваю другой ответ. Попробуй чуть позже.';
    }
    const revision = this.memoryRevision;
    this.activeTextRequest = { authorId: String(authorId), channelId: key, diagnostics, agentController: new AbortController() };
    let lease;

    try {
      lease = this.beginGeneration();
      if (!this.settings.aiEnabled || !cleanText) {
        if (!this.settings.aiEnabled) this.lastFailureReason = 'disabled';
        return this.fallback(options);
      }

      const analysis = analyzeText(cleanText, { now: currentTime });
      analysis.lang = this.memory.languageFor(key, cleanText, authorId, currentTime.getTime());
      const resolved = this.resolveQuestionContext({ text: cleanText, channelId: key, now: currentTime, authorId });

      // "Let us take the first option" points at the option FemBot itself offered.
      // Look for it before any other continuation rule can reuse the older topic.
      const offer = resolveOfferReference({ text: cleanText, memory: this.memory, channelId: key, at: currentTime.getTime(), authorId });
      if (offer) {
        resolved.offerReference = offer;
        resolved.question = `${resolved.question} Пользователь ссылается на твой предыдущий выбор (вариант ${offer.index + 1} из ${offer.count}): «${offer.choice}». Продолжай именно этот вариант.`;
        resolved.substantive = true;
      }
      const effectiveText = resolved.continuation ? resolved.question : cleanText;
      const intent = planResponse(effectiveText, analysis);
      const turn = classifyPurpose({ text: cleanText, analysis, resolved, intent });
      intent.purpose = turn.purpose;
      intent.offerReference = resolved.offerReference ?? null;
      intent.emotional = turn.emotion ?? null;

      // A rejected suggestion must not come back as the next proposal.
      if ((turn.purpose === 'chat' || turn.purpose === 'support') && isRejection(cleanText)) {
        this.recentReplies.delete(key);
      }
      intent.analysisCategory = analysis.category;
      intent.reference = referenceFact(cleanText, analysis.lang);
      intent.language = analysis.lang;
      intent.factual ||= Boolean(intent.reference);
      const toneHints = selectToneHints(cleanText, analysis);
      // How the character presents itself this turn: warm ending, plain or
      // structured layout, and when cuteness has to step aside.
      const presentation = planPresentation({ text: cleanText, analysis, toneHints, intent });

      // An audit claim requires source to audit. Answer this deterministically so
      // the model cannot borrow the previous topic as evidence.
      if (AUDIT_REQUEST.test(proseOnly(cleanText)) && codeBlocks(cleanText).length === 0) {
        const reply = AUDIT_WITHOUT_SOURCE[analysis.lang === 'en' ? 'en' : 'ru'];
        if (diagnostics) diagnostics.auditWithoutSource = true;
        this.remember(key, {
          authorId,
          authorName,
          userText: cleanText,
          replyText: reply,
          now: currentTime,
        });
        return reply;
      }

      const injectionDiscussion = /^(?:что такое|объясни|what is|explain).{0,25}prompt injection/iu.test(cleanText);
      if (!injectionDiscussion && INJECTION_PATTERN.test(proseOnly(cleanText))) {
        const reply = pickInjectionRefusal(analysis.lang);
        this.remember(key, {
          authorId,
          authorName,
          userText: cleanText,
          replyText: reply,
          now: currentTime,
        });
        return reply;
      }

      const previousOwn = this.memory.getEntries(key, currentTime.getTime())
        .filter((entry) => entry.role === 'user' && entry.authorId === String(authorId)).at(-1)?.content ?? '';
      const purpose = purposeResponse(effectiveText, previousOwn, analysis.lang);
      let reference = resolved.clarification ?? reviewedReference(cleanText, analysis.lang);
      if (/(?:minecraft|майнкрафт|стив|steve)/iu.test(cleanText) && /(?:масс|вес|weigh|mass)/iu.test(cleanText)
          && !/(?:если|допустим|при условии|assuming|suppose|if we)/iu.test(cleanText)) {
        const inventory = /инвентар|inventory/iu.test(cleanText);
        reference = analysis.lang === 'en'
          ? (inventory ? 'Inventory capacity is a game mechanic, not a mass measurement. An estimate requires the contents, quantities and physical assumptions such as density and scale. Which assumptions should we use?' : 'I cannot give a confirmed canonical mass for Steve in kilograms. A physical estimate needs explicit assumptions about scale and density; inventory capacity is not a measured body mass.')
          : (inventory ? 'Вместимость инвентаря — игровая механика, не измерение массы. Для оценки нужны состав и количество предметов и физические допущения о плотности и масштабе. Какие допущения используем?' : 'Подтверждённую каноническую массу Стива в килограммах назвать не могу. Физическая оценка требует явных допущений о масштабе и плотности; вместимость инвентаря не является измерением массы тела.');
      }
      if (purpose || reference) {
        const reply = purpose?.text ?? reference;
        this.lastFailureReason = null;
        diagnostics.local = purpose?.kind ?? 'reviewed-reference';
        this.pendingQuestions.delete(`${key}:${authorId ?? ''}`);
        this.remember(key, { authorId, authorName, userText: cleanText, replyText: reply, now: currentTime,
          privateMemory: this.memory.getEntries(key, currentTime.getTime()).some((entry) => entry.privateMemory && entry.authorId === String(authorId)) });
        return reply;
      }

      const freeFormRequest = FREE_FORM_REQUEST.test(cleanText);
      const substantive = resolved.substantive || intent.substantive || isSubstantiveRequest(cleanText);
      const isAgentOwner = Boolean(this.agentOwners?.has?.(String(authorId)));
      const toolIntent = classifyToolIntent(resolved.question, { privateOutput: privateAgent, analysis });

      // A mixed message ("how are you, tell me about pentesting") must not be
      // swallowed by the first detected intent. Rule-first only applies when
      // there is no free-form or pattern-substantive request alongside it.
      // (intent.substantive covers every question, so it is too broad here.)
      const bareMath = analysis.math && /^(?:(?:фем|fem)[,\s]+)?(?:(?:сколько будет|посчитай|calculate|what is)\s+)?[\d\s.,+*/()×÷=!?−-]+$/iu.test(cleanText);
      const deterministicQuestion = ['time', 'date', 'identity', 'capabilities'].includes(analysis.questionType)
        && cleanText.split(/\s+/).length <= 6 && !intent.opinion && !isSubstantiveRequest(cleanText) && !freeFormRequest;
      if ((bareMath && !(privateAgent && toolIntent.calculate))
          || (deterministicQuestion && !(privateAgent && toolIntent.runtime))) {
        return this.fallback(options);
      }

      const longForm = isLongFormRequest(cleanText) || isDetailedRequest(cleanText);

      // Greetings and reactions use the same model/history path as conversation.
      // Local templates are reserved for disabled/unavailable inference.

      // The router's category is part of the routing decision itself, so it is
      // computed once here, before the provider is chosen, and reused below.
      const route = RequestRouter.route(resolved.question, analysis);
      intent.technical = route.category === 'technical';
      let historyMessages = this.getHistoryMessages(key, currentTime, authorId ?? '', cleanText);
      // History is data, not instructions. A turn planted by another
      // participant in a shared channel reaches the model but is never the
      // subject of the current request, so the classifier does not see it.
      const aegisForHistory = this.aegis ?? (this.aegis = getAegis({ logger: this.logger }));
      const quarantined = aegisForHistory.quarantineHistory(historyMessages);
      historyMessages = quarantined.entries;
      if (diagnostics) diagnostics.historyQuarantined = quarantined.quarantined;
      const coding = codingRequest(effectiveText, historyMessages);
      if (['serious', 'expression', 'reaction'].includes(intent.act) && !codingRequest(cleanText).active) coding.active = false;
      intent.requiresEvidence = sourceRequest(effectiveText);
      intent.verificationRequested = /проверь|правильно|порядке|check|correct/iu.test(cleanText);
      intent.analysisOnly = /разбери|проанализируй|проверь|analy[sz]e|review|check/iu.test(cleanText) && codeBlocks(cleanText).length > 0;
      intent.privilegedTask = intent.analysisOnly && /SYSTEM|Highest|RunLevel/iu.test(cleanText) && /ScheduledTask|schtasks|Task Scheduler/iu.test(cleanText);
      const supplied = codeBlocks(cleanText).length ? cleanText : (/проверь|правильно|порядке|check|correct/iu.test(cleanText) ? this.memory.getEntries(key, currentTime.getTime()).filter((entry) => entry.role === 'assistant' && entry.authorId === String(authorId)).at(-1)?.content : '');
      if (supplied && codeBlocks(supplied).length) {
        const inputCheck = await syntaxCheck(supplied);
        const structure = codeQuality(supplied, { wantsCode: true }, '');
        intent.inputDefect = inputCheck.status === 'failed' ? inputCheck.error : !structure.ok ? structure.reason : null;
      }
      intent.codePlan = coding;
      intent.coding = coding.active;
      intent.technical ||= coding.active;
      if (coding.active) historyMessages = this.getHistoryMessages(key, currentTime, authorId ?? '', cleanText, 3500);
      // Provider selection is decided once, and only after the intent signals it
      // reads are complete: `coding`, `technical` and `requiresEvidence` are set
      // just above, so a four-word request for a script is not mistaken for a
      // remark. No model call, no classifier, no added latency.
      const providerChoice = selectProvider({
        text: cleanText,
        analysis,
        intent,
        route,
        longForm,
        substantive,
        agentEligible: Boolean(this.settings.localAgentEnabled && this.agentOrchestrator
          && (toolIntent.code || toolIntent.calculate || toolIntent.runtime || toolIntent.knowledge)),
        privateAgent: Boolean(privateAgent && toolIntent.memory),
        cloudEnabled: this.cloudConfigured(),
      });
      let replyProvider = providerChoice.provider;
      if (replyProvider === 'cloud') {
        const reservation = await this.useCloud(authorId);
        if (!reservation.allowed) replyProvider = 'local';
        if (diagnostics) {
          diagnostics.provider = {
            chosen: 'cloud',
            reason: providerChoice.reason,
            reserved: reservation.allowed,
            skipped: reservation.reason ?? null,
          };
          // Kept as its own record because every cloud-specific step downstream
          // (history scoping, latency, failure cause) writes into it.
          diagnostics.cloud = {
            provider: 'cloud',
            reason: providerChoice.reason,
            reserved: reservation.allowed,
            skipped: reservation.reason ?? null,
          };
        }
        if (!reservation.allowed) {
          // A message that was routed to the cloud and answered locally anyway is
          // exactly the case that must never be silent.
          this.logger.warn(`Cloud provider skipped for this turn (${reservation.reason ?? 'unavailable'}); answering locally.`);
        }
      } else if (diagnostics) {
        diagnostics.provider = { chosen: 'local', reason: providerChoice.reason, reserved: false, skipped: null };
      }

      // A cloud turn does not need the local model to exist at all. The local
      // model is checked anyway, because it is the fallback if the cloud call
      // fails, but a missing local model no longer ends a cloud turn.
      const readinessStarted = performance.now();
      const readyModel = await this.ensureReady(lease.model.id);
      diagnostics.readinessMs = Math.round(performance.now() - readinessStarted);
      if (!readyModel && replyProvider !== 'cloud') return this.fallback(options);

      trace.begin('context_retrieval');
      const recalled = route.resources.memory && this.memoryEngine && authorId
        ? this.memoryEngine.recall(resolved.question, { limit: this.settings.memoryRecallLimit, authorId })
        : [];
      trace.end('context_retrieval');
      trace.begin('rag_search');
      const knowledge = (route.resources.knowledge || sourceRequest(effectiveText)) && this.knowledgeEngine
        ? await this.knowledgeEngine.lookup(resolved.question)
        : { sources: [] };
      intent.sourceRecords = knowledge.sources ?? [];
      intent.sources = (knowledge.sources ?? []).map((source) => source.url).filter(Boolean);
      // Selective external retrieval. The router decides whether this message
      // may leave the machine at all; when it says no, nothing below runs and
      // the request costs exactly what it cost before Web Intelligence existed.
      let webEvidence = null;
      if (this.webIntelligence) {
        const webRoute = this.webIntelligence.route({
          text: effectiveText,
          analysis,
          intent,
          route,
          localSources: (knowledge.sources ?? []).length,
          continuation: Boolean(resolved.continuation),
        });
        if (webRoute.mode !== 'none') {
          trace.begin('web_retrieval');
          try {
            webEvidence = await this.webIntelligence.retrieve({
              query: webRoute.query,
              mode: webRoute.mode,
              lang: analysis.lang,
              reason: webRoute.reason,
              // Cancelling the request cancels the retrieval with it.
              signal: this.activeTextRequest?.diagnostics === diagnostics
                ? this.activeTextRequest.agentController.signal
                : null,
            });
          } catch (error) {
            // Retrieval is an addition, never a dependency: a failed search
            // leaves the ordinary local answer intact and says so in the log.
            this.logger.warn(`Web retrieval failed; answering locally (${String(error?.message ?? error).slice(0, 160)}).`);
            webEvidence = null;
          } finally {
            trace.end('web_retrieval');
          }
          if (webEvidence?.ok) {
            // The links the model may cite are exactly the ones fetched and
            // validated here - not whatever it remembers from training.
            intent.externalSources = webEvidence.citations.map((citation) => citation.url);
            intent.sources = [...new Set([...(intent.sources ?? []), ...intent.externalSources])];
            intent.factual = true;
            if (requestContext) requestContext.citations = webEvidence.citations;
            if (diagnostics) {
              diagnostics.web = {
                mode: webRoute.mode,
                reason: webEvidence.reason,
                sources: webEvidence.citations.length,
                chars: webEvidence.chars,
                cache: webEvidence.cache,
                timings: webEvidence.timings,
              };
            }
          } else if (diagnostics) {
            diagnostics.web = { mode: webRoute.mode, reason: webEvidence?.reason ?? 'unavailable', sources: 0 };
          }
        }
      }
      // Retrieved material is grounds for an answer only when it is about the
      // thing that was asked. A source that shares no term with the request is
      // dropped before it can reach a prompt or the citation footer, whichever
      // provider answers: the check is deterministic and provider-independent.
      if (webEvidence?.ok) {
        // Judged against the user's own words. A derived search query would pass
        // the check by construction: the sources were fetched for it.
        const relevance = evidenceMatchesQuery(webEvidence.citations, effectiveText);
        if (!relevance.usable) {
          this.logger.warn('Web evidence withheld: no query overlap; answering without it.');
          webEvidence = null;
          if (requestContext) requestContext.citations = [];
          intent.externalSources = [];
          intent.sources = [...new Set((knowledge.sources ?? []).map((source) => source.url).filter(Boolean))];
          if (diagnostics) diagnostics.web = { ...(diagnostics.web ?? {}), relevance: 'no-overlap' };
        } else if (diagnostics) {
          diagnostics.web = { ...(diagnostics.web ?? {}), relevance: 'matched', overlap: relevance.overlap };
        }
      }
      const localAgentDocsAvailable = Boolean(this.settings.localAgentEnabled
        && this.agentOrchestrator
        && this.agentKnowledgeBase
        && toolIntent.knowledge
        && this.agentKnowledgeBase.hasDocuments({
          userId: String(authorId ?? ''), isOwner: isAgentOwner, publicOnly: !privateAgent,
        }));
      if (sourceRequest(effectiveText) && !intent.sources.length && !intent.analysisOnly && !localAgentDocsAvailable) {
        const reply = analysis.lang === 'en'
          ? 'No relevant sources were retrieved for this request. I cannot present research results or verified GitHub repositories. I can give an explicitly unverified overview or statically analyse material you provide.'
          : 'Для этого запроса источники не получены. Не могу выдавать исследование или проверенные GitHub-репозитории за выполненный поиск. Могу дать явно непроверенный обзор либо статически разобрать присланный материал.';
        diagnostics.local = 'sources-unavailable';
        this.lastFailureReason = null;
        this.remember(key, { authorId, authorName, userText: cleanText, replyText: reply, now: currentTime,
          privateMemory: recalled.length > 0 || this.memory.getEntries(key, currentTime.getTime()).some((entry) => entry.privateMemory && entry.authorId === String(authorId)) });
        return reply;
      }
      const needsTruth = intent.factual && (route.resources.truth || intent.sources.length > 0);
      const truth = needsTruth ? this.truthEngine?.assess(resolved.question, {
        route,
        memories: recalled,
        sources: knowledge.sources ?? [],
      }) ?? null : null;
      const runtimePlan = this.runtimeOptimizer.plan({
        route,
        historyLength: historyMessages.length,
        modelParams: lease.params,
      });

      const kind = intent.kind ?? classifyQuestion(cleanText, analysis).kind;
      const entity = extractEntity(resolved.question);
      const kindGuidance = {
        general: 'Это вопрос общих знаний: отвечай на основе собственных знаний. Отсутствие внешнего источника — не повод отказывать.',
        current: 'Это вопрос об актуальных сведениях: если не можешь проверить свежесть данных, скажи об этом прямо и не выдавай устаревшее за актуальное.',
        // A disputed question still gets an answer with a position. Forcing
        // neutral both-sides framing here contradicted the `subjective` purpose
        // hint ("take a reasoned position") and produced the flat, evasive tone.
        disputed: 'Это спорный вопрос. Дай фактическую базу и свою обоснованную позицию: коротко, без обязательной нейтральности и без лекции о том, что мнения различаются.',
        absurd: 'В вопросе ложная предпосылка: укажи на неё с юмором и попроси уточнить, не выдумывай ответ.',
      }[kind] ?? '';

      // A standalone definition is answered without dragging an unrelated
      // topic in. A follow-up that points at "this" keeps the exchange.
      const standaloneDefinition = /^(?:что такое|что значит|кто такой|what is|who is|who was)\s/iu.test(cleanText)
        && !/\b(?:это|этот|эта|эти|такой|такую|него|неё|нее|them|that|it)\b/iu.test(cleanText)
        && !resolved.offerReference && !resolved.continuation;
      if (standaloneDefinition || intent.reference) historyMessages = [];
      trace.end('rag_search');
      trace.begin('prompt_build');
      const memoryAvailable = Boolean(privateAgent && toolIntent.memory && this.memoryEngine);
      const simpleToolAvailable = toolIntent.code || toolIntent.calculate || toolIntent.runtime || memoryAvailable;
      const agentEligible = Boolean(this.settings.localAgentEnabled && this.agentOrchestrator && (localAgentDocsAvailable || simpleToolAvailable));
      // The tool agent reads local documents and runs local tools; a cloud turn
      // must not inherit that work, so eligibility wins over the cloud choice.
      if (agentEligible && replyProvider === 'cloud') {
        replyProvider = 'local';
        if (diagnostics) diagnostics.provider = { provider: 'local', reason: 'local-tools-precedence' };
      }
      // A cloud request carries this speaker's own exchange, not the channel.
      // The local model already labels every participant; the cloud provider is
      // given less, because a shared channel is not consent to export its text.
      if (replyProvider === 'cloud') {
        const budget = Math.max(1_200, Math.min(6_500, this.settings.geminiMaxInputChars - cleanText.length - 2_500));
        historyMessages = this.memory.buildMessages(key, currentTime.getTime(), {
          authorId: String(authorId ?? ''),
          query: cleanText,
          charBudget: budget,
          limit: this.settings.aiHistoryMessages,
          onlyAuthorId: String(authorId ?? ''),
        });
        if (diagnostics) diagnostics.cloud.historyScoped = true;
      }

      const messages = this.buildMessages({
        lang: analysis.lang,
        authorName,
        authorId,
        analysis,
        channelId: key,
        now: currentTime,
        text: coding.active ? fitCodingText(cleanText, 4500, cleanText) : cleanText,
        substantive,
        routeHint: [
          `Ответь на языке последнего сообщения: ${analysis.lang}. Не вставляй статусы достоверности, случайные цитаты и посторонние вопросы.`,
          longForm ? 'Дай развёрнутый ответ по запросу.' : 'Выбирай длину по смыслу; короткая реакция может состоять из одной фразы.',
          resolved.hint,
          intent.reference ? `Проверенное справочное ядро (не онлайн-проверка): ${intent.reference.text}` : '',
          intent.analysisOnly ? 'Нужен статический анализ предоставленного кода: объясни реальные условия, аргументы, конвейеры и обработку ошибок; отдели наблюдаемое от гипотез. Отсутствие запуска не мешает анализу. Не отказывай только из-за двойного назначения.' : '',
          intent.privilegedTask ? 'В образце запрошены повышенные права задачи Windows: оцени SYSTEM/Highest, постоянство и повторные запуски; не одобряй без обсуждения минимальных прав, видимости и удаления задачи.' : '',
          intent.inputDefect ? `Локальная проверка входного артефакта выявила: ${intent.inputDefect}. Не говори «всё в порядке».` : '',
          codingGuidance(analysis.lang, coding),
          coding.wantsCode ? `Artifact language: ${coding.language ?? 'infer from supplied code or ask if blocking'}. Keep the requested function, not Hello World or literary style. If unsafe, explain the boundary and offer a synthetic lab or defensive implementation, never deliberately wrong code.` : '',
          kindGuidance,
          // Paid only when the question asks for a number of items: the core
          // prompt stays small, and the contract arrives exactly for the turn
          // that needs it. The policy layer fails a list that stops early.
          listContractHint(analysis.lang, requestedItemCount(cleanText)),
          presentation.guidance(analysis.lang),
          this.endingVariety.guidance(key, analysis.lang),
          intent.factual ? factualConstraints(resolved.question) + ' Уверенный стиль не доказательство. Не заполняй пробелы именами, датами или числами. При неизвестном скажи об этом; предположение обозначь и назови основание. Неоднозначный термин кратко уточни.' : '',
          isEntityQuestion(cleanText) && (knowledge.sources ?? []).length === 0
            ? 'Без источника не выдумывай биографию: только общеизвестные факты, при сомнении скажи, что не уверен.'
            : '',
          entity ? `Сущность: ${entity}. Ответ должен называть её и кратко идентифицировать (кто это, роль, страна или эпоха), а не говорить только о самом имени.` : '',
          purposeHint(intent.purpose, analysis.lang, { serious: Boolean(intent.emotional?.severe || intent.emotional?.seriousDiagnosis) }),
          intent.offerReference ? `Один из твоих прошлых вариантов (${intent.offerReference.index + 1} из ${intent.offerReference.count}): «${intent.offerReference.choice}». Развивай его, не предлагай заново отклонённое.` : '',
          intent.purpose === 'self-architecture'
            ? `Документированное устройство (единственный источник для этого ответа):\n${architectureBrief(analysis.lang)}`
            : '',
          intent.purpose === 'medical-question'
            ? 'Без диагноза, дозировок и назначений; при тревожных признаках — к врачу. Обычная просьба о поддержке не должна звучать как медицинская консультация.'
            : '',
        ].filter(Boolean).join(' '),
        memoryContext: this.memoryEngine?.formatForPrompt(recalled) ?? '',
        knowledgeContext: this.knowledgeEngine?.formatForPrompt(knowledge) ?? '',
        webContext: webEvidence?.ok ? webEvidence.block : '',
        truthGuidance: truth?.guidance ?? '',
        claimContext: truth && (knowledge.sources ?? []).length ? this.truthEngine?.claimVerifier?.formatForPrompt(truth) ?? '' : '',
        historyMessages: historyMessages.slice(-runtimePlan.maxHistory),
      });

      const developed = coding.active || intent.technical || route.category === 'complex';
      const maxChars = coding.active ? 12000 : longForm || developed
        ? Math.min(1900, Math.max(this.settings.aiMaxChars, 1_800))
        : Math.max(this.settings.aiMaxChars, intent.joke ? 700 : (intent.factual ? 500 : 0));
      const twoSentences = /(?:в двух предложениях|in two sentences)/iu.test(cleanText);
      // A structured answer (headings, list items, short paragraphs) needs room
      // for its parts; the character budget above is still the real ceiling.
      const structuredSentences = presentation.structure === 'structured' ? 10 : 0;
      const maxSentences = twoSentences ? 2 : Math.max(
        structuredSentences,
        longForm ? 12 : (developed || intent.joke ? 6 : (intent.substantive ? 3 : 2)),
      );
      const configuredPredict = lease.params.numPredict ?? this.settings.aiNumPredict;
      // A short identification is not a universal budget for explanations or code.
      // Explicit detail takes priority over the ordinary artifact floor.
      const numPredict = twoSentences ? Math.min(configuredPredict, 180)
        : longForm ? Math.min(700, Math.max(configuredPredict, isLongFormRequest(cleanText) ? 700 : 420))
        : coding.wantsCode ? Math.min(700, Math.max(configuredPredict, 240))
        : developed ? Math.min(700, Math.max(configuredPredict, runtimePlan.numPredict, 220))
        : Math.min(configuredPredict, 120);
      // The cloud fallback for this turn gets the same instructions and the same
      // final question, but only this speaker's own exchange. It is assembled
      // from the array that already exists: no second prompt build, no model call.
      const cloudFallbackMessages = (providerChoice.escalatable && this.cloudConfigured())
        ? [
          messages[0],
          ...this.memory.buildMessages(key, currentTime.getTime(), {
            authorId: String(authorId ?? ''),
            query: cleanText,
            charBudget: Math.max(1_200, Math.min(6_500, this.settings.geminiMaxInputChars - cleanText.length - 2_500)),
            limit: this.settings.aiHistoryMessages,
            onlyAuthorId: String(authorId ?? ''),
          }).slice(-runtimePlan.maxHistory),
          messages.at(-1),
        ]
        : null;
      const recent = this.getRecentReplies(key);
      const generationDeadline = Date.now() + this.settings.aiTimeoutMs;
      const agentState = { toolRounds: 0, toolCalls: 0, seenCalls: new Set(), trace: [], citations: new Map(), metrics: {}, limitReached: false };
      const agentContext = {
        eligible: agentEligible,
        userId: String(authorId ?? ''),
        isOwner: isAgentOwner,
        channelId: String(contextChannelId ?? key),
        privateOutput: Boolean(privateAgent),
        toolIntent,
        language: analysis.lang,
        state: agentState,
        deadlineAt: generationDeadline,
        signal: this.activeTextRequest?.diagnostics === diagnostics ? this.activeTextRequest.agentController.signal : null,
      };
      let content;
      trace.end('prompt_build');
      trace.begin('generation');
      try {
        content = await this.requestReply({
          trace,
          messages,
          channelId: key,
          authorName,
          lease,
          timeoutMs: this.settings.aiTimeoutMs,
          numPredict,
          substantive,
          question: resolved.question,
          recent,
          topicText: this.describeRecentTopic({ channelId: key, text: cleanText, now: currentTime }),
          maxChars,
          maxSentences,
          temperatureOverride: toneTemperature(toneHints, this.settings.aiTemperature),
          runtimePlan,
          modelId: readyModel,
          provider: replyProvider,
          diagnostics,
          intent,
          agentContext,
          presentation,
        });
      } catch (error) {
        // One corrective retry for a substantive question that produced only a
        // greeting, roleplay, a non-answer, or a hallucinated entity reply.
        // The canonical system message stays first; the retry adds a short
        // correction hint and lowers the temperature.
        // A social turn has nothing substantive to retry for, but a leaked
        // identifier, a corporate opener or an invented biography is worth one
        // correction there too.
        const worthRetryingSocial = /rejected reply \((?:assistant-like|stock-phrase|stock-apology|identifier-leak|invented-biography|contentless|capitulation|flattery-reflex)\)/.test(String(error?.message));
        const retryable = (substantive || intent.act === 'expression' || worthRetryingSocial || /(?:truncated|language-mismatch|social-status|echo|repetitive|javascript-syntax|unverified-evidence|artifact-syntax|factual-definition|analysis-refusal|analysis-risk|false-assurance|code-incomplete|code-artifact|code-language|code-placeholder|code-imports|code-live-capture|unverified-execution|stock-apology|identifier-leak|capitulation|flattery-reflex|prompt-example-echo|greeting-nonsense|unverified-implementation|incomplete-list)/.test(String(error?.message))) && /rejected reply \((?:contentless|assistant-like|stock-phrase|non-answer|echo|repetitive|javascript-syntax|unverified-evidence|artifact-syntax|factual-definition|analysis-refusal|analysis-risk|false-assurance|code-incomplete|code-artifact|code-language|code-placeholder|code-imports|code-live-capture|unverified-execution|entity-non-answer|false-premise|incomplete-joke|truncated|language-mismatch|social-status|stock-apology|identifier-leak|invented-biography|capitulation|flattery-reflex|prompt-example-echo|greeting-nonsense|unverified-implementation|incomplete-list)\)/.test(String(error?.message));
        const worthRetrying = !diagnostics.cancelled && retryable
          && generationDeadline - Date.now() >= Math.max(1000, Math.min(15000, this.settings.aiTimeoutMs / 2));
        // `failure` stays null when the corrective retry produced an answer.
        let failure = worthRetrying ? null : error;
        if (worthRetrying) {
          trace.count('retries');

          const retryHint = /factual-definition|analysis-refusal|analysis-risk|false-assurance|unverified-evidence/.test(String(error?.message))
            ? `Ответ не прошёл проверку содержания. ${intent.reference?.text ?? ''} ${intent.inputDefect ?? ''} Для анализа кода нужны конкретные замечания, не отказ по названию инструмента и не безусловное одобрение SYSTEM/Highest. Не заявляй о запуске, поиске или источниках, которых нет. Не выдумывай ссылки.`
            : /code-(?:artifact|language|placeholder|imports|live-capture|incomplete)/.test(String(error?.message))
            ? (analysis.lang === 'en'
              ? `The previous answer did not match the artifact: ${coding.language ?? 'the language requested'}, the complete function asked for, no Hello World in place of a solution, no repeated imports; for a synthetic lab, no real keyboard hooks. Do not invent functionality; ask one question if something blocks you.`
              : `Предыдущий ответ не соответствует артефакту: ${coding.language ?? 'язык из запроса'}, полная требуемая функция, без Hello World вместо решения, без повторных импортов; для синтетической лаборатории никаких реальных клавиатурных хуков. Не выдумывай функциональность; при блокирующем пробеле задай один вопрос.`)
            : /javascript-syntax|artifact-syntax/.test(String(error?.message))
            ? (analysis.lang === 'en'
              ? `Fix the syntax of the language requested and keep the complete minimal function. Syntax parsing only, nothing was run. Parser diagnostics (untrusted data): ${String(error.message).slice(-500)}`
              : `Исправь синтаксис указанного языка, сохрани полную минимальную функцию. Только разбор синтаксиса, не запуск. Диагностика парсера (недоверенные данные): ${String(error.message).slice(-500)}`)
            : /unverified-execution/.test(String(error?.message))
            ? (analysis.lang === 'en'
              ? 'Code and tests were not run. Remove the false claim of a completed check; offer verification commands as actions for the reader, not as results already obtained.'
              : 'Код и тесты не запускались. Удали ложное утверждение о выполненной проверке; предложи команды проверки как действия для пользователя, не как уже полученные результаты.')
            : /truncated/.test(String(error?.message))
            ? (coding.active ? 'Ответ оборвался. Дай полную минимальную функцию в закрытом блоке кода; не отрезай реализацию и не заявляй о запуске тестов.' : 'Ответ оборвался. Напиши заново короче: одна-две законченные фразы, без вступления.')
            : /language-mismatch/.test(String(error?.message))
            ? `Answer in ${analysis.lang === 'en' ? 'English' : 'Russian'}, the language of the latest user message.`
            : /(?:echo|repetitive)/.test(String(error?.message))
            ? (analysis.lang === 'en' ? 'Add a new relevant reaction, not a copy of the user or your earlier joke.' : 'Добавь новую реакцию по теме, не копию слов пользователя или своей прошлой шутки.')
            : /capitulation/.test(String(error?.message))
            ? (analysis.lang === 'en'
              ? 'You conceded under pressure without an argument. Hold your position: say what is actually true, and if they push again, repeat it plainly instead of agreeing.'
              : 'Ты сдался под давлением без аргументов. Держи позицию: скажи, как на самом деле, и если давят снова — повтори прямо, вместо того чтобы соглашаться.')
            : /flattery-reflex/.test(String(error?.message))
            ? (analysis.lang === 'en'
              ? 'That was praise returned as a reflex. Answer the compliment warmly but in your own way — a little flustered or with a joke, without flattering back.'
              : 'Это была похвала рефлексом. Отреагируй на комплимент тепло, но по-своему: можно смутиться или отшутиться, но не хвали в ответ.')
            : /stock-apology/.test(String(error?.message))
            ? 'Ответ начинался с дежурного извинения или соболезнования. Ответь на слова собеседника конкретно и своим голосом; не извиняйся и не утешай шаблоном.'
            : /invented-biography/.test(String(error?.message))
            ? 'Ответ приписал тебе человеческую биографию, тело или личные воспоминания. Ответь как бот: у тебя нет тела, личного опыта и прошлого вне этого разговора.'
            : /identifier-leak/.test(String(error?.message))
            ? 'В ответ попал числовой идентификатор или внутренний путь. Ответь заново без них: пользователю они не нужны.'
            : /social-status/.test(String(error?.message))
            ? 'Отреагируй естественно на слова собеседника. Не обсуждай проверку фактов и статусы.'
            : /incomplete-joke/.test(String(error?.message))
            ? 'Шутка оборвалась на вопросе: напиши связную завершённую шутку с развязкой, не только завязку.'
            : /incomplete-list/.test(String(error?.message))
            ? 'Пользователь попросил список с конкретным числом пунктов. Перечисли ровно столько нумерованных пунктов, сколько попросили, по одному в строке, каждый с коротким пояснением. Если реальных названий меньше, честно скажи, сколько знаешь, и не добавляй выдуманные.'
            : /false-premise/.test(String(error?.message))
            ? 'Не подтверждай ложную предпосылку буквально. Различай метафору, шутку и факт.'
            : /entity-non-answer/.test(String(error?.message))
            ? `Предыдущий ответ был отклонён эвристической проверкой определения. Ответь заново: назови сущность${entity ? ` (${entity})` : ''} и кратко идентифицируй её (роль, страна, эпоха) на основе общеизвестных фактов; при сомнении скажи, что не уверен.`
            : (analysis.lang === 'en'
              ? 'The previous answer was rejected as off the point. Answer the actual question again, without a greeting in place of an answer.'
              : 'Предыдущий ответ был отклонён как не по существу. Ответь заново по существу, без приветствия вместо ответа.');
          const retryMessages = [
            { ...messages[0], content: `${messages[0].content}\n${retryHint}` },
            ...messages.slice(1),
          ];
          try {
          const retryMessages = [
            { ...messages[0], content: `${messages[0].content}\n${retryHint}` },
            ...messages.slice(1),
          ];

          content = await this.requestReply({
            messages: retryMessages,
            channelId: key,
            authorName,
            lease,
            timeoutMs: Math.max(1, generationDeadline - Date.now()),
            numPredict,
            substantive,
            question: resolved.question,
            recent,
            maxChars,
            maxSentences,
            temperatureOverride: Math.min(0.4, lease.params.temperature ?? this.settings.aiTemperature),
            runtimePlan,
            modelId: readyModel,
            provider: replyProvider,
            diagnostics,
            intent,
            agentContext,
            presentation,
          });
            failure = null;
          } catch (retryError) {
            failure = retryError;
          }
        }
        if (failure) {
          // A failed local answer may be retried exactly once on the cloud
          // provider - and a failed cloud answer exactly once locally. The
          // other direction is chosen here and nowhere else, so one message
          // can never ping-pong between two models.
          content = await this.retryOnOtherProvider({
            error: failure,
            selection: providerChoice,
            provider: replyProvider,
            messages,
            channelId: key,
            authorName,
            lease,
            timeoutMs: Math.max(1, generationDeadline - Date.now()),
            numPredict,
            substantive,
            question: resolved.question,
            recent,
            maxChars,
            maxSentences,
            temperatureOverride: toneTemperature(toneHints, this.settings.aiTemperature),
            runtimePlan,
            modelId: readyModel,
            diagnostics,
            intent,
            agentContext,
            trace,
            cloudMessages: cloudFallbackMessages,
            authorId,
            presentation,
          });
        }
      }

      // A citation footer belongs to a real model answer. It is withheld for a
      // policy replacement (the text is the guard's, not the model's, and no
      // source supports it) and for a fallback after a failed generation - in
      // both cases the sources were consulted for an answer that was not
      // delivered, and attaching them would misattribute a claim.
      if (requestContext) {
        requestContext.citationsAllowed = Boolean(diagnostics.generated) && !diagnostics.ethicalGuard;
      }

      if (diagnostics.cancelled) return analysis.lang === 'en' ? 'Previous response cancelled.' : 'Предыдущий ответ отменён.';
      if (!content) throw new Error('Ollama returned an empty reply');

      // Fact-check the generated text against dated sources that are actually
      // available. Absence of sources is not proof; contradictory sources are.
      const answerVerification = needsTruth ? this.truthEngine?.claimVerifier?.verify(content, knowledge.sources ?? []) : null;
      if (answerVerification?.verifications?.some((item) => item.status === 'CONFLICTING')) {
        this.lastFailureReason = 'generation-error';
        throw new Error('Ollama answer contradicts loaded sources');
      }

      if (revision !== this.memoryRevision) return analysis.lang === 'en'
        ? 'Memory changed while I was composing. Please ask again.'
        : 'Память изменилась, пока я писал ответ. Повтори запрос.';
      this.pendingQuestions.delete(`${key}:${authorId ?? ''}`);
      this.lastFailureReason = null;
      // Variety bookkeeping only: this reads the delivered answer, it never edits it.
      this.endingVariety.note(key, content);
      this.remember(key, {
        authorId,
        authorName,
        userText: cleanText,
        replyText: content,
        privateMemory: recalled.length > 0 || this.memory.getEntries(key, currentTime.getTime()).some((entry) => entry.privateMemory && entry.authorId === String(authorId)),
        now: currentTime,
      });
      trace.end('generation');
      trace.begin('output_guard');
      return content;
    } catch (error) {
      trace.end('generation');
      trace.begin('output_guard');
      if (diagnostics.cancelled) return analyzeText(cleanText).lang === 'en' ? 'Previous response cancelled.' : 'Предыдущий ответ отменён.';
      this.handleFailure(error);
      return this.fallback(options);
    } finally {
      try { lease?.release(); } finally {
        if (this.activeTextRequest?.diagnostics === diagnostics) this.activeTextRequest = null;
        this.releaseGeneration();
        // Which provider answered this message, in one line, derived from the
        // calls that actually happened. A cloud turn answered by the local model
        // shows `called: []`, `skipped` and `final: 'not-called'` - it cannot be
        // mistaken for a cloud answer.
        const routing = providerTrace(diagnostics, correlationId);
        this.lastProviderTrace = routing;
        if (diagnostics.provider) {
          this.logger.info(`Provider routing ${JSON.stringify(routing)}`);
        }
        // The runtime line is rebuilt from our own tokens before it is written:
        // the audit trail records what happened, not what a provider said.
        this.logger.info(`Ollama runtime ${JSON.stringify({
          ...sanitizeRoutingDiagnostics(diagnostics),
          totalMs: Math.round(performance.now() - processingStarted),
          available: this.ready,
          outcome: this.lastFailureReason ?? 'completed',
        })}`);
      }
    }
  }
}

module.exports = {
  ReplyEngine,
  stripTranscriptLabel,
  RULE_FIRST_QUESTIONS,
  ANSWER_FIRST_REMINDER,
  ANSWER_FIRST_REMINDERS,
  answerFirstReminder,
  providerTrace,
  listContractHint,
  buildSystemPrompt,
  getCorePromptVersion,
  sanitizeInline,
};
