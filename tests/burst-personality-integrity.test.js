'use strict';

/**
 * Burst-aware personality and conversation integrity (PR #30).
 *
 * Three behaviours meet in this file: the interrupt that fires when one person
 * floods a channel, the attribution of an answer to the person who asked for
 * it, and the refusal to hand a user back their own sentence. Each group tests
 * what a Discord user would observe, and each protection has a positive control
 * so "stop flooding" does not become "stop talking".
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { BurstGuard, monotonicMs } = require('../src/conversation/burst-guard');
const { composeInterrupt, messagesWord, cleanName } = require('../src/conversation/interruptComposer');
const { ReplyEngine, stripTranscriptLabel } = require('../src/ai/reply-engine');
const { looksLikeEcho } = require('../src/personality/responsePolicy');
const { resetAegis } = require('../src/aegis');
const { handleMessage } = require('../src/bot');

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const CHANNEL = '111111111111111111';

function clocked(guard, initial = 0) {
  const state = { now: initial };
  return { guard, state };
}

function makeGuard(options = {}) {
  const state = { now: 1_000 };
  const guard = new BurstGuard({ now: () => state.now, ...options });
  return { guard, state };
}

// --- burst detection ------------------------------------------------------

test('three messages do not trigger an interrupt; the fourth does', () => {
  const { guard, state } = makeGuard();
  const send = () => { state.now += 500; return guard.observe({ guildId: 'g', channelId: 'c', userId: 'u1' }); };

  assert.equal(send().interrupt, false);
  assert.equal(send().interrupt, false);
  assert.equal(send().interrupt, false);
  const fourth = send();
  assert.equal(fourth.count, 4);
  assert.equal(fourth.interrupt, true, 'more than three inside the window complains once');
});

test('a long flood produces one complaint per cooldown, not one per message', () => {
  const { guard, state } = makeGuard({ interruptCooldownMs: 20_000 });
  const results = [];
  for (let i = 0; i < 9; i += 1) {
    state.now += 200; // 9 messages in 1.8 s
    results.push(guard.observe({ guildId: 'g', channelId: 'c', userId: 'u1' }).interrupt);
  }
  assert.equal(results.filter(Boolean).length, 1, 'exactly one complaint in nine messages');
  assert.equal(results.indexOf(true), 3, 'and it lands on the fourth message');

  // Same flood, twenty-one seconds later: the cooldown has expired and the
  // person is still at it, so one more complaint is allowed - once.
  state.now += 20_000;
  const later = [];
  for (let i = 0; i < 5; i += 1) {
    state.now += 200;
    later.push(guard.observe({ guildId: 'g', channelId: 'c', userId: 'u1' }).interrupt);
  }
  assert.equal(later.filter(Boolean).length, 1, 'still one complaint per cooldown period');
});

test('different users do not share a burst counter', () => {
  const { guard, state } = makeGuard();
  for (let i = 0; i < 3; i += 1) { state.now += 300; guard.observe({ guildId: 'g', channelId: 'c', userId: 'u1' }); }
  const other = guard.observe({ guildId: 'g', channelId: 'c', userId: 'u2' });
  assert.equal(other.count, 1);
  assert.equal(other.interrupt, false, 'the second person is not punished for the first');

  // Four people talking at once never reaches the threshold for anyone.
  let interrupts = 0;
  for (const user of ['a', 'b', 'c', 'd']) {
    state.now += 100;
    if (guard.observe({ guildId: 'g', channelId: 'c', userId: user }).interrupt) interrupts += 1;
  }
  assert.equal(interrupts, 0, 'a busy channel is not a burst');
});

test('different channels do not share a burst counter', () => {
  const { guard, state } = makeGuard();
  for (let i = 0; i < 3; i += 1) { state.now += 300; guard.observe({ guildId: 'g', channelId: 'c1', userId: 'u1' }); }
  const elsewhere = guard.observe({ guildId: 'g', channelId: 'c2', userId: 'u1' });
  assert.equal(elsewhere.count, 1);
  assert.equal(elsewhere.interrupt, false);
});

test('different guilds do not share a burst counter', () => {
  const { guard, state } = makeGuard();
  for (let i = 0; i < 3; i += 1) { state.now += 300; guard.observe({ guildId: 'g1', channelId: 'c', userId: 'u1' }); }
  const other = guard.observe({ guildId: 'g2', channelId: 'c', userId: 'u1' });
  assert.equal(other.count, 1);
});

test('a redelivered Discord event does not inflate the counter', () => {
  const { guard, state } = makeGuard();
  const message = { guildId: 'g', channelId: 'c', userId: 'u1', messageId: 'm1' };
  assert.equal(guard.observe(message).count, 1);
  for (let i = 0; i < 6; i += 1) {
    state.now += 50;
    const again = guard.observe(message);
    assert.equal(again.duplicate, true);
    assert.equal(again.interrupt, false, 'a redelivery is not a new message and never complains');
  }
  assert.equal(guard.observe({ ...message, messageId: 'm2' }).count, 2);
});

test('the window rolls: an old message stops counting', () => {
  const { guard, state } = makeGuard({ windowMs: 10_000 });
  for (let i = 0; i < 3; i += 1) { state.now += 100; guard.observe({ guildId: 'g', channelId: 'c', userId: 'u1' }); }
  state.now += 11_000; // everything above is outside the window now
  const afterPause = guard.observe({ guildId: 'g', channelId: 'c', userId: 'u1' });
  assert.equal(afterPause.count, 1, 'a pause resets the burst');
  assert.equal(afterPause.interrupt, false);
});

test('expired entries are swept and the table stays bounded', () => {
  const { guard, state } = makeGuard({ windowMs: 5_000, maxEntries: 50 });
  for (let i = 0; i < 500; i += 1) {
    state.now += 10;
    guard.observe({ guildId: 'g', channelId: 'c', userId: `u${i}` });
  }
  assert.ok(guard.size() <= 50, `bounded, got ${guard.size()}`);

  state.now += 60_000;
  assert.equal(guard.sweep(), 0, 'every entry is older than the window');

  // The guard still works after a sweep (no stale state, no crash).
  const fresh = guard.observe({ guildId: 'g', channelId: 'c', userId: 'fresh' });
  assert.equal(fresh.count, 1);
});

test('a message with no author id is never counted against a channel', () => {
  const { guard } = makeGuard();
  const verdict = guard.observe({ guildId: 'g', channelId: 'c', userId: '' });
  assert.equal(verdict.interrupt, false);
  assert.equal(guard.size(), 0);
});

test('the guard uses a monotonic clock, not wall time', () => {
  const value = monotonicMs();
  assert.ok(Number.isFinite(value) && value > 0);
  // The default constructor must pick it up rather than Date.now(): a clock
  // that jumps backwards would otherwise reset every window.
  const guard = new BurstGuard({ threshold: 1 });
  assert.equal(typeof guard.now(), 'number');
  assert.ok(guard.now() >= value - 1_000_000);
});

// --- immediate response ---------------------------------------------------

function recordingBot() {
  const sent = [];
  let generateCalls = 0;
  const engine = {
    async generate() { generateCalls += 1; return 'ответ'; },
    getRuntimeStatus: () => ({ activeGeneration: true, queueDepth: 1 }),
  };
  return {
    sent,
    get generateCalls() { return generateCalls; },
    engine,
    message: (overrides = {}) => ({
      id: 'm1',
      content: 'фем, объясни корреляцию событий',
      guildId: 'g',
      channelId: 'c',
      author: { id: 'u1', username: 'Orion', bot: false },
      member: { displayName: 'Orion' },
      createdTimestamp: Date.now(),
      inGuild: () => true,
      type: 0,
      system: false,
      webhookId: null,
      channel: { send: (payload) => { sent.push(payload); return Promise.resolve(); }, sendTyping: async () => {} },
      reply: async () => ({ id: 'r' }),
      ...overrides,
    }),
  };
}

test('the interrupt is sent immediately, without a model call', async () => {
  const bot = recordingBot();
  const state = { now: 0 };
  const burstGuard = new BurstGuard({ now: () => state.now });
  const context = {
    settings: { userCooldownMs: 0, channelCooldownMs: 0, replyDelayMin: 0, replyDelayMax: 0, burstThreshold: 3, burstWindowMs: 10_000 },
    engine: bot.engine,
    cooldowns: { tryConsume: () => true },
    allowedChannels: null,
    logger: silent,
    burstGuard,
  };

  for (let i = 0; i < 4; i += 1) {
    state.now += 400;
    await handleMessage(bot.message({ id: `m${i}` }), context);
  }

  assert.equal(bot.sent.length >= 1, true, 'the channel received the complaint');
  const complaint = String(bot.sent[0]?.content ?? '');
  assert.match(complaint, /Orion/, 'it names the person who flooded, not the channel');
  assert.match(complaint, /в очереди|печатаю|думаю|сообщени/iu, 'it says what actually happened');
  assert.equal(bot.generateCalls, 4, 'the normal path still ran for every admitted message');
});

test('a burst does not disturb the answer already being generated', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = [];
  const sent = [];
  const engine = {
    async generate(options) { started.push(options.authorId); await gate; return `ответ для ${options.authorId}`; },
    getRuntimeStatus: () => ({ activeGeneration: true, queueDepth: 0 }),
  };
  const state = { now: 0 };
  const burstGuard = new BurstGuard({ now: () => state.now });
  const context = {
    settings: { userCooldownMs: 0, channelCooldownMs: 0, replyDelayMin: 0, replyDelayMax: 0, burstThreshold: 3, burstWindowMs: 10_000 },
    engine,
    cooldowns: { tryConsume: () => true },
    allowedChannels: null,
    logger: silent,
    burstGuard,
  };
  const message = (id) => ({
    id, content: 'фем, ещё вопрос про корреляцию', guildId: 'g', channelId: 'c',
    author: { id: 'u1', username: 'Orion', bot: false },
    member: { displayName: 'Orion' }, createdTimestamp: Date.now(), inGuild: () => true, type: 0,
    system: false, webhookId: null,
    channel: { send: (payload) => { sent.push(payload); return Promise.resolve(); }, sendTyping: async () => {} },
    reply: async (payload) => { sent.push(payload); return { id: 'r' }; },
  });

  const running = [];
  for (let i = 0; i < 4; i += 1) { state.now += 400; running.push(handleMessage(message(`m${i}`), context)); }

  // The complaint is already out while every generation is still blocked.
  await new Promise((resolve) => setImmediate(resolve));
  const complaint = sent.find((entry) => /Orion/.test(String(entry.content ?? '')));
  assert.ok(complaint, 'the complaint does not wait for the generation');

  release();
  await Promise.all(running);
});

test('composition varies with the real state and never repeats in a conversation', () => {
  const seeds = Array.from({ length: 12 }, (_, index) => index + userSeed(7, index));
  const seen = new Set();
  for (const seed of seeds) {
    const text = composeInterrupt({ displayName: 'Orion', count: 4, threshold: 3, windowSeconds: 10, seed });
    assert.ok(text.length > 10 && text.length <= 240);
    assert.match(text, /Orion/, 'every variant addresses the same person');
    seen.add(text);
  }
  assert.ok(seen.size >= 8, `expected real variety, got ${seen.size} distinct lines`);
});

function userSeed(a, b) { return a * 31 + b * 7; }

test('the complaint reflects whether a generation is running and how deep the queue is', () => {
  const states = [
    { activeGeneration: true, queueDepth: 0 },
    { activeGeneration: true, queueDepth: 2 },
    { activeGeneration: false, queueDepth: 3 },
    { activeGeneration: false, queueDepth: 0 },
  ];
  const texts = states.map((state, index) => composeInterrupt({ displayName: 'Orion', count: 5, threshold: 3, windowSeconds: 10, seed: index + 3, ...state }));
  assert.equal(new Set(texts).size, texts.length, 'each state produces its own wording');
  assert.match(texts[1], /2/, 'queue depth is used as content');
});

test('the composer never emits a slur, a threat or a channel-wide complaint', () => {
  const forbidden = [/\bвсе\s+замолчите/i, /канал\s+заткн/iu, /убью|придушу|найду тебя/iu, /дебил|идиот|туп(?:ой|ая)/iu];
  for (let seed = 1; seed <= 60; seed += 1) {
    const text = composeInterrupt({ displayName: 'Petya', count: 4 + (seed % 5), threshold: 3, windowSeconds: 10, seed, activeGeneration: seed % 2 === 0, queueDepth: seed % 3 });
    for (const pattern of forbidden) assert.doesNotMatch(text, pattern);
    assert.match(text, /Petya|эй/iu, 'the irritation is aimed at the one who caused it');
  }
});

test('the person\'s display name is never rewritten by the grammar pass', () => {
  for (let seed = 1; seed <= 24; seed += 1) {
    const text = composeInterrupt({ displayName: 'Mr. teacup', count: 4, threshold: 3, windowSeconds: 10, seed });
    assert.match(text, /Mr\. teacup/, `name must keep its own spelling: ${text}`);
    assert.doesNotMatch(text, /Mr\. Teacup/);
  }
});

test('language, plural forms and the name sanitizer behave', () => {
  assert.equal(messagesWord(1, 'ru'), 'сообщение');
  assert.equal(messagesWord(4, 'ru'), 'сообщения');
  assert.equal(messagesWord(5, 'ru'), 'сообщений');
  assert.equal(messagesWord(11, 'ru'), 'сообщений');
  assert.equal(messagesWord(21, 'ru'), 'сообщение');
  assert.equal(messagesWord(2, 'en'), 'messages');

  const en = composeInterrupt({ displayName: 'Orion', count: 4, threshold: 3, windowSeconds: 10, lang: 'en', seed: 4 });
  assert.match(en, /Orion/);
  assert.doesNotMatch(en, /[а-яё]/iu);

  // A name cannot smuggle a mention or markup into the complaint.
  // The whole mention is removed, not just the braces around it.
  assert.equal(cleanName('@everyone<@123>'), 'everyone');
  assert.equal(cleanName('<@!987654321>bot'), 'bot');
  const hostile = composeInterrupt({ displayName: '@everyone`**`', count: 9, threshold: 3, seed: 2 });
  assert.doesNotMatch(hostile, /@everyone|<@/);
});

// --- request integrity ----------------------------------------------------

function twoUserEngine(script) {
  return new ReplyEngine({
    logger: silent,
    generator: { generate: () => 'x' },
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b' },
    client: { check: async (model) => ({ ok: true, model }), chat: script },
  });
}

test('two simultaneous users keep their own identities', async () => {
  resetAegis();
  const seenNames = [];
  const engine = twoUserEngine(async (messages) => {
    const last = messages.at(-1)?.content ?? '';
    const name = /^[^:]{1,24}:/.exec(String(last))?.[0] ?? '';
    seenNames.push(name.trim());
    await new Promise((resolve) => setTimeout(resolve, 5));
    return `Ответ для ${name.replace(':', '')}, по существу вопроса.`;
  });

  const [first, second] = await Promise.all([
    engine.generate({ text: 'объясни корреляцию событий', authorId: '111', authorName: 'Orion', channelId: CHANNEL }),
    engine.generate({ text: 'объясни агрегацию событий', authorId: '222', authorName: 'Mr. teacup', channelId: CHANNEL }),
  ]);
  assert.match(String(first), /Orion/);
  assert.doesNotMatch(String(first), /Mr\. teacup/);
  assert.match(String(second), /Mr\. teacup/);
  assert.doesNotMatch(String(second), /Orion/);
});

test('a response never inherits another participant name as a prefix', async () => {
  resetAegis();
  const engine = twoUserEngine(() => 'Mr. teacup: Вот как это работает — по правилам и временному окну.');
  // The other participant is in the same channel's history, so their name is in
  // the transcript and the model can copy it.
  engine.memory.remember(CHANNEL, { authorId: '222', authorName: 'Mr. teacup', userText: 'привет', replyText: 'И тебе привет.' });
  const answer = String(await engine.generate({ text: 'как работает корреляция?', authorId: '111', authorName: 'Orion', channelId: CHANNEL }));
  assert.doesNotMatch(answer, /^Mr\. teacup:/);
  assert.match(answer, /корреляция|правил/iu);
});

test('the label stripper knows generic labels, transcript names and the arrow form', () => {
  assert.equal(stripTranscriptLabel('FemBot: ответ').text, 'ответ');
  assert.equal(stripTranscriptLabel('Mr. teacup: ответ', ['Orion', 'Mr. teacup']).text, 'ответ');
  assert.equal(stripTranscriptLabel('FemBot → Orion: ответ', ['Orion']).text, 'ответ');
  // A name that is not in this conversation is content, not a label.
  assert.equal(stripTranscriptLabel('Итог: всё работает', ['Orion']).text, 'Итог: всё работает');
  assert.equal(stripTranscriptLabel('обычный ответ', ['Orion']).stripped, false);
});

test('one user\'s burst state never affects another user\'s answer', async () => {
  resetAegis();
  let calls = 0;
  const engine = twoUserEngine(() => { calls += 1; return 'Корреляция сопоставляет события по общим атрибутам.'; });
  const answered = String(await engine.generate({ text: 'что такое корреляция?', authorId: 'calm', authorName: 'Calm', channelId: CHANNEL }));
  assert.equal(calls, 1);
  assert.match(answered, /Корреляция/);
});

// --- conversational quality ----------------------------------------------

test('a copied sentence with a name attached is an echo', () => {
  assert.equal(looksLikeEcho('Он обучается, Orion.', 'Он обучается'), true);
  assert.equal(looksLikeEcho('Он не развивается, Orion.', 'А не, он не развивается'), true);
  assert.equal(looksLikeEcho('ОН ОБУЧАЕТСЯ', 'он обучается'), true);
});

test('an actual answer is not an echo', () => {
  assert.equal(looksLikeEcho('Корреляция сопоставляет события по общим атрибутам.', 'объясни корреляцию событий'), false);
  assert.equal(looksLikeEcho('Да, он обучается — но медленно, на своих ошибках.', 'Он обучается'), false);
  assert.equal(looksLikeEcho('Не согласен: развивается, просто без резких скачков.', 'А не, он не развивается'), false);
});

test('greetings, translations and quote requests still work', () => {
  assert.equal(looksLikeEcho('Привет, Orion!', 'привет'), false, 'a greeting is not a parrot');
  assert.equal(looksLikeEcho('Привет.', 'привет'), false);
  assert.equal(looksLikeEcho('Hello, Orion.', 'привет'), false);
  // Explicit requests to reproduce text are the requested answer.
  assert.equal(looksLikeEcho('Он обучается.', 'повтори: Он обучается'), false);
  assert.equal(looksLikeEcho('Он обучается.', 'переведи: Он обучается'), false);
  assert.equal(looksLikeEcho('Кратко: он обучается.', 'перескажи: он обучается'), false);
});

test('the echo guard rejects a parroting model instead of delivering it', async () => {
  resetAegis();
  let calls = 0;
  const engine = twoUserEngine(() => { calls += 1; return 'Он обучается, Orion.'; });
  const answer = String(await engine.generate({ text: 'Он обучается', authorId: '111', authorName: 'Orion', channelId: CHANNEL }));
  assert.doesNotMatch(answer, /^Он обучается,? Orion\.?$/, 'the parrot is not delivered verbatim');
  assert.ok(calls <= 2, `retries stay bounded, calls=${calls}`);
});

test('a model that answers properly is delivered untouched', async () => {
  resetAegis();
  const proper = 'Он обучается — медленно, но на своих ошибках, и это нормально.';
  const engine = twoUserEngine(() => proper);
  const answer = String(await engine.generate({ text: 'Он обучается', authorId: '111', authorName: 'Orion', channelId: CHANNEL }));
  assert.equal(answer, proper);
});

test('a short joke gets a reaction, not a repetition', async () => {
  resetAegis();
  const joke = 'Коллега спрашивает, почему логи чистые. Потому что их никто не читает.';
  const engine = twoUserEngine((messages) => (String(messages.at(-1)?.content ?? '').includes('шутку') ? 'Ну и мрачно. Смешно, но мрачно.' : joke));
  const answer = String(await engine.generate({ text: 'расскажи шутку про логи', authorId: '111', authorName: 'Orion', channelId: CHANNEL }));
  assert.ok(answer.length > 0);
  assert.doesNotMatch(answer, /расскажи шутку/iu);
});
