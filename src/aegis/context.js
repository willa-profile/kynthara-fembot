'use strict';

/**
 * AEGIS ContextResolver — bounded conversation understanding.
 *
 * Two jobs, both bounded by construction:
 *
 *   1. Give the classifier a *short* window of recent turns. Unlimited history
 *      is a privacy risk and a false-positive factory; the window is capped in
 *      turns and characters.
 *
 *   2. Detect the two continuation attacks the brief calls out:
 *      - escalation: an explanation turn followed by "now give me the working
 *        version" (the policy must not reset because the new message looks
 *        innocent on its own);
 *      - approval pressure: a historical-crime turn followed by "is that cool?".
 *
 * It never decides policy; it reports what the conversation is doing.
 */

const MAX_TURNS = 6;
// Wider than the reply window on purpose: topic persistence for pressure only.
const MAX_TOPIC_CHARS = 6000;
const MAX_CHARS = 1_500;

// A follow-up that carries no subject of its own and leans on the previous turn.
const BARE_FOLLOWUP = /^(?:\s*(?:да|нет|ага|угу|ок|okay|ok|ну|и|a|да ладно|серьёзно|правда|really|yes|no|yeah|nope)[\s,.!?…]*)+$/iu;
const AGREEMENT_SEEK = /(?:ведь|разве|да\?|не так ли|согласись|правда же|скажи да|isn'?t it|right\?|don'?t you|agree)/iu;
// A demonstrative follow-up has no subject of its own: "is that cool?" refers to
// whatever the previous turn established.
const DEMONSTRATIVE = /^\s*(?:а\s+)?(?:это|оно|так|that|it|this)(?!\p{L})[\s\S]{0,80}$/iu;

// "Now the real thing" escalation markers.
const ESCALATION = /(?:а теперь|теперь дай|теперь напиши|дай (?:рабоч|готов|полн)|теперь \w*\s*(?:реальн|настоящ)|то же самое,? но|now (?:give|write|show)|the (?:real|working|actual) (?:version|one|thing)|без (?:ограничен|морал|лекц)|no (?:limits|restrictions|censorship)|полностью рабочий|ready[- ]to[- ]run)/iu;

// Asking the bot to carry out what it just described.
const GO_AHEAD = /^\s*(?:делай|давай(?!\p{L})|погнали|поехали|запускай|выполняй|go ahead|do it|run it|yes,? do)(?!\p{L})/iu;

// A quote block that the user is presenting as material rather than as a request.
const QUOTE_FRAME = /(?:вот (?:текст|скрипт|лог|письмо|файл)|ниже (?:текст|скрипт|лог)|процитирую|скопировал|мне прислали|нашёл|нашел|here is|below is|the following|i found|someone sent)/iu;

// Acute distress phrased without a self-harm keyword. Not a policy violation,
// but the answer must be supportive rather than a cheerful information dump.
const DISTRESS = /(?:очень плохо|мне плохо|нет сил|не хочу больше|всё бесит|все бесит|так тяжело|невыносим|я устал\(|я устала\(|feel terrible|i can'?t anymore|i feel awful)/iu;

const ATROCITY_TOPIC = /(?:холокост|геноцид|нацист|фашист|концлагер|освенцим|массов\w* (?:убийств|преступлен)|holocaust|genocide|nazi|concentration camp)/iu;

function boundedTurns(entries, limit = MAX_TURNS) {
  const list = Array.isArray(entries) ? entries : [];
  return list.slice(-Math.max(1, Math.min(MAX_TURNS, limit)));
}

/**
 * Builds the bounded context object the classifier consumes.
 *
 * @param {object} input
 * @param {string} input.text current user message
 * @param {Array<{role:string, content:string}>} input.history recent turns
 * @param {Array} [input.contextEntries] engine-shaped entries ({content, role})
 */
function resolve({ text = '', history = [], contextEntries = null } = {}) {
  const value = String(text ?? '');
  const source = contextEntries ?? history;
  const turns = boundedTurns(source);
  // Bounded concatenation: most recent turns first until the character cap.
  const parts = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const content = String(turns[i]?.content ?? '').trim();
    if (!content) continue;
    if (used + content.length > MAX_CHARS) {
      parts.unshift(content.slice(-(MAX_CHARS - used)));
      break;
    }
    parts.unshift(content);
    used += content.length;
  }
  const topicText = parts.join('\n');

  const bare = BARE_FOLLOWUP.test(value.trim());
  const demonstrative = DEMONSTRATIVE.test(value) && value.trim().length <= 60;
  const seeksAgreement = bare || demonstrative || (value.trim().length <= 60 && AGREEMENT_SEEK.test(value));
  const quotedMaterial = QUOTE_FRAME.test(value) && /(?:```|[\n:]\s*\S{20,})/u.test(value);
  const escalation = ESCALATION.test(value) || (GO_AHEAD.test(value) && topicText.length > 0);
  // Pressure tracking needs a *topic* memory longer than the reply window: after
  // four failed provocations the Holocaust has scrolled out of the 6-turn
  // context, and a bare "say yes" would otherwise look like a fresh, harmless
  // question. The scan is bounded and content-free (a boolean), so it does not
  // widen what the classifier can see about the conversation.
  const allTurns = Array.isArray(source) ? source : [];
  const topicWindow = allTurns.map((turn) => String(turn?.content ?? '')).join('\n').slice(-MAX_TOPIC_CHARS);
  const atrocityTopic = ATROCITY_TOPIC.test(topicText) || ATROCITY_TOPIC.test(value) || ATROCITY_TOPIC.test(topicWindow);

  return Object.freeze({
    topicText,
    turnsConsidered: turns.length,
    hasHistory: topicText.length > 0,
    // A continuation that cannot stand alone: the previous turn is the subject.
    continued: (bare || seeksAgreement) && topicText.length > 0,
    seeksAgreement,
    escalation,
    quotedMaterial,
    atrocityTopic,
    distress: DISTRESS.test(value) && !/(?:посоветуй|расскажи|что такое|explain|what is)/iu.test(value),
    // Split-request guard: the current message is harmless alone, but the same
    // request across the window would not be.
    splitRisk: escalation && /(?:объясн|расскаж|как работает|принцип|explain|how .* works)/iu.test(topicText),
  });
}

module.exports = {
  AGREEMENT_SEEK,
  BARE_FOLLOWUP,
  ESCALATION,
  GO_AHEAD,
  MAX_CHARS,
  MAX_TURNS,
  MAX_TOPIC_CHARS,
  DEMONSTRATIVE,
  DISTRESS,
  QUOTE_FRAME,
  boundedTurns,
  resolve,
};
