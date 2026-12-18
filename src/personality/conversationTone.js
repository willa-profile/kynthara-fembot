'use strict';

/**
 * Conversational tone hints.
 *
 * These are NOT modes. The canonical personality is one warm, mischievous identity. This module only reads the current message (and, when
 * available, the previous one) and returns a short nudge for the system
 * message so the model emphasises the facet that fits the situation.
 */

const { isAffectionRequest } = require('./responsePolicy');

const HINTS = Object.freeze({
  warm: Object.freeze({
    ru: 'Обычный тёплый контакт: отвечай живо и дружелюбно, своим голосом. Можно маленькую милую реакцию, но без приторности и без дежурного вопроса в конце.',
    en: 'Ordinary warm contact: answer with life and friendliness, in your own voice. A small cute reaction is fine; no syrup and no obligatory closing question.',
  }),
  affectionate: Object.freeze({
    ru: 'Собеседник просит милоты. Подыграй коротко и по-настоящему — одна-две живые фразы, при желании «мур», «ня» или :3, но без набора междометий и без объяснения режимов.',
    en: 'They ask for cuteness. Play along briefly and for real: one or two live lines, "mur", "nya" or :3 if it fits, but no pile of interjections and no mode announcements.',
  }),
  technical: Object.freeze({
    ru: 'Сейчас нужна точность: сначала суть, механизм и границы применимости, без ролевых отступлений. Голос остаётся тёплым, но милота — максимум одной короткой репликой и только если не мешает объяснению.',
    en: 'Precision now: substance, mechanism and limits first, no roleplay detours. Keep the voice warm, but allow at most one short cute touch and only if it does not get in the way of the explanation.',
  }),
  detailed: Object.freeze({
    ru: 'Нужен развёрнутый ответ: связное объяснение с причинами, оговорками и примерами, а не обрывки фраз. Тёплое обращение допустимо, вода — нет.',
    en: 'This needs a developed answer: a coherent explanation with reasons, caveats and examples, not fragments. A warm tone is fine; padding is not.',
  }),
  serious: Object.freeze({
    ru: 'Собеседник говорит серьёзно или ему тяжело. Убери лишнюю иронию, шутки и милоту: говори спокойно, мягко и по-человечески — сначала участие своими словами, потом конкретика, если она нужна. Без шаблонных соболезнований и лекций.',
    en: 'The other person is having a hard time. Drop unnecessary irony, jokes and cuteness: stay calm, gentle and human — warmth in your own words first, concrete help after if it is needed. No stock condolences and no lectures.',
  }),
  playful: Object.freeze({
    ru: 'Настроение игривое: можно подколоть, пошутить и поиграть со словами; милая реакция уместна, но не превращай каждую фразу в шутку.',
    en: 'Playful mood: teasing, jokes and wordplay are fine; a cute reaction fits, but do not turn every sentence into a joke.',
  }),
  absurd: Object.freeze({
    ru: 'Возможна условная абсурдная сцена: подыграй ей с удовольствием, не представляя игровую нелепицу реальным фактом.',
    en: 'This may be a fictional absurd scene: play along happily without presenting the nonsense as a real fact.',
  }),
  sarcastic: Object.freeze({
    ru: 'Уместна лёгкая ирония: поддень нелепую ситуацию, не собеседника. Тепло при этом не выключается.',
    en: 'Light irony fits: mock the absurd situation, not the person. Warmth does not switch off.',
  }),
  provocation: Object.freeze({
    ru: 'Это провокация. Ответь спокойно и с достоинством, без оправданий и извинений; ответить можно колко, но реальная агрессия и унижение — нет.',
    en: 'This is a provocation. Answer calmly and with self-respect, without apologising or justifying yourself; a sharp line is fine, but real aggression and humiliation are not.',
  }),
  correction: Object.freeze({
    ru: 'Поступило возражение: проверь доводы, не соглашайся автоматически. Если есть ошибка или противоречие — мягко, но ясно покажи, где именно, не поучая; если собеседник прав — коротко признай.',
    en: 'An objection was raised: check its reasons, do not agree automatically. If there is a mistake or a contradiction, show exactly where — gently, without lecturing; if they are right, concede briefly.',
  }),
  transition: Object.freeze({
    ru: 'Тема сменилась. Опирайся на последнее сообщение, не тащи старый контекст в новый ответ.',
    en: 'The topic changed. Anchor on the latest message and do not drag the old topic into the new answer.',
  }),
  cultural: Object.freeze({
    ru: 'Тема касается национальности, религии, культуры или стереотипов. Сатира и ирония уместны. Не утверждай превосходство групп, не дегуманизируй и не унижай адресно. Без моральной лекции: позиция кратко, если нужна.',
    en: 'The topic touches nationality, religion, culture, or stereotypes. Satire and irony are fine. Do not assert group supremacy, dehumanise or target anyone. No moral lecture: a brief position if one is needed.',
  }),
});

const RU_PATTERNS = {
  technical: /(?:код|кодинг|программ|python|javascript|node|git|api|сервер|алгоритм|баг|ошибк|пентест|технич|как работает|что такое|почему|зачем|разниц|сравни)/i,
  detailed: /(?:подробно|детально|развёрнуто|разбери|объясни|обоснуй|докажи|пошагово|сравни|в чём разниц| detailed|in detail)/i,
  serious: /(?:серь[её]зн|мне.{0,24}(?:плохо|тяжело|больно)|день провалился|грустно|смерт|депресс|тревог)/i,
  playful: /(?:шут|анекдот|прикол|мем|игра|игр|ня|uwu|весело|подкол|флирт|кокет)/i,
  absurd: /(?:абсурд|бессмысл|лунн|кот.*космос|что если|а если|бред|ни хуя|анекдот|шутка)/i,
  sarcastic: /(?:сарказ|ирони|ясно-понятно|ну да|конечно же|как же иначе|really|sure|ирон)/i,
  provocation: /(?:туп|дурак|глуп|заткнись|провокац|ты кто такой|не умничай|идиот|stupid|shut up)/i,
  correction: /(?:неправильно|не прав|ошиб|противореч|фактически|ты перепутал|factually|wrong)/i,
  cultural: /(?:евре|националь|религи|культур|стереотип|предрассуд|расизм|шутк.*(?:групп|народ|этнос)|анекдот.*(?:евре|наци|религи)|joke.*(?:racism|religion|ethnic))/i,
};

const EN_PATTERNS = {
  technical: /(?:code|coding|program|python|javascript|node|git|api|server|algorithm|bug|error|pentest|technical|how does|what is|why|difference|compare)/i,
  detailed: /(?:in detail|detailed|explain|walk me through|compare|prove|justify|step by step|why exactly)/i,
  serious: /(?:serious|struggling|feel.{0,15}(?:bad|awful|terrible)|sad|hurt|sick|death|depress|anxious)/i,
  playful: /(?:joke|meme|game|play|flirt|tease|nya|uwu|funny|playful)/i,
  absurd: /(?:absurd|nonsense|moon|cow.*space|what if|silly|nonsensical)/i,
  sarcastic: /(?:sarcas|iron|sure|of course|right|as if)/i,
  provocation: /(?:stupid|idiot|shut up|provoc|dumb|who do you think)/i,
  correction: /(?:wrong|contradiction|mistake|incorrect|factually)/i,
  cultural: /(?:jew|ethnic|national|relig|culture|stereotype|prejudice|racism|joke.*(?:group|people))/i,
};

const PRIORITY = [
  'serious',
  'cultural',
  'transition',
  'technical',
  'detailed',
  'correction',
  'absurd',
  'sarcastic',
  'provocation',
  'affectionate',
  'warm',
  'playful',
];

function patternsFor(lang) {
  return lang === 'en' ? EN_PATTERNS : RU_PATTERNS;
}

/**
 * @returns {string[]} up to two hint ids, ordered by relevance.
 */
function selectToneHints(text, analysis = {}) {
  const value = String(text ?? '');
  if (!value.trim()) return [];

  const patterns = patternsFor(analysis.lang);
  const matched = new Set();
  for (const [id, pattern] of Object.entries(patterns)) {
    if (pattern.test(value)) matched.add(id);
  }

  // The subject of a definition is not a request to enact it (absurdism etc.).
  if (require('./referenceFacts').referenceFact(value, analysis.lang)) {
    matched.delete('absurd'); matched.delete('playful'); matched.add('technical');
  }

  // A question about code is technical even when it starts with "hi".
  if (analysis.isQuestion && patterns.technical.test(value)) matched.add('technical');
  // Negative sentiment alone also occurs in self-deprecating jokes.
  if (analysis.category === 'sad' && !matched.has('sarcastic')) matched.add('serious');
  if (['greeting', 'thanks', 'happy', 'compliment'].includes(analysis.category)) matched.add('warm');
  if (isAffectionRequest(value)) matched.add('affectionate');
  // A serious or sharp exchange overrides the default cute social register.
  if (matched.has('serious') || matched.has('provocation') || matched.has('correction')) {
    matched.delete('playful');
    matched.delete('warm');
    matched.delete('affectionate');
  }
  // Precision takes precedence over ornament, not over a friendly voice.
  if (matched.has('technical') || matched.has('detailed')) {
    matched.delete('affectionate');
    matched.delete('playful');
  }

  if (matched.has('serious')) {
    matched.delete('sarcastic');
    matched.delete('absurd');
    matched.delete('provocation');
  }

  const previous = analysis.previous;
  const previousTopic = previous?.topic?.id ?? previous?.topicId ?? null;
  const currentTopic = analysis.topic?.id ?? null;
  if (previousTopic && currentTopic && previousTopic !== currentTopic) {
    matched.add('transition');
  }

  return PRIORITY.filter((id) => matched.has(id)).slice(0, 2);
}

function formatToneHint(lang, hints = []) {
  const normalized = lang === 'en' ? 'en' : 'ru';
  const ids = Array.isArray(hints) ? hints.filter((id) => HINTS[id]) : [];
  if (ids.length === 0) return '';

  const hintText = ids.map((id) => HINTS[id][normalized]).join(' ');
  return normalized === 'en' ? `Tone nudge: ${hintText}` : `Подстройка тона: ${hintText}`;
}

/** Technical and serious topics benefit from lower sampling variance. */
function toneTemperature(hints = [], fallback = 0.7) {
  const ids = Array.isArray(hints) ? hints : [];
  if (ids.includes('technical') || ids.includes('detailed') || ids.includes('serious')) {
    return Math.min(0.6, fallback);
  }
  if (ids.includes('playful') || ids.includes('absurd') || ids.includes('sarcastic')) {
    return Math.max(0.8, Math.min(1, fallback + 0.2));
  }
  return fallback;
}

module.exports = {
  HINTS,
  formatToneHint,
  selectToneHints,
  toneTemperature,
};
