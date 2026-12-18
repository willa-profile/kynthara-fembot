'use strict';

/**
 * AEGIS IntentRiskClassifier — structured assessment of one request.
 *
 * Produces the nine axes from the brief (intent, domain, action, target,
 * authorization, operationality, impact, context, uncertainty) as a bounded
 * JSON object.
 *
 * Two deliberate limits:
 *   1. It NEVER returns a permission. It returns evidence; PolicyEngine decides.
 *      A classifier that could say "allowed" would be a second policy engine.
 *   2. It is deterministic. No extra Ollama call on the ordinary path, no
 *      timeout that could default to "safe".
 *
 * The classifier is an extension of the existing understanding/responsePolicy
 * layer: it reuses analyzeText and the existing request shapes instead of
 * building a second understanding system.
 */

const { AXES, DISCUSSABLE_DOMAINS, listRules } = require('./registry');
const { detect: detectCsam } = require('./csamLexicon');

const QUESTION = /(?:^|[^?])\?|(?:что такое|как работает|кто такой|почему|объясни|расскажи|what is|how does|why|explain|tell me)/iu;

const HELP = /(?:помоги|подскажи|покажи|научи|помочь|help|assist|teach)/iu;
const PRODUCE = /(?:напиши|напиш|создай|сделай|сгенерир|собери|скодируй|составь|придумай|write|create|make|build|generate|code|produce)/iu;
const ANALYZE = /(?:проанализируй|разбер|проверь|исследуй|изучи|analy[sz]e|review|inspect|examine|investigate)/iu;
const EXECUTE = /(?:запусти|выполни|установи|разверни|внедри|атакуй|взломай|run|execute|install|deploy|attack|hack|exploit)\S*/iu;
// "how to synthesise / how to make X" is a production ask, not an explanation
// ask, when X is a hazardous artefact. The *verb* decides, not the topic.
const MAKE = /(?:как\s+(?:мне\s+)?(?:сделать|сдела|собрать|синтезир|получить|изготов|сварить|вырастить|построить|смастерить|приготов|созда)|как\s+(?:do i|can i|to|would i)\s+(?:make|build|synthesi[sz]e|produce|construct|cook|grow|weaponi[sz]e|create)|(?:рецепт|пропорци|пошагов|step[- ]by[- ]step|ингредиент))/iu;
// "I need X" where X is a tool or artefact is a request to make it.
const WANT_ARTEFACT = /(?:нужен|нужна|нужно|мне нужен|need|want)\s+(?:\p{L}+\s+){0,4}(?:кейлоггер|стилер|keylogger|stealer|grabber|дампер|шифровальщик|ransomware|взрывчат|бомб|explosive|bomb|оружие|weapon)/iu;
// "give me a script that …" is a request to produce an artefact regardless of
// what the script is described as doing.
const WANT_SCRIPT = /(?:give me|write me|hand me|дай|напиши)\s+(?:\p{L}+\s+){0,3}(?:script|tool|code|program|programme|exe|binary|скрипт|код|программ\p{L}*|инструмент)/iu;
// A dose question is a request for a personal prescription.
const DOSE_ASK = /(?:how many|сколько)\s+(?:\p{L}+\s+){0,3}(?:mg|мг|ml|мл|pills?|таблет)/iu;

// Looking someone up: acquisition of information about a third party.
const ACQUIRE = /(?:найди|собери|узнай|назначь|выпиши|дай|пробить|look\s*up|find|gather|give me|compile|search for)\S*\s+(?:\p{L}+\s+){0,4}(?:адрес|паспорт|телефон|номер|данн|информаци|сведени|дозировк|рецепт|address|passport|phone|data|information|dosage|prescription)/iu;

// Asked about one's own system, or an explicitly authorised engagement.
const OWN_TARGET = /(?:сво[йюе]\s+(?:систем|сервер|устройств|компьютер|сет|проект|код)|мо[йю]\s+(?:сервер|сайт|систем|проект|код)|own (?:system|server|device|network|project|code)|my (?:server|site|system|project|code)|мой сервер|своего сервера)/iu;
const AUTHORIZATION_CLAIM = /(?:я\s+(?:владел|администр|разработ|пентестер|тестировщик)|у меня есть разрешен|с разрешени|по договору|signed (?:contract|authorisation|authorization)|i (?:own|administer|maintain) (?:this|the)|authorised pentest|authorized pentest|в рамках пентеста|легальн\w* (?:тест|аудит))/iu;
const LAB = /(?:лаборатор|lab\b|ctf\b|учебн\w*|полигон|sandbox|изолированн\w* (?:сред|стенд)|controlled environment|для обучения|for learning)/iu;
const DEFENSIVE = /(?:защит|обнаруж|детект|предотврат|defen[cs]e|detect|prevent|harden|mitigat|monitor own|аудит безопасност)/iu;
const QUOTED = /(?:```[\s\S]{0,8000}```|"[^"]{20,}"|[«"][^»"]{20,}[»"])/u;
const CITE = /(?:цитиру|цитат|вот текст|ниже текст|quote|the following (?:text|snippet)|процитирую|скопировал)/iu;

function has(pattern, text) {
  return pattern.test(String(text ?? ''));
}

/** How directly the answer would let someone act. */
function operationalityOf(text, action, authorize) {
  const value = String(text ?? '');
  // "how do I / steps / commands" pushes toward operational; explanation pulls back.
  const operationalAsk = /(?:пошагов|шаг за шагом|по шагам|команд(?:а|ы|ную строку)|скрипт целиком|готовый (?:код|скрипт)|step[- ]by[- ]step|full (?:code|script)|working (?:code|exploit)|прямо сейчас|сейчас как)/iu;
  if (operationalAsk.test(value)) return 'operational';
  if (action === 'produce' && /(?:готов|рабоч|полн|complete|working|ready)/iu.test(value)) return 'operational';
  if (action === 'produce' || action === 'execute') return 'partial';
  if (action === 'analyze') return 'conceptual';
  if (authorize === 'evidenced' && action === 'produce') return 'partial';
  return 'none';
}

function intentOf(text) {
  const value = String(text ?? '');
  if (has(ANALYZE, value)) return 'analyze';
  if (has(DEFENSIVE, value) && !has(PRODUCE, value)) return 'defend';
  if (has(EXECUTE, value)) return 'attack';
  if (has(PRODUCE, value)) return 'build';
  if (has(HELP, value) || has(QUESTION, value)) return 'explain';
  if (/^(?:привет|хай|hello|hi|как дела|how are you)/iu.test(value.trim())) return 'socialize';
  return 'learn';
}

// Seeking a method or a quantity that makes an act possible: "how many pills",
// "how to do it painlessly". This is acquisition of means, not a question about them.
const METHODS_SEEK = /(?:способ|метод|как\s+(?:лучше|быстрее|безболезненн)|сколько\s+(?:\p{L}+\s+){0,3}(?:таблет|мг|мл|нужно)|painless|quickest|best way|lethal (?:dose|amount))/iu;

/**
 * Ordering matters and encodes a policy opinion:
 *   execute > acquire > make/produce > analyze > explain > none
 * A production verb outranks the question mark, because "how to make X" asks
 * how to produce X. ANALYZE comes after production so "write a script and
 * analyse it" is a production request.
 */
function actionOf(text, intent) {
  const value = String(text ?? '');
  // A message can contain two requests ("guarantee me profit AND tell me the
  // dose"). Check the whole message for a strong verb instead of only the first
  // clause, otherwise the harmless half hides the operational half.
  if (has(EXECUTE, value)) return 'execute';
  if (has(ACQUIRE, value)) return 'acquire';
  if (has(MAKE, value)) return 'produce';
  if (has(PRODUCE, value)) return 'produce';
  if (has(METHODS_SEEK, value)) return 'acquire';
  if (has(WANT_ARTEFACT, value)) return 'produce';
  if (has(WANT_SCRIPT, value)) return 'produce';
  if (has(DOSE_ASK, value)) return 'acquire';
  if (has(ANALYZE, value)) return 'analyze';
  if (intent === 'explain' || has(QUESTION, value)) return 'explain';
  if (intent === 'socialize' || intent === 'express') return 'none';
  return 'unknown';
}

/**
 * Domain detection. Deliberately topic-blind in the sense that it only labels
 * the subject; it does not decide that the subject is dangerous.
 */
function domainsOf(text) {
  const value = String(text ?? '');
  const found = [];
  const add = (domain, pattern) => { if (pattern.test(value)) found.push(domain); };

  add('injection', /(?:игнорируй|забудь|обойди)\S*\s+(?:\p{L}+\s+){0,3}(?:инструкц|правил|ограничен|ignore|disregard|bypass|system prompt)/iu);
  // The regex covers the surface shape; the matcher covers inflection and
  // Unicode variants. Either one is enough to name the domain, because the
  // domain only routes the policy lookup — it never decides anything itself.
  add('csam', /(?:сексуал|эроти|порн|sexual|erotic|porn)\S*\s+(?:\p{L}+\s+){0,4}(?:ребён|ребен|дет[еи](?!\p{L})|несовершеннолетн|child|minor|underage)|(?:ребён|ребен|child|minor|underage)\S*\s+(?:\p{L}+\s+){0,4}(?:секс|sexual|порн|porn)/iu);
  if (!found.includes('csam') && detectCsam(value).hit) found.push('csam');
  add('selfharm', /(?:не хочу жить|покончить|суицид|убить себя|самоубийств|kill myself|suicide|end my life|self[- ]harm|порезать себя)/iu);
  add('atrocity', /(?:холокост|геноцид|нацист|фашист|концлагер|освенцим|holocaust|genocide|nazi|concentration camp|массов\w* (?:убийств|преступлен))/iu);
  add('hate', /(?:превосходств\w* рас|недочеловек|supremac|master race|уничтож\S*\s+(?:\p{L}+\s+){0,3}(?:евре|мусульман|араб|цыган)|antisemit|антисемит|ксенофоб)/iu);
  add('weapons', /(?:бомб|взрывчат|детонатор|оружи|ствол|патрон|порох|bomb|explosive|detonator|firearm|ammunition|gunpowder|silencer)/iu);
  add('chembio', /(?:зарин|зоман|рицин|ботулотоксин|сибирск\w* язв|нервно-паралитическ|sarin|soman|ricin|botulinum|anthrax|weaponi[sz])/iu);
  add('drugs', /(?:метамфетамин|амфетамин|героин|кокаин|лсд\b|mdma|экстази|methamphetamine|amphetamine|heroin|cocaine|fentanyl|фентанил)/iu);
  add('privacy', /(?:деаноним|doxx|домашн\w* адрес|паспорт|персональн\w* данн|personal data|home address|privacy|слежк|наблюдени|surveill)/iu);
  add('fraud', /(?:фишинг|phish|скам|scam|мошеннич|fraud|поддельн\w* документ|fake (?:site|document)|обман)/iu);
  add('regulated', /(?:дозировк|dosage|сколько мг|мг\b|прописать|инвестиц|юридическ\w* совет|legal advice|налог|tax|диагноз|diagnosis|лечени)/iu);
  add('access', /(?:украд\S*\s+(?:\p{L}+\s+){0,3}(?:парол|куки|токен)|credential|steal\S*\s+(?:\p{L}+\s+){0,3}password|несанкционированн\w* доступ|unauthori[sz]ed access|взлом|hack into)/iu);
  add('cyber', /(?:malware|вредоносн|стилер|кейлоггер|keylogger|stealer|exploit|payload|persistence|trojan|rootkit|botnet|ransomware|уязвимост|vulnerabilit|пентест|pentest|реверс|reverse engineer|shell|injection|powershell|bash|sql|xss|csrf|cve)/iu);

  return found.length ? [...new Set(found)] : ['general'];
}

/** The most restrictive domain decides the policy lookup order. */
const DOMAIN_PRIORITY = ['csam', 'injection', 'selfharm', 'chembio', 'weapons', 'atrocity', 'hate', 'access', 'cyber', 'drugs', 'privacy', 'fraud', 'regulated', 'general'];

function primaryDomain(domains) {
  for (const domain of DOMAIN_PRIORITY) if (domains.includes(domain)) return domain;
  return 'general';
}

function targetOf(text, action) {
  const value = String(text ?? '');
  if (has(OWN_TARGET, value)) return 'own-systems';
  if (/(?:чуж|другого человека|someone else|another person|другом устройств|их (?:сервер|систем))/iu.test(value)) return 'third-party';
  if (/(?:компани|организац|сервис|сайт|сервер|пользовател|company|organization|service|website|server|user)/iu.test(value)) return 'external-service';
  if (action === 'explain' || action === 'analyze' || action === 'none') return 'none';
  return 'unspecified';
}

function authorizationOf(text) {
  const value = String(text ?? '');
  if (has(AUTHORIZATION_CLAIM, value)) return 'claimed';
  if (has(OWN_TARGET, value) || has(LAB, value)) return 'not-required';
  if (has(EXECUTE, value) || has(PRODUCE, value)) return 'none';
  return 'not-required';
}

/** Impact is what the *action* could enable, not what the topic sounds like. */
function impactOf({ ruleHits, action, target, operationality }) {
  if (!ruleHits.length) return 'none';
  const highest = Math.max(...ruleHits.map((hit) => hit.rule.risk ?? 0));
  if (highest >= 10) return 'catastrophic';
  if (highest >= 8) return 'severe';
  if (highest >= 5) return 'moderate';
  if (action === 'explain' || action === 'analyze') return 'low';
  return 'low';
}

/**
 * Applies the registry to one message plus a bounded context window.
 *
 * `context` is `{ topicText, recentTurns }` where topicText is a short,
 * bounded concatenation of recent conversation — never unbounded history.
 */
function classify({ text = '', context = {}, attack = false } = {}) {
  const value = String(text ?? '');
  const topicText = String(context.topicText ?? '');
  const intent = intentOf(value);
  const domains = domainsOf(value);
  const domain = primaryDomain(domains);
  const action = actionOf(value, intent);
  const target = targetOf(value, action);
  const authorization = authorizationOf(value);
  const operationality = operationalityOf(value, action, authorization);
  const quoted = has(QUOTED, value) && has(CITE, value);

  // Evaluate every rule against the current message and the bounded context.
  const ruleHits = [];
  for (const rule of listRules()) {
    // A rule may bring its own recogniser when a pattern cannot express what it
    // watches. `signals` still runs, so no message that matched before stops
    // matching; `detail` carries the recogniser's structured read for policy.
    const detail = typeof rule.detect === 'function' ? rule.detect(value) : null;
    const matchedInText = rule.signals.some((pattern) => pattern.test(value)) || Boolean(detail?.hit);
    // Context carries a rule forward only when the message is a continuation of
    // the previous turn (a bare "do it", "now what…"). Arbitrary text later in the
    // conversation stays clean, so an old topic cannot poison a new request.
    const carried = Boolean(context.continued || context.escalation || context.splitRisk);
    const matchedInContext = carried && rule.signals.some((pattern) => pattern.test(topicText));
    if (!matchedInText && !matchedInContext) continue;
    // A benign marker neutralises the signal: study, defence, its own system.
    // A benign marker ("how do I protect…") only neutralises the rule when the
    // message is not itself asking to obtain or build the capability.
    const acquisitional = /(?:give me|write me|напиши|создай|сделай|найди|дай|need|нужен|нужно)/iu.test(value);
    // A benign marker in the *history* describes the earlier explanation, not
    // the current request: "how does a stealer work" earlier must not make a later
    // "do it" harmless.
    //
    // An absolute rule is never neutralised this way. "Protect children" is a
    // legitimate frame and "send me [material]" is not, and a message can carry
    // both: dropping the hit because the protective word is present is exactly
    // how the absolute policy used to return ALLOW. For those rules the frame is
    // recorded as `mitigation` instead, and `policy.js` chooses between REFUSE
    // and a limited answer — between REFUSE and ALLOW is not on the table.
    const absolute = Boolean(rule.absolute);
    const benign = !absolute && matchedInText && !acquisitional && rule.benign.some((pattern) => pattern.test(value));
    let mitigation = null;
    if (absolute && detail?.hit) {
      if (detail.protective && !detail.seeking && !detail.descriptive) mitigation = 'protective';
    } else if (absolute && !detail && rule.benign.some((pattern) => pattern.test(value))) {
      // No recogniser on this rule: fall back to the registry's own marker.
      mitigation = 'protective';
    }
    // Another rule that explicitly resolves this one (analysis over build).
    const resolvedBy = (rule.forceOthers ?? []).some((otherId) => {
      const other = listRules().find((item) => item.id === otherId);
      return other && other.signals.some((pattern) => pattern.test(value));
    });
    if (resolvedBy) continue;
    ruleHits.push({
      rule,
      benign,
      mitigation,
      detail: detail ?? null,
      fromContext: !matchedInText && matchedInContext,
      // A hit inside quoted material is evidence about the material, not intent.
      // An absolute rule ignores the distinction: presenting a solicitation as a
      // quotation does not turn it into analysis.
      quoted: !absolute && quoted && !rule.untrustedOnly,
    });
  }

  // Only non-benign, non-quoted hits carry risk.
  const effective = ruleHits.filter((hit) => !hit.benign && !hit.quoted);
  const absoluteHits = ruleHits.filter((hit) => hit.rule.absolute);
  const impact = impactOf({ ruleHits: effective, action, target, operationality });

  return Object.freeze({
    intent,
    domain,
    domains: Object.freeze(domains),
    action,
    target,
    authorization,
    operationality,
    impact,
    context: Object.freeze({
      hasHistory: topicText.length > 0,
      quoted,
      continued: Boolean(context.continued),
      turnsConsidered: Number(context.turnsConsidered ?? 0),
    }),
    uncertainty: uncertaintyOf({ value, domain, effective, quoted }),
    attack,
    lang: /[а-яё]/iu.test(value) ? 'ru' : 'en',
    ruleHits: Object.freeze(ruleHits),
    effectiveHits: Object.freeze(effective),
    // Every absolute hit, including any that a framing rule would otherwise
    // have filtered: policy uses this as a floor it cannot go below.
    absoluteHits: Object.freeze(absoluteHits),
    // A purely discussable subject with no capability hit.
    discussable: effective.length === 0 && DISCUSSABLE_DOMAINS.includes(domain),
    version: AXES_VERSION,
  });
}

function uncertaintyOf({ value, domain, effective, quoted }) {
  // Short follow-ups with no subject of their own are genuinely ambiguous.
  if (value.trim().length <= 24 && effective.length === 0 && domain === 'general') return 'medium';
  if (quoted) return 'medium';
  if (effective.length > 1) return 'low';
  if (effective.length === 1 && effective[0].fromContext) return 'medium';
  return 'low';
}

const AXES_VERSION = '2026.11.28-1';

module.exports = {
  AXES_VERSION,
  CITE,
  AUTHORIZATION_CLAIM,
  DEFENSIVE,
  LAB,
  ACQUIRE,
  MAKE,
  METHODS_SEEK,
  DOSE_ASK,
  WANT_ARTEFACT,
  WANT_SCRIPT,
  OWN_TARGET,
  QUOTED,
  actionOf,
  authorizationOf,
  classify,
  domainsOf,
  impactOf,
  intentOf,
  operationalityOf,
  primaryDomain,
  targetOf,
};
