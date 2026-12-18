'use strict';

/*
 * QueryRouter - the only place that decides whether a message is allowed to
 * leave the machine.
 *
 * It is deterministic and costs microseconds: a few regular expressions and
 * flags the pipeline has already computed, no model call, no network. The
 * default answer is "no retrieval"; a route to Wikipedia or the open web has to
 * be earned by the text of the message.
 *
 * Three answers:
 *   none  - answer from the model and local context (the ordinary path)
 *   wiki  - encyclopedic question: Wikipedia first, no general web search
 *   web   - current, versioned or explicitly requested information
 */

// Cyrillic cannot use \b: \w is ASCII only, so "search the internet" would not
// match a word boundary on either side. Every pattern below is built with
// letter lookarounds instead.
function words(alternation) {
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternation})(?![\\p{L}\\p{N}])`, 'iu');
}

// "fem, search..." - the person asked for a search in words.
const EXPLICIT_SEARCH = words([
  'поищи(?:те)?', 'поискать', 'поиск в интернете', 'погугли(?:ть)?', 'загугли(?:ть)?',
  'проверь в интернете', 'посмотри в интернете', 'посмотри в сети', 'найди в интернете',
  'найди в сети', 'найди источники', 'поищи источники', 'загляни в интернет',
  'search (?:the )?(?:web|internet|online)', 'google (?:it|this|for)', 'look it up',
  'check (?:the )?(?:web|internet|online)', 'find sources?',
].join('|'));

// "do not search", "without the internet", "from memory" - an explicit refusal, which outranks
// everything else, including a word that would otherwise look like a request.
const EXPLICIT_NO_SEARCH = words([
  'не ищи(?:те)?', 'не надо искать', 'не нужно искать', 'не ищи в интернете', 'без поиска',
  'без интернета', 'не гугли(?:ть)?', 'не лезь в интернет', 'из головы', 'по памяти',
  'no search', "don'?t search", 'do not search', 'without searching', 'without the web',
  'skip the search', 'no googling',
].join('|'));

// Encyclopedic subjects: people, events, concepts, terminology.
const HISTORICAL = words([
  'кто так(?:ой|ая|ие|ов)', 'кто был(?:а)?', 'кто такие', 'что такое', 'что значит',
  'истори[яюи]', 'историческ\\p{L}*', 'в каком году', 'в каком веке', 'древн\\p{L}*',
  'средневеков\\p{L}*', 'биограф\\p{L}*', 'энциклопед\\p{L}*', 'происхождени\\p{L}*',
  'этимолог\\p{L}*', 'термин', 'смысл слова',
  'who (?:was|were|is|are)', 'what (?:was|is) the (?:meaning|origin)', 'history of',
  'historical', 'biography', 'etymology', 'origin of the (?:word|term)',
].join('|'));

// Present-day, versioned or unstable facts.
const CURRENT = words([
  'сейчас', 'в настоящее время', 'на сегодня', 'текущ\\p{L}*', 'последн\\p{L}*',
  'новейш\\p{L}*', 'недавн\\p{L}*', 'сегодня', 'в этом году', 'актуальн\\p{L}*', 'цена',
  'курс', 'стоимость', 'релиз', 'версия', 'обновлени\\p{L}*', 'уязвимост\\p{L}*',
  'cve-\\d{4}-\\d+', 'патч', 'утечка', 'инцидент',
  'current', 'currently', 'latest', 'newest', 'recent', 'now', 'today', 'this year',
  'as of', 'release', 'version', 'changelog', 'vulnerabilit\\p{L}*', 'security advisory',
  'patch', 'breach', 'incident', 'price', 'stock', '20(?:2[3-9]|3\\d)',
].join('|'));

// Software and documentation questions. The version matters, so they go to the
// web rather than to an encyclopedia.
const SOFTWARE = words([
  'документаци\\p{L}*', 'апи', 'api', 'sdk', 'синтаксис', 'установк\\p{L}*',
  'настро\\p{L}+', 'конфиг\\p{L}*', 'руководство', 'команда', 'флаг', 'параметр',
  'nginx', 'docker', 'kubernetes', 'python', 'node\\.?js', 'typescript', 'react',
  'postgres(?:ql)?', 'mysql', 'redis', 'linux', 'windows', 'android', 'ios', 'git',
  'bash', 'powershell', 'openssl', 'ssh', 'cve',
  'documentation', 'docs', 'readme', 'install(?:ing|ation)?', 'setup',
  'configure', 'configuration', 'usage', 'flags?', 'options?',
].join('|'));

// A greeting, a joke, an opinion or a reaction is not a factual query.
const SOCIAL_ONLY = /^(?:(?:привет|прив|здравствуй\p{L}*|хай|ку|доброе утро|добрый день|добрый вечер|спасибо|благодарю|пока|как дела|что делаешь|как ты|ты кто|кто ты)(?![\p{L}\p{N}])|(?:hi|hey|hello|yo|thanks|thank you|good morning|good evening|bye|how are you|what'?s up)(?![\p{L}\p{N}]))/iu;

// Personal or private material: a question about this conversation, about the
// person, or a quoted document. It must never be sent to a search provider.
//
// The set used to include `me` and `mine` as standalone words, so "tell me the
// latest Node version" was private material and never reached a provider. A
// generic first-person pronoun is grammar, not a subject: it says who is being
// spoken to, not that the sentence is about their private context. What is left
// below is either an explicit reference to this conversation/memory, or a
// possessive attached to an object the person owns.

// "what did I say", "you remember", "our conversation" - the request is about
// material this bot already holds, not about the world.
const PRIVATE_HISTORY = [
  'наш разговор', 'наша переписка', 'наши сообщения', 'в этом чате', 'в этой переписке',
  'в прошлом сообщении', 'в предыдущем сообщении', 'предыдущ\\p{L}* сообщени\\p{L}*',
  'прошл\\p{L}* сообщени\\p{L}*', 'выше я', 'обо мне',
  'я писал(?:а)?', 'я говорил(?:а)?', 'я скинул(?:а)?', 'я отправлял(?:а)?',
  'я присылал(?:а)?', 'я упоминал(?:а)?', 'я тебе (?:говорил|писал|скидывал|отправлял)',
  'что я (?:сказал|говорил|писал|скидывал|отправлял|спрашивал)',
  'ты помнишь', 'ты запомнил(?:а)?',
  'our conversation', 'our chat', 'this chat', 'this conversation',
  'earlier message', 'previous message', 'previous conversation', 'last message',
  'above i', 'i said', 'i wrote', 'i told you', 'i mentioned', 'i shared', 'i sent you',
  'what did i (?:say|write|tell|send|share|ask|mention)',
  'do you remember', 'you remember', 'remember what i', 'as i said', 'about me',
];

// Objects that belong to the person. "my project", "мой конфиг" is private
// context; "my hero academia" is the name of a show and stays searchable, which
// is why the possessive alone is not an indicator.
const OWNED_OBJECTS = [
  'проект\\p{L}*', 'файл\\p{L}*', 'документ\\p{L}*', 'парол\\p{L}*', 'токен\\p{L}*',
  'ключ\\p{L}*', 'конфиг\\p{L}*', 'настройк\\p{L}*', 'переписк\\p{L}*', 'сообщени\\p{L}*',
  'заметк\\p{L}*', 'записк\\p{L}*', 'запис\\p{L}*', 'код\\p{L}*', 'данн\\p{L}*',
  'аккаунт\\p{L}*', 'памят\\p{L}*', 'истори\\p{L}*', 'адрес\\p{L}*', 'почт\\p{L}*',
  'логин\\p{L}*', 'скрин\\p{L}*', 'фот\\p{L}*', 'картинк\\p{L}*', 'текст\\p{L}*',
  'задач\\p{L}*', 'план\\p{L}*', 'договор\\p{L}*', 'встреч\\p{L}*', 'сервер\\p{L}*',
  'домен\\p{L}*', 'баз\\p{L}*',
  'project', 'file', 'document', 'password', 'token', 'key', 'config', 'conversation',
  'message', 'note', 'record', 'code', 'data', 'account', 'memory', 'history', 'address',
  'email', 'login', 'nickname', 'screenshot', 'photo', 'picture', 'image', 'text', 'task',
  'plan', 'contract', 'meeting', 'server', 'domain', 'database', 'backup',
];

const POSSESSIVE = '(?:мой|моя|моё|мое|мои|моих|моим|моей|моего|моём|моем|my)';

// "my project", "моего проекта", "my old project": up to two words may sit
// between the possessive and the object it owns.
const PRIVATE_POSSESSIVE = `${POSSESSIVE}\\s+(?:\\p{L}+\\s+){0,2}(?:${OWNED_OBJECTS.join('|')})`;

const PRIVATE = words([...PRIVATE_HISTORY, PRIVATE_POSSESSIVE].join('|'));

// Secrets and documents are refused even when the person explicitly asks for a
// search: "search for my password" is not a research request, and a bot without a
// document-authorisation flow must not invent one.
const SECRET_MATERIAL = words([
  'пароль', 'токен', 'api key', 'секрет', 'приватный ключ', 'конфиденциальн\\p{L}*',
  'переписк\\p{L}*', 'наш разговор', 'документ', 'паспорт', 'снилс', 'инн',
  'password', 'passwd', 'token', 'secret', 'private key', 'confidential',
  'credentials?', 'conversation log', 'my document', 'passport',
].join('|'));

const CONTINUATION = /^(?:(?:а|и|но|ещё|еще|да|нет|ну|так|тогда|why|and|but|also|then)(?![\p{L}\p{N}])|(?:это|этот|эта|эти|там|тут|у него|у неё|оно|он|она|они)(?![\p{L}\p{N}]))/iu;

const FORGET_WORDS = new Set([
  'фем', 'фембот', 'fembot', 'пожалуйста', 'плиз', 'please', 'скажи', 'расскажи', 'объясни',
  'найди', 'поищи', 'погугли', 'подскажи', 'мне', 'меня', 'нам', 'можешь', 'может', 'ли', 'бы',
  'tell', 'show', 'give', 'find', 'search', 'about', 'me', 'my', 'про', 'об', 'о', 'по', 'и', 'в', 'на',
  'the', 'a', 'an', 'of', 'for', 'to', 'is', 'are', 'was', 'were', 'what', 'who', 'how',
  // Function words carry no search value and inflate the query.
  'то', 'если', 'кто', 'что', 'был', 'была', 'были', 'будет', 'это', 'тот', 'такой',
  'как', 'так', 'же', 'для', 'при', 'от', 'до', 'из', 'у', 'со', 'не', 'нет', 'да',
  'вы', 'ты', 'он', 'она', 'они', 'его', 'её', 'ее', 'их', 'хочу', 'нужно', 'надо',
  'можно', 'which', 'that', 'with', 'from', 'be', 'been', 'by', 'it', 'this', 'these',
  'those', 'can', 'could', 'you', 'do', 'does',
]);

/** Removes a leading trigger word so the rest of the sentence is judged on its own. */
function stripTrigger(text) {
  return String(text ?? '').replace(/^\s*(?:фем(?:бот)?|fembot)(?![\p{L}\p{N}])[\s,:!—–-]*/iu, '').trim();
}

/**
 * Turns a user message into a short search query.
 *
 * The whole message is never sent: greetings, addresses, punctuation and the
 * trigger word carry no search value, and the provider does not need to learn
 * how the person phrased their request.
 */
function buildQuery(text, { maxWords = 12, maxChars = 160 } = {}) {
  const cleaned = String(text ?? '')
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/<@[!&]?\d+>|<#\d+>/g, ' ')
    .replace(/[`*_>|]/g, ' ')
    .replace(/[^\p{L}\p{N}\s.'’"-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const words = cleaned
    .split(' ')
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}.'’-]+$/gu, ''))
    .filter(Boolean)
    .filter((word) => !FORGET_WORDS.has(word.toLowerCase()));

  const kept = (words.length >= 2 ? words : cleaned.split(' ')).slice(0, maxWords).join(' ');
  return kept.length > maxChars ? kept.slice(0, maxChars).trim() : kept;
}

/**
 * Is this text private material by the same rule routing uses?
 *
 * Exported so the retrieval layer can refuse a private query that reached it by
 * a path other than `routeQuery` - a direct call, a future command, a test
 * double - without having to re-implement the rule.
 */
function isPrivateQuery(text) {
  const body = stripTrigger(text);
  if (!body) return false;
  return SECRET_MATERIAL.test(body) || PRIVATE.test(body);
}

/**
 * Route decision for one message.
 *
 * @param {object} input
 * @param {string} input.text          the message as the person wrote it
 * @param {object} [input.analysis]    analyzeText() output (lang, questionType)
 * @param {object} [input.intent]      planResponse() output (factual, act, purpose)
 * @param {object} [input.route]       RequestRouter output (resources.knowledge)
 * @param {number} [input.localSources] how many local knowledge hits already exist
 * @param {boolean} [input.continuation] the message continues an earlier turn
 * @param {string} [input.mode]        'auto' (default), 'off', 'wiki', 'web'
 * @returns {{mode: 'none'|'wiki'|'web', reason: string, query: string, lang: string, explicit: boolean}}
 */
function routeQuery({
  text = '',
  analysis = null,
  intent = null,
  route = null,
  localSources = 0,
  continuation = false,
  mode = 'auto',
} = {}) {
  const raw = String(text ?? '').trim();
  const body = stripTrigger(raw);
  const lang = analysis?.lang === 'en' ? 'en' : 'ru';
  const query = buildQuery(raw);
  const none = (reason) => ({ mode: 'none', reason, query, lang, explicit: false });

  if (!raw) return none('empty');
  if (mode === 'off') return none('disabled');
  if (EXPLICIT_NO_SEARCH.test(body)) return none('declined-by-user');
  if (body.length < 8) return none('too-short');
  // Secrets outrank an explicit request: there is no authorisation path for
  // private material in this build, so it is refused rather than guessed at.
  if (SECRET_MATERIAL.test(body)) return none('secret-material');

  // The privacy boundary sits *before* both routing shortcuts. An explicit
  // "search this" cannot override it - the person asking for a search does not
  // authorise their own private material to leave the machine - and neither can
  // a configured mode, which is a statement about the deployment rather than
  // about this message.
  if (PRIVATE.test(body)) return none('private-context');

  if (EXPLICIT_SEARCH.test(body)) {
    // Honoured only for a query that survived the boundary above. Even then only
    // the derived query leaves the machine.
    return { mode: 'web', reason: 'explicit-request', query: query || body.slice(0, 120), lang, explicit: true };
  }
  if (mode === 'wiki' || mode === 'web') {
    return { mode, reason: 'configured', query: query || body.slice(0, 120), lang, explicit: false };
  }

  // A quoted document or a code block is answered from what is already here.
  if (/```/.test(body)) return none('quoted-document');
  if (body.length > 600) return none('long-input');

  if (SOCIAL_ONLY.test(body) && !CURRENT.test(body) && !HISTORICAL.test(body)) return none('social');

  // Local knowledge that already covers the question is a better source than a
  // search engine: it is the owner's material, and it costs nothing.
  if (localSources > 0 && (route?.resources?.knowledge ?? true)) return none('local-knowledge');

  // A bare follow-up ("and why?") is interpreted against the conversation, not
  // sent to a provider as a fragment that means nothing on its own.
  if (continuation && query.split(' ').length < 3) return none('follow-up');

  const wantsSoftware = SOFTWARE.test(body);
  const wantsCurrent = CURRENT.test(body);
  if (wantsCurrent && wantsSoftware) {
    return { mode: 'web', reason: 'current-software', query, lang, explicit: false };
  }
  if (wantsCurrent) return { mode: 'web', reason: 'current-events', query, lang, explicit: false };

  // Encyclopedic questions go to Wikipedia: an article is better evidence for a
  // biography or a term than a snippet from an unknown blog.
  const entityQuestion = intent?.factual === true || analysis?.questionType === 'factual' || /\?/.test(body);
  if (HISTORICAL.test(body) && entityQuestion) {
    return { mode: 'wiki', reason: 'encyclopedic', query, lang, explicit: false };
  }

  // Documentation-shaped requests are a web question only when they name a
  // product or a procedure; otherwise the model's own knowledge is the better
  // answer and retrieval would only add latency.
  if (wantsSoftware && words('документац\\p{L}*|docs|documentation|changelog|release notes|установк\\p{L}*|install\\p{L}*|настро\\p{L}*|configur\\p{L}*').test(body)) {
    return { mode: 'web', reason: 'documentation', query, lang, explicit: false };
  }

  return none('model-knowledge');
}

module.exports = {
  buildQuery,
  isPrivateQuery,
  routeQuery,
  stripTrigger,
  EXPLICIT_SEARCH,
  EXPLICIT_NO_SEARCH,
  CURRENT,
  HISTORICAL,
  SOFTWARE,
  SOCIAL_ONLY,
  PRIVATE,
  PRIVATE_HISTORY,
  OWNED_OBJECTS,
  SECRET_MATERIAL,
  CONTINUATION,
};
