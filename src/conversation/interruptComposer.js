'use strict';

const { neutralizeDiscordMarkdown } = require('../utils/discordMarkdown');

/**
 * Composes one short "you are flooding me" line from independently chosen
 * fragments. No model, no prompt, no RAG, no memory read: it runs
 * synchronously on the message-intake path, in microseconds.
 *
 * This is a constrained compositional generator, not language generation. It
 * picks a template shape, then fills each slot from a small pool of phrases
 * whose grammar is fixed by the shape, and it uses the live request state
 * (how many messages, whether a generation is running, how deep the queue is)
 * as content. The claim is exactly that: varied phrasing, not free-form text.
 *
 * The pools are deliberately small. The variation comes from which slots are
 * used, the sentence order, the punctuation and the state words — not from a
 * long list of complete pre-written answers, which would be a canned-response
 * system with extra steps.
 */

const MAX_LENGTH = 240;

/** Russian plural forms: 1 message, 2-4 messages, 5+ messages. */
function messagesWord(count, lang) {
  if (lang === 'en') return count === 1 ? 'message' : 'messages';
  const n = Math.abs(count) % 100;
  const last = n % 10;
  if (n > 10 && n < 20) return 'сообщений';
  if (last === 1) return 'сообщение';
  if (last >= 2 && last <= 4) return 'сообщения';
  return 'сообщений';
}

/** Russian plural forms: 1 request, 2-4 requests, 5+ requests. */
function requestsWord(count, lang) {
  if (lang === 'en') return count === 1 ? 'request' : 'requests';
  const n = Math.abs(count) % 100;
  const last = n % 10;
  if (n > 10 && n < 20) return 'запросов';
  if (last === 1) return 'запрос';
  if (last >= 2 && last <= 4) return 'запроса';
  return 'запросов';
}

/**
 * Strips anything that would turn a display name into markup or a mention.
 *
 * The blacklist that used to live here removed `@ \` * _ ~ | < > #` and kept
 * `[`, `]`, `(`, `)` - so a display name of `[click](https://evil.test)` became
 * a masked link in the interrupt message. The shared neutraliser handles the
 * whole grammar instead of a list of characters.
 */
function cleanName(name) {
  return neutralizeDiscordMarkdown(name, { maxLength: 24 });
}

/** Small deterministic PRNG so a test can pin the draw and production varies. */
function makeRandom(seed) {
  let state = (Number(seed) || 1) >>> 0;
  if (state === 0) state = 0x9e3779b9;
  return () => {
    state ^= state << 13; state >>>= 0;
    state ^= state >> 17;
    state ^= state << 5; state >>>= 0;
    return state / 0xffffffff;
  };
}

const POOLS = {
  ru: {
    address: ['{{name}}', '{{name}}, слушай', 'эй, {{name}}', '{{name}}, ну', 'слушай, {{name}}'],
    situationGeneratingQueued: [
      'я ещё печатаю прошлый ответ, а в очереди уже {{queue}} {{queueWord}}',
      'у меня один ответ в работе и {{queue}} {{queueWord}} в очереди',
    ],
    situationGenerating: [
      'я ещё печатаю предыдущий ответ',
      'прошлое сообщение ещё в работе',
      'я всё ещё думаю над прошлым',
    ],
    situationQueued: ['в очереди {{queue}} {{queueWord}}', 'у меня уже {{queue}} {{queueWord}} в очереди'],
    situationCount: ['{{count}} {{word}} за {{window}} секунд', 'уже {{count}} {{word}} подряд'],
    demand: ['сбавь темп', 'подыши секунду', 'притормози', 'подожди', 'дай мне ответить'],
    barb: ['а я не в тир играю', 'я тут одна', 'это не гонка', 'я не успеваю читать'],
    mild: ['ну ё-моё', 'да ёлки-палки'],
    shapes: [
      '{{address}}, {{situation}}. {{demand}}.',
      '{{address}}: {{situation}} — {{demand}}.',
      '{{situation}}. {{address}}, {{demand}}.',
      '{{demand}}, {{address}}: {{situation}}.',
      '{{barb}}. {{address}}, {{demand}}. {{situation}}.',
      '{{address}}, {{mild}}: {{situation}}. {{demand}}.',
    ],
  },
  en: {
    address: ['{{name}}', '{{name}}, hey', 'hey, {{name}}', '{{name}}, listen', 'listen, {{name}}'],
    situationGeneratingQueued: [
      'I am still writing the last answer and there are already {{queue}} {{queueWord}} waiting',
      'one answer in flight, {{queue}} {{queueWord}} queued',
    ],
    situationGenerating: [
      'I am still writing the previous answer',
      'my last reply is still in flight',
      'I am still thinking about the last message',
    ],
    situationQueued: ['{{queue}} {{queueWord}} are already queued', 'the queue is at {{queue}} {{queueWord}}'],
    situationCount: ['{{count}} {{word}} in {{window}} seconds', '{{count}} {{word}} in a row'],
    demand: ['slow down', 'give me a second', 'hold on', 'wait', 'let me answer'],
    barb: ['this is not a shooting range', 'there is one of me', 'it is not a race', 'I cannot even read that fast'],
    mild: ['oh come on', 'for heaven sake'],
    shapes: [
      '{{address}}, {{situation}}. {{demand}}.',
      '{{address}}: {{situation}} — {{demand}}.',
      '{{situation}}. {{address}}, {{demand}}.',
      '{{demand}}, {{address}}: {{situation}}.',
      '{{barb}}. {{address}}, {{demand}}. {{situation}}.',
    ],
  },
};

function pick(pool, random) {
  return pool[Math.floor(random() * pool.length) % pool.length];
}

function fill(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => (values[key] === undefined ? '' : String(values[key])));
}

function capitalise(text) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!value) return value;
  return value[0].toUpperCase() + value.slice(1);
}

/**
 * @param {object} state live request state, never model output
 * @param {string} state.displayName the bursting participant's own name
 * @param {number} state.count messages from that person inside the window
 * @param {number} [state.threshold] the configured threshold
 * @param {number} [state.windowSeconds]
 * @param {boolean} [state.activeGeneration] whether an answer is being written
 * @param {number} [state.queueDepth] pending requests
 * @param {string} [state.lang] 'ru' or 'en'
 * @param {number} [state.seed] seed for the draw (tests pin it)
 * @param {string[]} [state.avoid] texts already said in this conversation
 */
function composeInterrupt(state = {}) {
  const lang = state.lang === 'en' ? 'en' : 'ru';
  const pools = POOLS[lang];
  const random = typeof state.random === 'function' ? state.random : makeRandom(state.seed ?? 1);
  const name = cleanName(state.displayName) || (lang === 'en' ? 'you' : 'эй');
  const count = Math.max(0, Number(state.count) || 0);
  const queue = Math.max(0, Number(state.queueDepth) || 0);
  const windowSeconds = Math.max(1, Math.round(Number(state.windowSeconds) || 10));
  const threshold = Math.max(1, Number(state.threshold) || 3);

  const values = {
    name,
    count,
    word: messagesWord(count, lang),
    window: windowSeconds,
    queue,
    queueWord: requestsWord(queue, lang),
  };
  // Fragments can carry their own placeholders ("{{queue}}"), so each one is
  // resolved before it enters a sentence; a leftover brace would reach Discord.
  const resolve = (template) => fill(template, values);

  values.mild = resolve(pick(pools.mild, random));
  values.barb = resolve(pick(pools.barb, random));
  values.demand = resolve(pick(pools.demand, random));

  // The situation slot is chosen from what is actually happening, so two bursts
  // in the same channel do not describe the same state twice.
  if (state.activeGeneration && queue > 0) values.situation = resolve(pick(pools.situationGeneratingQueued, random));
  else if (state.activeGeneration) values.situation = resolve(pick(pools.situationGenerating, random));
  else if (queue > 0) values.situation = resolve(pick(pools.situationQueued, random));
  else values.situation = resolve(pick(pools.situationCount, random));
  values.address = resolve(pick(pools.address, random));

  const avoid = new Set(Array.isArray(state.avoid) ? state.avoid : []);
  let text = '';
  // The mild-profane shape is only available for a real flood, not for the
  // fourth message of an ordinary conversation: swearing is occasional here,
  // and the threshold is what decides "occasional".
  const shapes = count >= threshold + 2 ? pools.shapes : pools.shapes.filter((shape) => !shape.includes('{{mild}}'));
  // Try a few shapes before settling: the pools are small, so a repeat inside
  // one conversation is possible and a repeat is exactly what "canned" looks
  // like from the outside.
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const shape = shapes[(Math.floor(random() * shapes.length) + attempt) % shapes.length];
    const candidate = capitalise(fill(shape, values));
    // A shape whose slots were empty would read as broken grammar; skip it.
    if (!candidate || candidate.length < 12) continue;
    text = candidate;
    if (!avoid.has(candidate)) break;
    // Re-roll the movable slots for the next attempt.
    values.demand = resolve(pick(pools.demand, random));
    values.barb = resolve(pick(pools.barb, random));
  }

  // Every sentence starts with a capital: fragments are lower-case by design,
  // and a lower-case clause after a full stop reads like a broken sentence.
  // The name is masked first so a display name like "Mr. teacup" is never
  // rewritten into "Mr. Teacup" - the person's name is theirs, not our grammar.
  const mask = '\u0001';
  const masked = name ? text.split(name).join(mask) : text;
  text = masked.replace(/([.!?]\s+)(\p{Ll})/gu, (match, boundary, letter) => boundary + letter.toUpperCase());
  if (name) text = text.split(mask).join(name);
  if (text.length > MAX_LENGTH) text = `${text.slice(0, MAX_LENGTH - 1).trimEnd()}…`;
  return text;
}

module.exports = { composeInterrupt, messagesWord, requestsWord, cleanName, makeRandom, MAX_LENGTH };
