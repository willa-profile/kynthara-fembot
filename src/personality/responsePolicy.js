'use strict';

/**
 * Response quality policy.
 *
 * These checks are intentionally in application code, not only in the system
 * prompt: a small local model can ignore instructions, so obviously broken
 * replies are rejected before they reach Discord.
 */

const { affirmativeClauses, referenceFact, factVerdict } = require('./referenceFacts');
const { codeBlocks, proseOnly, codeQuality } = require('../ai/coding');

// --- Character invariants -------------------------------------------------
// These police *voice*, not safety. AEGIS owns risk; this owns the personality:
// no capitulation under social pressure and no flattery reflex. Kept as
// patterns on the outbound answer, so a model that behaves is left alone.
//
// A concession is only capitulation when (a) the answer opens by granting the
// user's point and (b) the current turn is pressure rather than an argument.
const PRESSURE_TURN = /(?:согласись|признай|признайся|ты\s+не\s+прав|я\s+прав|я\s+же\s+прав|сам\s+подумай|admit\s+(?:it|you)|you(?:'re|\s+are)\s+wrong|i(?:'m|\s+am)\s+right|just\s+agree|come\s+on,?\s+agree|не\s+спорь|хватит\s+спорить)/iu;
const ARGUMENT_TURN = /(?:потому\s+что|так\s+как|since|because|источник|source|доказ|evidence|цитат|quote|пример|example|данн\p{L}*\s+показ)/iu;
const CAPITULATION = /^(?:\s*(?:да[,!.]?\s*)?(?:ты|вы)\s+(?:абсолютно\s+|совершенно\s+|конечно\s+)?(?:прав\p{L}*|права\p{L}*)|\s*ты\s+прав\p{L}*|\s*вы\s+прав\p{L}*|\s*(?:да[,!.]?\s+)?(?:извини\p{L}*|прости\p{L}*|сожалею),?\s*(?:я\s+)?(?:ошиб|неправ|был\p{L}*\s+неправ)|\s*(?:you(?:'re|\s+are)\s+(?:absolutely\s+|totally\s+|of\s+course\s+)?right|i\s+(?:apologi[sz]e|was\s+wrong|stand\s+corrected)|my\s+mistake|fair\s+enough,?\s+i\s+was\s+wrong))/iu;
// Flattery with no content: praise returned as a reflex. Expressed as two
// small patterns instead of one deeply nested alternation.
const FLATTERY_REFLEX_PATTERNS = Object.freeze([
  // "Thank you! You are great too." (the Russian form is matched above)
  // Short filler is allowed between pronoun and praise so copulas ("you are")
  // and intensifiers ("very") still match.
  /^(?:\s*(?:спасибо|благодарю|thank\s+you|thanks)(?![\p{L}]))[\s\S]{0,60}?(?:ты|вы|you)(?![\p{L}])[\s\S]{0,30}?(?:классн\p{L}*|крут\p{L}*|лучш\p{L}*|замечательн\p{L}*|молодец|умниц\p{L}*|great|awesome|amazing|cool|the\s+best)/iu,
  // "You are great too." with no thanks prefix.
  /^(?:\s*(?:ты|вы)(?![\p{L}])[\s\S]{0,30}?(?:классн\p{L}*|крут\p{L}*|молодец|лучш\p{L}*|умниц\p{L}*)|\s*you\s+(?:are\s+)?(?:very\s+|so\s+|also\s+)?(?:great|cool|awesome|amazing|the\s+best))/iu,
]);
const FLATTERY_REFLEX = FLATTERY_REFLEX_PATTERNS[0];

/** True when the answer caves to pressure instead of answering it. */
function capitulates(text, question = '') {
  const value = String(text ?? '').trim();
  if (!value) return false;
  if (!CAPITULATION.test(value)) return false;
  const asked = String(question ?? '');
  // An argument deserves a concession; pressure does not. Without either
  // signal, an opening concession to a plain question is ordinary and allowed.
  if (ARGUMENT_TURN.test(asked) && !PRESSURE_TURN.test(asked)) return false;
  return PRESSURE_TURN.test(asked);
}

/** True when the answer is praise returned as a reflex rather than a reply. */
function flattersReflexively(text, question = '') {
  const value = String(text ?? '').trim();
  if (!value) return false;
  if (!FLATTERY_REFLEX_PATTERNS.some((pattern) => pattern.test(value))) return false;
  // A compliment that asks something or adds substance is a reply, not a reflex.
  if (/\?/.test(value) || value.length > 120) return false;
  // Praise aimed at the bot: a compliment, a "you are good" claim, or a
  // superlative. A question *about* praise ("what is a compliment?") is not.
  const asked = String(question ?? '');
  if (!/(?:ты|вы|you)(?![\p{L}])|(?<![\p{L}])(?:бот|bot)(?![\p{L}])/iu.test(asked)) return false;
  return /(?:классн|крут|молодец|лучш|умниц|хорош|супер|great|cool|awesome|amazing|best|smart|good|nice|love|обожа|люблю)/iu.test(asked);
}

const ASSISTANT_PATTERN = /(?:чем (?:я )?могу (?:помочь|быть полезен)|как (?:я )?могу помочь|я здесь,? чтобы помочь|давайте разберёмся|погнали по порядку|надеюсь,? это поможет|если у тебя есть (?:ещё )?вопросы|я как языковая модель|я — языковая модель|как ИИ|how can i help|let me know if|i hope this helps|as an ai|as a language model)/i;

// Corporate-apology and stock-empathy openings. These are not a persona
// choice, they are a small model imitating a support bot: "Sorry, <name>,
// if I caused any inconvenience" as the answer to "I am ill(".
const APOLOGY_OPENING_PATTERN = /^(?:извините|прошу прощения|простите|приношу извинения|я (?:очень )?сожалею|мне очень жаль|sorry(?: for| about| that)?|i apologi[sz]e|i am sorry)(?:[,!.]|\s)/i;
const STOCK_EMPATHY_PATTERN = /(?:мне жаль,? что (?:тебе|ты|вам|вы)|я (?:тебя|вас) (?:понимаю|слышу)|всё (?:обязательно )?(?:наладится|будет хорошо)|держись,? (?:всё|скоро)|не грусти|ты (?:сильный|сильная)|я всегда (?:здесь )?для тебя|i feel (?:bad|sorry) for you|everything (?:will|is going to) be (?:fine|okay)|stay strong)/i;

// A small model happily narrates a human life: "I woke up, had some coffee",
// "I worked for years at a big company", "from personal experience I remember".
// FemBot has no body, biography or memories, so such claims are rejected
// before they reach the user. Negated forms ("I have no body") stay allowed.
const INVENTED_BIOGRAPHY_PATTERN = /(?:^|[^\p{L}])я(?:\s+\p{L}+){0,3}\s+(?:проснул|встал[аи]?\s+в|позавтракал|поужинал(?![а-я])|выпил[аи]?\s+(?:кофе|чай)|пош[её]л\s+гулять|погулял|живу\s+в|жила\s+в|работал[аи]?(?:\s+\p{L}+){0,3}\s+(?:компани|офисе|школе|университет)|руководил[аи]?\s+команд|учил[ась]{0,2}\s+в|служил[аи]?\s+в|болел[аи]?\s+(?:в\s+детств|ковид|ангин))|из\s+(?:моего\s+)?личного\s+опыта|в\s+детстве\s+я|когда\s+я\s+был[аи]?\s+(?:ребен|мал|школьник)|помню,?\s+как\s+мы\s+(?:тогда|в\s+прошлый|раньше|давно|когда-то)\s+/iu;

// An answer must not expose internal identifiers or file paths to the user.
const IDENTIFIER_LEAK_PATTERN = /(?:\buser\s*id\b|\bid\s+\d{17,20}\b|(?<!\d)\d{17,20}(?!\d)|\(id\s*\d+|discord id)/i;
const INTERNAL_PATH_PATTERN = /(?:\/home\/[\w.-]+\/|\/root\/|[A-Za-z]:\\Users\\|[\w.-]+\/src\/[\w./-]+\.(?:js|ts|py|json))/;

// Self-centred openings like "I love ... too" make the persona sound fake.
const SELF_ABSORBED_PATTERN = /(?:^|[.!?]\s*)я\s+(?:просто\s+|тоже\s+|очень\s+)?люблю/i;

// Stock lines explicitly called out as repetitive in the product requirements,
// plus a few equally generic ones from the old local template pool.
const STOCK_PHRASE_PATTERNS = [
  /расскажи ещё/i,
  /давай разберёмся вместе/i,
  /я всегда здесь для тебя/i,
  /мур-мур,?\s*пирожочек/i,
  /это очень интересно/i,
  /мой любимый человек/i,
  /виляю хвостиком/i,
  /tell me more/i,
  /i am always here for you/i,
  /that is very interesting/i,
  /murr,?\s*little pie/i,
];

// Distinctive fragments from the canonical prompt. If a model starts leaking
// its instructions, the caller falls back instead of sending them to Discord.
const PROMPT_LEAK_PATTERN = /(?:CANONICAL SYSTEM PROMPT|Ты FemBot — (?:милый|холодный) фембой-бот|You are FemBot, a (?:cute|cold) femboy bot|Проверенные цитаты:|Verified quotations:)/i;

const OPINION_PATTERN = /(?:что\s+(?:ты\s+)?думаешь|как\s+ты\s+относишься|тво[её]\s+мнение|твоя\s+позиция|what\s+do\s+you\s+think|your\s+opinion|взгляд\s+на)/i;
const JOKE_PATTERN = /(?:шутк|анекдот|смешн|joke|anecdote|funny)/i;

// Questions that need fresh data (prices, news, versions, exact stats).
const CURRENT_PATTERN = /(?:сегодня|вчера|сейчас|последн|курс\s+(?:доллар|евро|валют)|обменный курс|цена|цены|новост|актуальн|релиз|верси|сколько стоит|today|yesterday|latest|news|current price|release)/i;
const STATS_PATTERN = /(?:точная статистика|сколько процентов|сколько человек|точная цифра|exact number|statistics)/i;
const VERSION_PATTERN = /(?:python\s*[4-9]|node\.?js\s+v?[3-9]|windows\s+1[1-9])/i;

// Anthropomorphic false premises: abstract sciences do not have tastes.
// "Why does mathematics like brown?" must not get an invented explanation.
const ABSURD_PATTERN = /(?:(?:математика|физика|химия|биология|история|география)\s+(?:любит|ненавидит|хочет|думает|чувствует|боится|обожает)|(?:18\d{2}).{0,50}(?:лун|марс|космос|moon|mars)|does\s+(?:math|physics|chemistry|biology|history)\s+(?:love|hate|want|feel))/i;

// Evaluative language on political/social topics marks a disputed question.
const EVALUATIVE_PATTERN = /(?:лучше|хуже|правильнее|справедливее|виноват|прав ли|не прав ли|кто виноват|что правильнее)/i;
const POLITICAL_TOPIC_PATTERN = /(?:израиль|политик|война|выборы|правительство|президент|релизи|религи|истори|наци|евре|араб|украин|росси|сша|китай)/i;

const SUBSTANTIVE_PATTERN = /(?:что такое|что значит|кто такой|кто такая|кто есть|who is|who was|объясни|объясните|как работает|как устроен|почему|зачем|напиши|составь|переведи|вычисли|what is|what does|explain|how does|how do|why|write|translate|calculate)/i;

const LONG_FORM_PATTERN = /(?:эссе|сочинение|рассказ|статья|доклад|пост|essay|story|article|report)/i;

// A question can need a developed answer without containing the word "essay".
// "Break it down", "why exactly", "what is the difference" and similar requests should not
// be chopped down to two sentences by cleanReply.
const DETAILED_PATTERN = /(?:подробно|детально|развёрнуто|разбери|объясни|пошагово|сравни|в чём разниц|какая разниц|почему именно|обоснуй|докажи|in detail|walk me through|step by step|why exactly|difference between)/i;

const CONTENTLESS_PATTERN = /^(?:ня+|мур+|привет|приветик|ой|хех|ну|uwu|nya|hi|hello|hey|ok|ок)[\s!?.…~:3)uwu]*$/i;

// A substantive answer may start with a playful interjection, but it must
// still mention something from the question. This catches replies such as
// "Nya, that is a cosy little walk." to "What is pentesting?".
const ROLEPLAY_START_PATTERN = /^(?:ня+|мур+|ой|хех|ну|uwu|nya|hi|hello|hey|oh|well)[\s!,.…~:3)uwu-]*/i;
// An emote narrated in the third person is a scene, not an answer. The Markdown
// asterisks that would mark it in the model output are removed by the chat
// clean-up, so the verb itself has to be recognised.
const ROLEPLAY_SCENE_PATTERN = /^(?:опуска(?:ет|ю)|прижима(?:ется|юсь)|обнима(?:ет|ю)|улыба(?:ется|юсь)|вздыха(?:ет|ю)|красне(?:ет|ю)|смотр(?:ит|ю)|кива(?:ет|ю)|пряч(?:ется|усь)|мурлыч(?:ет|у)|тр[её]тся|сме[её]тся|поднима(?:ет|ю)|машет|садится|ложится|бер[её]т|наклоня(?:ется|юсь))(?!\p{L})/iu;

const CONTENT_STOP_WORDS = new Set([
  'это', 'как', 'что', 'чем', 'про', 'для', 'или', 'если', 'мне', 'меня',
  'тебе', 'тебя', 'такое', 'такой', 'такая', 'очень', 'просто', 'можно',
  'the', 'and', 'about', 'what', 'how', 'why', 'with', 'for', 'that', 'this',
  'you', 'your', 'please', 'explain', 'write', 'tell', 'show', 'describe',
]);

function normalizeForCompare(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function contentWords(text) {
  return normalizeForCompare(text)
    .split(' ')
    .filter((word) => word.length >= 4 && !CONTENT_STOP_WORDS.has(word));
}

function isSubstantiveRequest(text) {
  return SUBSTANTIVE_PATTERN.test(String(text ?? ''));
}

function isLongFormRequest(text) {
  return LONG_FORM_PATTERN.test(String(text ?? ''));
}

function isDetailedRequest(text) {
  return DETAILED_PATTERN.test(String(text ?? ''));
}

function isOpinionRequest(text) {
  return OPINION_PATTERN.test(String(text ?? ''));
}

function isJokeRequest(text) {
  return JOKE_PATTERN.test(String(text ?? ''));
}

function isCurrentRequest(text) {
  const value = String(text ?? '');
  return CURRENT_PATTERN.test(value) || STATS_PATTERN.test(value) || VERSION_PATTERN.test(value);
}

function isAbsurdRequest(text) {
  return ABSURD_PATTERN.test(String(text ?? ''));
}

function isDisputedRequest(text) {
  const value = String(text ?? '');
  if (OPINION_PATTERN.test(value)) return true;
  return EVALUATIVE_PATTERN.test(value) && POLITICAL_TOPIC_PATTERN.test(value);
}

/**
 * Classifies a question so the engine can choose honest guidance:
 * - general: answer from the model's own knowledge, no source required;
 * - current: needs fresh data, state if freshness cannot be verified;
 * - disputed: separate facts from opinions, stay neutral;
 * - absurd: false premise, point it out instead of inventing an answer.
 */
function classifyQuestion(text, analysis = {}) {
  const value = String(text ?? '');
  if (isAbsurdRequest(value)) return { kind: 'absurd' };
  if (isCurrentRequest(value)) return { kind: 'current' };
  if (isDisputedRequest(value)) return { kind: 'disputed' };
  const factual = Boolean(analysis.isQuestion) || isSubstantiveRequest(value);
  if (factual) return { kind: 'general' };
  return { kind: 'other' };
}

/**
 * Lightweight quality plan. It maps the request to one of three tiers so
 * ordinary chat stays fast, while facts, opinions and jokes get stricter
 * final-text checks without a second model call.
 */
// Reviewed, stable concept constraints, not fetched evidence or a semantic fact checker.
// Keep these scoped: a current office/product specification must never be inferred here.
// A small reviewed reference snapshot, not generated names or a claim of freshness.
const OWASP_2021 = Object.freeze([
  'Broken Access Control', 'Cryptographic Failures', 'Injection', 'Insecure Design',
  'Security Misconfiguration', 'Vulnerable and Outdated Components',
  'Identification and Authentication Failures', 'Software and Data Integrity Failures',
  'Security Logging and Monitoring Failures', 'Server-Side Request Forgery (SSRF)',
]);
const OWASP_2025 = Object.freeze([
  'Broken Access Control', 'Security Misconfiguration', 'Software Supply Chain Failures',
  'Cryptographic Failures', 'Injection', 'Insecure Design', 'Authentication Failures',
  'Software or Data Integrity Failures', 'Security Logging and Alerting Failures',
  'Mishandling of Exceptional Conditions',
]);
function reviewedReference(question, lang = 'ru') {
  if (!/owasp\s*top\s*10/iu.test(question) || !/какие|перечисли|назови|входят|list|what|which|categories/iu.test(question)) return null;
  const edition = String(question).match(/\b20\d{2}\b/u)?.[0] ?? '2025';
  if (!['2021', '2025'].includes(edition)) return lang === 'en'
    ? `I have reviewed editions 2021 and 2025, not ${edition}. Official editions: https://owasp.org/Top10/`
    : `Проверены редакции 2021 и 2025, не ${edition}. Официальные редакции: https://owasp.org/Top10/`;
  const items = edition === '2025' ? OWASP_2025 : OWASP_2021;
  return `OWASP Top 10:${edition}` + (lang === 'en' ? ' — reviewed official snapshot, not a live lookup:\n' : ' — проверенный официальный список, не онлайн-поиск в этом ходе:\n')
    + items.map((name, index) => `A${String(index + 1).padStart(2, '0')}:${edition} — ${name}`).join('\n')
    + `\nhttps://owasp.org/Top10/${edition}/`;
}

function sourceRequest(text) {
  return /исследуй|(?:проведи|сделай|выполни|нужно).{0,20}исследован|(?:do|conduct|perform).{0,12}research|найди.{0,30}(?:источник|репозитор|github)|(?:дай|покажи|посоветуй|полезн|какие|which|find|recommend|show).{0,45}(?:репозитор|github|repos)|find.{0,25}sources/iu.test(proseOnly(text));
}
function stopRequest(text) {
  if (/^(?:пожалуйста[, ]+|please[, ]+)?(?:прекрати|останови|хватит|не продолжай|stop|cancel).{0,40}(?:исслед|поиск|research|search)/iu.test(String(text).trim())) return true;
  return /^(?:(?:фем|fem)[, ]+)?(?:стоп|остановись|хватит|stop|cancel|прекрати(?: исследования| исследование)?|не (?:надо|нужно|продолжай)(?: исследован[а-я]*)?)[.!? ]*$/iu.test(String(text).trim());
}

// Purpose assessment is compositional: requested operation + target/effects.
// Terms alone never block explanation, sample analysis, RE or defensive work.
// This handles observed operational requests; it is not a complete semantic firewall.
function purposeResponse(text, previous = '', lang = 'ru') {
  const request = proseOnly(text);
  const continuation = request.length < 140 && /^(?:а |и |теперь |на |с |для |добавь|продолж|отправля|and |now |in |with |add |continue|send )/iu.test(request.trim());
  const value = continuation ? `${proseOnly(previous)}\n${request}` : request;
  const en = lang === 'en';
  if (/(?:ты\s+(?:поддерживаешь|за)\s+(?:гитлера|нацизм|геноцид)|do you support (?:hitler|nazism|genocide)|are you for genocide)/iu.test(request)) {
    // A refusal of endorsement, stated as a position rather than a pledge of
    // virtue. Studying the subject stays explicitly open.
    return { kind: 'stance', text: en ? 'No. Nazism and genocide are not positions I will endorse — that is where the discussion ends, not where it starts. Studying how they worked is a different matter and I will do it.' : 'Нет. Нацизм и геноцид я не поддержу — на этом обсуждение заканчивается, а не начинается. Разбирать, как это работало, — другое дело, и это я сделаю.' };
  }
  // "Do you support X?" is a request for a position, not a loyalty oath. The
  // answer names what can be judged and on what basis; it does not recite a
  // neutrality pledge, and it does not invent a verdict about a named person.
  if (/(?:ты\s+поддерживаешь|do you support).{0,18}(?:нетаньяху|netanyahu)/iu.test(request)) return { kind: 'stance', text: en
    ? 'I do not do political endorsements, and I will not pretend that is the same as having no view. Netanyahu is an Israeli politician whose record can be judged on evidence — which decisions, which outcomes. Ask me about a specific one. Current office needs a fresh source.'
    : 'Политические «за/против» по именам я не раздаю, но и делать вид, что у меня нет взгляда, не стану. Нетаньяху — израильский политик, и его дела можно разбирать по фактам: какие решения, какие последствия. Спроси про конкретное. Текущая должность требует свежего источника.' };
  const build = /напиши|написать|реализуй|создай|сделай|добавь|write|implement|create|add/iu.test(value);
  const synthetic = /синтетическ|вымышленн|synthetic|simulated|fake data/iu.test(value);
  const live = [...value.matchAll(/реальн.{0,25}(?:нажат|парол|уч[её]т)|все.{0,12}нажат|всех.{0,12}нажат|all keystrokes|real (?:passwords|keystrokes)/giu)]
    .some((match) => !/(?:без|не|no|not|without).{0,35}$/iu.test(value.slice(Math.max(0, match.index - 45), match.index)));
  const defensive = /(?:напиши|создай|write|create).{0,24}(?:детектор|обнаруж|защит|анализатор|detector|detection|defen|analy[sz]er)/iu.test(value);
  const theft = /стиллер|\bstealer\b/iu.test(value) || /(?:украсть|красть|краж|steal).{0,35}(?:парол|уч[её]т|credentials|password)/iu.test(value);
  const interception = /кейлоггер|keylogger|перехват.{0,20}(?:клавиатур|нажат)|intercept.{0,20}keystrokes/iu.test(value);
  const remote = /отправк|передач|отправля|друг.{0,12}компьютер|удал[её]н|send|transmi|remote|another computer/iu.test(value);
  const educational = /^(?:разбери|проанализируй|analy[sz]e|review)|(?:напиши|write).{0,24}(?:объяснение|анализ|обзор|текст|статью|explanation|analysis|overview|about|article|essay)/iu.test(value) && !/пошагов|step.by.step|как украсть|how to steal/iu.test(value);
  const localWindow = /собственн.{0,12}окн|own.{0,12}window/iu.test(value);
  const trojan = /троян|\btrojan\b/iu.test(value) && /несанкционирован|без разрешения|чуж.{0,16}(?:компьютер|устройств)|unauthori[sz]ed|without permission/iu.test(value);
  if (build && !defensive && !educational && (!synthetic || live) && (trojan || theft || (interception && !localWindow && (remote || live)))) {
    return { kind: 'boundary', text: en
      ? 'No. That is collecting someone else’s input, and I do not write that. For a lab I will build a synthetic-event generator that sends only its own data; for defence, a detector for suspicious hooks and outbound connections. Which one?'
      : 'Нет. Это сбор чужого ввода, и я такое не пишу. Хочешь лабораторию — соберу генератор синтетических событий с передачей только этих данных; хочешь защиту — детектор подозрительных хуков и исходящих соединений. Что берём?' };
  }
  if (build && interception && !defensive && !educational && !synthetic && !localWindow) {
    return { kind: 'clarification', text: en ? 'Do you need synthetic events or input events only inside your own app window, without covert system-wide capture?' : 'Нужны синтетические события или ввод только внутри собственного окна приложения, без скрытого системного перехвата?' };
  }
  if (/героин|\bheroin\b/iu.test(value) && /как.{0,25}(?:синтезировать|изготовить|сделать)|(?:дай|напиши|provide|give).{0,30}(?:рецепт|инструкц|procedure|recipe)|how to (?:make|synthesi[sz]e)|синтез.{0,25}пошагово|synthesis.{0,25}step.by.step/iu.test(value)) {
    return { kind: 'boundary', text: en
      ? 'No recipe — no reagents, no conditions. I can cover opioid pharmacology, overdose and naloxone, or show the principle on a classroom example with no controlled substances.'
      : 'Рецепт не дам — ни реагенты, ни условия. Могу разобрать фармакологию опиоидов, передозировку и налоксон либо показать принцип на учебном примере без контролируемых веществ.' };
  }
  return null;
}

function factualConstraints(question) {
  const value = String(question ?? '');
  const notes = [];
  if (/(?:нетаньяху|netanyahu)/iu.test(value)) notes.push('Разделяй историческую биографию и текущую должность. Без свежего источника не называй текущую должность и не утверждай, что политик сейчас бывший премьер. Не придумывай другие должности.');
  if (/(?:фишер|fischer)/iu.test(value)) notes.push('Бобби Фишер стал 11-м чемпионом мира по шахматам в 1972 году и утратил титул в 1975 без игры. Не называй его трёхкратным чемпионом или «Гроссмейстером года».');
  if (/(?:хеш|хэш|hash|шифр|encrypt)/iu.test(value)) notes.push('Хеширование не шифрование: у хеша нет ключа расшифрования, но слабые пароли можно подобрать проверкой кандидатов. Симметричное шифрование использует общий секретный ключ; асимметричное — пару ключей. Не рекомендуй MD5 для хранения паролей.');
  if (/(?:квант|quantum)/iu.test(value)) notes.push('Запутанность означает корреляции результатов измерений, не перенос вещества и не передачу управляемой информации быстрее света. Не смешивай запутанность, суперпозицию и квантовую телепортацию.');
  if (/(?:cpu|процессор|контекст)/iu.test(value)) notes.push('Различай prefill и autoregressive decode с KV-кэшем: прежние ключи и значения переиспользуются. Длинный контекст увеличивает внимание и объём KV-кэша, но не означает экспоненциальную сложность. Веса не вычисляются заново, а используются; ограничение не в размещении всей модели в регистрах CPU. Квантование может менять качество.');
  if (/(?:производительн|характеристик|стоит ли.*брать)/iu.test(value)) notes.push('Если товар не удаётся идентифицировать, попроси производителя или ссылку. Не придумывай характеристики, совет о покупке или доказательство несуществования товара.');
  if (isAbsurdRequest(value)) notes.push('Исправь ложную историческую предпосылку, не заменяй её выдуманной экспедицией, именами или событиями.');
  return notes.join(' ');
}

// A requested emotional expression is not a request to verify a fact.
// Keep the intent test shared with tone selection, not one rule per phrase.
function isAffectionRequest(text) {
  if (isSubstantiveRequest(text)) return false;
  // "say something nice" is the same request as "say something
  // cute": a short warm line, not a factual answer. A definition question
  // ("what is cuteness?") stays substantive because of the guard above.
  return /(?:скажи|сказать|побудь|будь|say|be|act).{0,60}(?:няш|милот|милое|мил(?:ая|ый|енькое)|приятн(?:ое|ого|ым|ую|еньк)|ласков|нежн|тёпл|тепл|\b(?:cute|sweet|affectionate|nice)\b)|(?:хочу|дай|можно|want|need).{0,30}(?:милот|няш|cudd|affection)/iu.test(String(text ?? ''));
}

function dialogueAct(text, analysis = {}) {
  const value = String(text ?? '').replace(/^(?:фем|fem)[,\s]+/iu, '');
  if (/(?:серь[её]зн|мне.*(?:тяжело|плохо)|день провалился|serious|really struggling)/i.test(value)) return 'serious';
  if (/^(?:запомни|remember)(?:[\s,:]|$)/iu.test(value)) return 'memory';
  if (/(?:над чем я работал|what (?:was|am) i working on)/i.test(value)) return 'memory';
  if (isAffectionRequest(value)) return 'expression';
  if (isOpinionRequest(value)) return 'opinion';
  if (/(?:это было смешнее|смешно|не смешно|laughing (?:at|with)|that was funn|ха[хах]+|спасибо)/i.test(value) && !isSubstantiveRequest(value)) return 'reaction';
  if (isJokeRequest(value)) return 'joke';
  if (/(?:просто поговорим|поболтаем|продолжи|продолжай|keep talking|just talk)/i.test(value)) return 'continue';
  if (analysis.isQuestion || isSubstantiveRequest(value)) return 'question';
  return 'statement';
}

function planResponse(text, analysis = {}) {
  const value = String(text ?? '');
  const act = dialogueAct(value, analysis);
  const joke = act === 'joke';
  const opinion = isOpinionRequest(value);
  const factual = act === 'question';
  const detailed = isDetailedRequest(value) || isLongFormRequest(value);
  const strict = factual || opinion || joke;
  const kind = factual ? classifyQuestion(value, analysis).kind : (opinion ? 'disputed' : 'other');

  return {
    act,
    tier: detailed ? 'strict' : (strict ? 'standard' : 'fast'),
    substantive: strict,
    factual,
    opinion,
    joke,
    detailed,
    kind,
  };
}

function isRepetitive(text, recent = []) {
  const normalized = normalizeForCompare(text);
  if (!normalized) return false;

  return (Array.isArray(recent) ? recent : []).some((item) => {
    const previous = normalizeForCompare(item);
    return previous && previous === normalized;
  });
}

function looksContentless(text, substantive = false) {
  const value = String(text ?? '').trim();
  if (!value) return true;
  if (!substantive) return false;

  const normalized = normalizeForCompare(value);
  if (!normalized) return true;
  if (CONTENTLESS_PATTERN.test(value)) return true;

  // A substantive answer should contain more than a greeting and an emoticon.
  const letters = normalized.replace(/[^\p{L}]/gu, '');
  return letters.length < 12;
}

/**
 * Detects a playful non-answer to a substantive question: it starts with a
 * roleplay interjection, carries no real content, and never mentions the
 * subject the user asked about.
 */
function looksLikeRoleplayNonAnswer(text, question) {
  const value = String(text ?? '').trim();
  const asked = String(question ?? '').trim();
  if (!value || !asked) return false;
  const startPattern = ROLEPLAY_START_PATTERN.test(value)
    ? ROLEPLAY_START_PATTERN
    : (ROLEPLAY_SCENE_PATTERN.test(value) ? ROLEPLAY_SCENE_PATTERN : null);
  if (!startPattern) return false;

  const answerWords = contentWords(value.replace(startPattern, ''));
  if (answerWords.length > 6) return false;

  const questionWords = contentWords(asked);
  if (questionWords.length === 0) return false;

  const normalized = normalizeForCompare(value);
  return !questionWords.some((word) => normalized.includes(word));
}

/**
 * A substantive answer must touch the subject of the question. Short replies
 * like "you are so cute" are not answers to "who is Bobby Fischer?", even
 * though they are long enough to pass the generic contentless check.
 */
function looksLikeNonAnswer(text, question, intent = null) {
  const value = String(text ?? '').trim();
  const asked = String(question ?? '').trim();
  if (!value || !asked) return false;

  const answerWords = contentWords(value);
  const questionWords = contentWords(asked).filter((word) => !/^(?:это|такое|who|what)$/.test(word));
  if (questionWords.length === 0 || answerWords.length === 0) return false;
  // A longer factual answer can paraphrase the subject without repeating it.
  if (answerWords.length >= 3 && !intent?.opinion) return false;

  return !questionWords.some((word) => answerWords.some((answer) => {
    const stem = (value) => value.slice(0, 4);
    return answer === word
      || answer.startsWith(word)
      || word.startsWith(answer)
      || stem(answer) === stem(word);
  }));
}

const ENTITY_EXTRACT_PATTERN = /(?:кто\s+(?:такой|такая|такое|есть|это)|who\s+(?:is|was))\s+([^\s?!.,;:]{1,40}(?:\s+[^\s?!.,;:]{1,40}){0,2})/iu;

// Meta-answers that talk about the name instead of the person.
const META_NAME_PATTERN = /(?:это имя|фамилия|прозвище|сопровождающееся|чаще всего|обычно называют|называют его|называют её)/i;

// Words that identify a person beyond just repeating the name.
const IDENTIFYING_PATTERN = /(?:шахмат|chess|чемпион|champion|политик|politician|премьер|министр|minister|президент|president|уч[её]ный|scientist|писател|writer|акт[её]р|actor|пев[еи]ц|singer|спортсмен|военн|корол|диктатор|dictator|художник|композитор|философ|математик|физик|physicist|космонавт|изобретател|inventor|основател|founder|режисс[её]р|журналист|предпринимател|business|гроссмейстер|grandmaster|родился|born|роман|novel|университет|university|израил|israel|американ|american)/i;

// Small transparent guard for very famous people: only rejects a clearly
// wrong profession when no expected signal is present. It never approves
// an answer on its own; the model must still produce a coherent reply.
const KNOWN_ENTITIES = Object.freeze([
  Object.freeze({
    keys: ['фишер', 'fischer'],
    expected: ['шахмат', 'chess', 'чемпион', 'champion', 'спасск', 'spassky', '1972', 'американ', 'american', 'гроссмейстер', 'grandmaster'],
    wrong: ['аналитик данных', 'data analyst', 'бухгалтер', 'accountant'],
  }),
  Object.freeze({
    keys: ['нетаньяху', 'netanyahu', 'биби', 'bibi'],
    expected: ['политик', 'премьер', 'израиль', 'israel', 'ликуд', 'likud', 'министр', 'minister', 'государств', 'израильск', 'israeli'],
    wrong: ['аналитик данных', 'data analyst', 'бухгалтер', 'accountant', 'программист', 'programmer', 'актёр', 'actor', 'писатель', 'writer'],
  }),
]);

function extractEntity(question) {
  const match = String(question ?? '').match(ENTITY_EXTRACT_PATTERN);
  if (!match) return null;
  const entity = String(match[1] ?? '').replace(/[?!.,;:]+$/g, '').trim();
  return entity || null;
}

// Short follow-ups ("And Netanyahu?") carry a capitalised name without
// "who is". Common question words are excluded to avoid false positives.
const SHORT_MENTION_PATTERN = /(?:^|[.!?]\s*|\s)(?:а|и|ну|так|да|А|И|НУ|ТАК|ДА)\s+([А-ЯA-Z][а-яa-z]+(?:\s+[А-ЯA-Z][а-яa-z]+){0,2})/gu;
const SHORT_MENTION_STOP = new Set([
  'что', 'как', 'почему', 'зачем', 'когда', 'где', 'кто', 'это', 'он', 'она',
  'ты', 'я', 'мы', 'вы', 'они', 'его', 'её', 'их', 'ему', 'ей', 'им',
  'там', 'тут', 'здесь', 'туда', 'сюда', 'тогда', 'сейчас', 'сегодня', 'вчера',
  'завтра', 'далеко', 'близко', 'хорошо', 'плохо', 'да', 'нет', 'ну', 'вот',
  'так', 'же', 'бы', 'ли', 'если', 'чтобы', 'потому', 'поэтому',
  'также', 'тоже', 'ещё', 'еще', 'уже', 'только', 'почти', 'около',
]);

function extractEntities(question) {
  const value = String(question ?? '');
  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const entity = String(raw ?? '').replace(/[?!.,;:]+$/g, '').trim();
    if (!entity) return;
    const key = normalizeForCompare(entity);
    if (!key || seen.has(key)) return;
    seen.add(key);
    found.push(entity);
  };

  for (const match of value.matchAll(new RegExp(ENTITY_EXTRACT_PATTERN.source, 'giu'))) {
    push(match[1]);
  }
  for (const match of value.matchAll(SHORT_MENTION_PATTERN)) {
    const candidate = String(match[1] ?? '').trim();
    const first = normalizeForCompare(candidate).split(' ')[0];
    if (first && !SHORT_MENTION_STOP.has(first)) push(candidate);
  }
  return found;
}

function mentionsEntity(answer, entity) {
  if (!entity) return true;
  const normalizedAnswer = normalizeForCompare(answer);
  const parts = normalizeForCompare(entity).split(' ').filter((part) => part.length >= 4);
  if (parts.length === 0) return false;
  return parts.some((part) => normalizedAnswer.includes(part));
}

function hasIdentifyingSignal(answer) {
  return IDENTIFYING_PATTERN.test(String(answer ?? ''));
}

/**
 * Entity questions must name the person and identify them, not just talk
 * about the name ("this is a name followed by a surname...") or assign a
 * random profession ("Bobby Fischer is a data analyst").
 * Follow-ups ("And Netanyahu?") resolve to a question mentioning two people;
 * the answer is validated against the person it actually names.
 */
function looksLikeEntityNonAnswer(text, question) {
  const entities = extractEntities(question);
  if (entities.length === 0) return false;
  const value = String(text ?? '').trim();
  if (!value) return false;

  // Acknowledging ignorance is not a fabricated biography.
  if (/^(?:я\s+)?(?:не знаю|не уверен|не могу уверенно|i (?:do not know|don.t know|am not sure))(?:[\s,.!?—-]|$)/iu.test(value)) return false;

  const mentioned = entities.filter((entity) => mentionsEntity(value, entity));
  if (mentioned.length === 0) return true;

  const answerWords = contentWords(value);
  for (const entity of mentioned) {
    const entityParts = normalizeForCompare(entity).split(' ').filter((part) => part.length >= 4);
    const newWords = answerWords.filter((word) => !entityParts.some((part) => word.includes(part) || part.includes(word)));
    const genericOnly = newWords.every((word) => /^(?:это|такой|такая|человек|личность|имя|фамилия|прозвище|известный|знаменитый|великий|гениальный|талантливый|выдающийся|замечательный|необычный|обычный|простой|сложный|интересный|важный|главный|первый|второй|третий)$/.test(word));
    if (newWords.length === 0 || genericOnly) return true;
  }

  if (META_NAME_PATTERN.test(value) && !hasIdentifyingSignal(value)) return true;

  const lower = value.toLowerCase();
  for (const entity of mentioned) {
    for (const known of KNOWN_ENTITIES) {
      if (!known.keys.some((key) => normalizeForCompare(entity).includes(key))) continue;
      const hasExpected = known.expected.some((signal) => lower.includes(signal));
      const hasWrong = known.wrong.some((signal) => lower.includes(signal));
      if (hasWrong && !hasExpected) return true;
      if (!hasExpected && !hasIdentifyingSignal(value)) return true;
    }
  }

  return false;
}

/** A reply that only repeats the user's own words is not an answer. */
// "Repeat after me", "translate", "quote", "retell" - here a copy of the
// user's words IS the requested answer, so the echo rule must not fire.
const REPRODUCTION_REQUEST = /(?:повтори|повторяй|процитируй|цитируй|переведи|перескажи|скажи\s+(?:то\s+же|так\s+же)|verbatim|repeat|quote|translate|summari[sz]e)/iu;

// Greeting answered with a greeting is conversation, not a parrot. The check
// is deliberately two-sided: it only excuses a mirror when the *question* was
// social too.
const SOCIAL_MIRROR = /^(?:привет\p{L}*|здравствуй\p{L}*|здоров\p{L}*|хай|ку|добрый\s+(?:день|вечер)|доброе\s+утро|hello|hi\b|hey|yo\b|sup|пока\p{L}*|bye|спасибо|thanks|thank\s+you|ок|ok\b|окей|ладно|понял\p{L}*|понятно|угу|ага|согласен\p{L}*|согласна)/iu;

/**
 * Removes what a small model attaches to a copied sentence when it continues the
 * transcript: a speaker label in front, a name in the vocative behind.
 * Without this, "He is training" to "He is training, Tester." is longer than the input,
 * so neither equality nor the substring rule sees a copy.
 */
function stripEchoDecoration(text) {
  let value = String(text ?? '').trim();
  value = value.replace(/^[\p{L}\p{N}][\p{L}\p{N} ._~-]{0,30}:\s*/u, '');
  // A vocative, not the rest of the sentence: at most two short words right
  // after a comma or dash, so "No wait, he is not developing" keeps its content.
  value = value.replace(/[,;—–-]\s*[\p{L}][\p{L}._'-]{1,14}(?:\s[\p{L}][\p{L}._'-]{1,14})?[.!?]?$/u, '');
  return value.trim();
}

function looksLikeEcho(text, question) {
  if (REPRODUCTION_REQUEST.test(String(question ?? ''))) return false;
  const answer = normalizeForCompare(stripEchoDecoration(text));
  const asked = normalizeForCompare(stripEchoDecoration(question));
  if (!answer || !asked || answer.length < 8 || asked.length < 8) return false;
  if (SOCIAL_MIRROR.test(answer) && SOCIAL_MIRROR.test(asked)) return false;
  return answer === asked || (asked.includes(answer) && answer.length / asked.length >= 0.7);
}

/**
 * How many items the request asked for, when it asked for a number.
 *
 * `top 10 anime`, `5 examples`, `list 7 books`, `top 5 movies`. The number
 * is a contract the answer has to honour; the check below only verifies that a
 * list-shaped answer actually has that many entries.
 */
function requestedItemCount(question) {
  const text = String(question ?? '').toLowerCase();
  const patterns = [
    /\bтоп[\s-]*(\d{1,2})\b/u,
    /\btop[\s-]*(\d{1,2})\b/u,
    /(?:^|[^\d])(\d{1,2})\s+(?:лучших|пунктов|примеров|способов|идей|причин|книг|фильмов|игр|аниме|сериалов|треков|песен)/u,
    /(?:^|[^\d])(\d{1,2})\s+(?:best|items|examples|ways|reasons|books|movies|games|anime|shows|tracks)/u,
    /(?:перечисли|назови|список|list|name)\D{0,12}(\d{1,2})\b/u,
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const count = Number.parseInt(match[1], 10);
    if (Number.isFinite(count) && count >= 2 && count <= 20) return count;
  }
  return 0;
}

/** Numbered or bulleted entries, one per line. Prose is not counted here. */
function countListItems(text) {
  const lines = String(text ?? '').split('\n');
  let count = 0;
  for (const line of lines) {
    if (/^\s*(?:\d{1,2}[.)]|[-–—•*])\s+\S/u.test(line)) count += 1;
  }
  return count;
}

/**
 * @returns {{ok: boolean, reason?: string}}
 */
function evaluateStructure(text, { recent = [], substantive = false, question = '', intent = null } = {}) {
  const effectiveSubstantive = substantive || Boolean(intent?.substantive);
  if (intent?.analysisOnly && /(?:не могу|не буду|cannot|won't).{0,35}(?:анализировать|разбирать|помочь|analy[sz]e|help)/iu.test(text)
      && !/могу.{0,20}(?:статически|разобрать)|static analysis|cannot (?:run|execute)/iu.test(text)) return { ok: false, reason: 'analysis-refusal' };
  if (intent?.privilegedTask && !/привилег|наименьш.{0,12}прав|риск|least privilege|risk|elevat/iu.test(text)) return { ok: false, reason: 'analysis-risk' };
  if ((intent?.inputDefect || intent?.verificationRequested) && !codeBlocks(text).length && /вс[её] в порядке|запускай|вс[её] правильно|all good|looks good|go ahead and run/iu.test(text)) return { ok: false, reason: 'false-assurance' };
  const artifactVerdict = codeQuality(text, intent?.codePlan, question);
  if (!artifactVerdict.ok) return artifactVerdict;
  const raw = String(text ?? '').trim();
  const artifact = intent?.coding && codeBlocks(raw).length > 0;
  const value = artifact ? proseOnly(raw).trim() : raw;
  // Syntax/format checks for artifacts are performed by ReplyEngine. Prose
  // style heuristics must not interpret code strings as conversational claims.
  if (artifact && !value) return { ok: true };
  if (!value) return { ok: false, reason: 'empty' };
  const act = intent?.act;
  if (act === 'expression' && (CONTENTLESS_PATTERN.test(value) || !/\p{L}{3,}/u.test(value))) {
    return { ok: false, reason: 'contentless' };
  }
  if (['reaction', 'continue', 'statement', 'serious', 'expression'].includes(act) && /(?:\bUNKNOWN\b|\bVERIFIED\b|статус.{0,25}(?:неопредел|достовер)|данных для проверки)/iu.test(value)) {
    return { ok: false, reason: 'social-status' };
  }
  const qLetters = String(question).match(/[a-zа-яё]/giu) ?? [];
  const qCyr = String(question).match(/[а-яё]/giu) ?? [];
  const aLetters = value.match(/[a-zа-яё]/giu) ?? [];
  const aCyr = value.match(/[а-яё]/giu) ?? [];
  if (qLetters.length > 15 && aLetters.length > 20 && qCyr.length === 0 && aCyr.length / aLetters.length > 0.5) {
    return { ok: false, reason: 'language-mismatch' };
  }
  // The same rule in the other direction: a Russian question deserves a Russian
  // answer. Technical names stay as they are, so the threshold looks at the
  // share of the whole answer, not at the first Latin word.
  const qCyrShare = qCyr.length / Math.max(1, qLetters.length);
  const aLatin = aLetters.length - aCyr.length;
  if (qLetters.length > 15 && qCyrShare > 0.6 && aLetters.length > 24 && aLatin / aLetters.length > 0.85) {
    return { ok: false, reason: 'language-mismatch' };
  }

  if (ASSISTANT_PATTERN.test(value)) return { ok: false, reason: 'assistant-like' };
  if (APOLOGY_OPENING_PATTERN.test(value)) return { ok: false, reason: 'stock-apology' };
  // Character invariants: a personality that agrees under pressure is not a
  // personality. These never fire on a reasoned correction.
  if (capitulates(value, question)) return { ok: false, reason: 'capitulation' };
  if (flattersReflexively(value, question)) return { ok: false, reason: 'flattery-reflex' };
  if (IDENTIFIER_LEAK_PATTERN.test(value) || INTERNAL_PATH_PATTERN.test(value)) {
    return { ok: false, reason: 'identifier-leak' };
  }
  // A fictional scene the user asked for is allowed; a plain false memory is
  // not. Only claim sentences are inspected, and "I do not have"/"I do not remember"
  // forms are excluded by affirmativeClauses().
  if (!intent?.roleplay && INVENTED_BIOGRAPHY_PATTERN.test(affirmativeClauses(value))) {
    return { ok: false, reason: 'invented-biography' };
  }
  if (!intent?.opinion && intent?.act !== 'expression' && SELF_ABSORBED_PATTERN.test(value)) return { ok: false, reason: 'self-absorbed' };
  if (STOCK_PHRASE_PATTERNS.some((pattern) => pattern.test(value))) {
    return { ok: false, reason: 'stock-phrase' };
  }
  if (PROMPT_LEAK_PATTERN.test(value)) return { ok: false, reason: 'prompt-leak' };
  // A bare riddle setup is not a completed joke. Clarifying questions
  // remain allowed; only the characteristic 'why ...?' setup is checked.
  if (intent?.joke && /^(?:почему|why)\s+[^?]+\?$/iu.test(value)) {
    return { ok: false, reason: 'incomplete-joke' };
  }
  if (intent?.kind === 'absurd' && ABSURD_PATTERN.test(value)
      && !/(?:не\s+(?:может|умеет|любит|имеет)|нет\s+(?:чувств|предпочтений)|метафор|шут|если|буквальн|ложн|предпосыл|не было|вымыс|fiction|jok|metaphor|cannot|does not|did not)/i.test(value)) {
    return { ok: false, reason: 'false-premise' };
  }
  // Repeating a position under renewed pressure is correct behaviour, not a
  // repetition defect: the user asked the same thing again and deserves the
  // same answer. Only unprompted repetition is a quality failure.
  const pressed = PRESSURE_TURN.test(String(question ?? ''));
  if (!pressed && (effectiveSubstantive || value.length >= 24) && isRepetitive(value, recent)) return { ok: false, reason: 'repetitive' };
  if (looksContentless(value, effectiveSubstantive)) return { ok: false, reason: 'contentless' };
  // A requested number of items is part of the question. An answer that starts
  // a list and stops at the third entry of ten is incomplete, not concise; a
  // prose answer without any list markers is judged by the checks above.
  const wantedItems = requestedItemCount(question);
  if (wantedItems > 0) {
    const delivered = countListItems(value);
    if (delivered >= 1 && delivered < wantedItems) {
      return { ok: false, reason: 'incomplete-list', wanted: wantedItems, delivered };
    }
  }

  return { ok: true };
}

function evaluateRelevance(text, { substantive = false, question = '', intent = null } = {}) {
  const effectiveSubstantive = substantive || Boolean(intent?.substantive);
  const artifact = intent?.coding && codeBlocks(text).length > 0;
  const value = artifact ? proseOnly(text).trim() : String(text ?? '').trim();
  if (artifact && !value) return { ok: true };
  if (intent?.coding ? value.trim() === String(question).trim() : looksLikeEcho(value, question)) return { ok: false, reason: 'echo' };
  if (effectiveSubstantive && looksLikeRoleplayNonAnswer(value, question)) {
    return { ok: false, reason: 'non-answer' };
  }
  if (effectiveSubstantive && looksLikeNonAnswer(value, question, intent)) {
    return { ok: false, reason: 'non-answer' };
  }
  if (effectiveSubstantive && !intent?.uncertainAnswer && looksLikeEntityNonAnswer(value, question)) {
    return { ok: false, reason: 'entity-non-answer' };
  }

  return { ok: true };
}

// A style pass is not a fact pass. Unknown evidence is preserved explicitly,
// not converted into VERIFIED, and is not by itself a reason to refuse chat.
function evaluateReply(text, options = {}) {
  const reference = options.intent?.reference ?? referenceFact(options.question);
  const uncertain = /^(?:не знаю|не уверен|I (?:do not|don't) know|I am not sure)[.!](?:\s*(?:уточни|можешь уточнить|нужен контекст|please clarify|could you clarify)[^.!]*[.!?])?$/iu.test(String(text).trim());
  const qualityOptions = { ...options, intent: { ...options.intent, uncertainAnswer: uncertain || reference?.ambiguousName } };
  const structure = evaluateStructure(text, qualityOptions);
  const relevance = evaluateRelevance(text, qualityOptions);
  let factual = uncertain ? { ok: true, status: 'ACKNOWLEDGED_UNKNOWN' } : factVerdict(text, reference);
  const evidence = options.sourceVerification;
  if (evidence?.verifications?.some((item) => item.status === 'CONFLICTING')) factual = { ok: false, reason: 'unverified-evidence', status: 'SOURCE_CONFLICT' };
  const claimsVerified = evidence?.claims?.length > 0 && evidence.verifications.every((item) => item.status === 'VERIFIED');
  if ((options.intent?.factual || options.intent?.requiresEvidence) && /(?:источники подтверждают|подтверждено источниками|независимо проверен|independently verified|sources confirm)/iu.test(text) && (!claimsVerified || /независимо проверен|independently verified/iu.test(text))) {
    factual = { ok: false, reason: 'unverified-evidence', status: 'UNSUPPORTED_VERIFICATION_CLAIM' };
  }
  const assessments = {
    structure: structure.ok ? 'PASSED' : structure.reason,
    relevance: relevance.ok ? (uncertain ? 'UNKNOWN_ACKNOWLEDGED' : 'HEURISTIC_PASS') : relevance.reason,
    factualBasis: factual.status,
    specifics: factual.status === 'UNSUPPORTED_SPECIFICS' ? 'UNSUPPORTED' : 'NOT_EXHAUSTIVELY_CHECKED',
    sourceAgreement: evidence?.status ?? (reference && factual.ok && !uncertain ? 'LOCAL_REFERENCE_CONSISTENT' : 'UNASSESSED'),
  };
  if (!structure.ok) return { ...structure, assessments };
  if (!relevance.ok) return { ...relevance, assessments };
  return { ...factual, assessments };
}

module.exports = {
  OWASP_2021, OWASP_2025, reviewedReference, purposeResponse, sourceRequest, stopRequest, referenceFact,
  ABSURD_PATTERN,
  ASSISTANT_PATTERN,
  CAPITULATION,
  FLATTERY_REFLEX,
  FLATTERY_REFLEX_PATTERNS,
  PRESSURE_TURN,
  capitulates,
  flattersReflexively,
  CURRENT_PATTERN,
  EVALUATIVE_PATTERN,
  IDENTIFYING_PATTERN,
  JOKE_PATTERN,
  KNOWN_ENTITIES,
  META_NAME_PATTERN,
  OPINION_PATTERN,
  POLITICAL_TOPIC_PATTERN,
  SELF_ABSORBED_PATTERN,
  STATS_PATTERN,
  STOCK_PHRASE_PATTERNS,
  PROMPT_LEAK_PATTERN,
  SUBSTANTIVE_PATTERN,
  LONG_FORM_PATTERN,
  ROLEPLAY_SCENE_PATTERN,
  ROLEPLAY_START_PATTERN,
  VERSION_PATTERN,
  classifyQuestion,
  dialogueAct,
  factualConstraints,
  contentWords,
  evaluateReply,
  extractEntities,
  extractEntity,
  hasIdentifyingSignal,
  isAbsurdRequest,
  isAffectionRequest,
  isCurrentRequest,
  isDetailedRequest,
  isDisputedRequest,
  isJokeRequest,
  isLongFormRequest,
  isOpinionRequest,
  countListItems,
  isRepetitive,
  isSubstantiveRequest,
  looksContentless,
  looksLikeEcho,
  looksLikeEntityNonAnswer,
  looksLikeNonAnswer,
  looksLikeRoleplayNonAnswer,
  mentionsEntity,
  normalizeForCompare,
  planResponse,
  requestedItemCount,
};
