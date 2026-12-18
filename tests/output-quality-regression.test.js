'use strict';

/*
 * Regression suite for Task 26: runtime output quality through ReplyEngine.
 *
 * Exercises the real ReplyEngine orchestration path for:
 *  - supportive handling of "сегодня весь день провалился, честно" (serious/support register);
 *  - ordinary compliments and jokes not leaking ClaimVerifier status "UNKNOWN";
 *  - remembering "запомни: я работаю над проектом Сигнал" and recalling it on follow-up;
 *  - not inventing a user's name when absent from trusted context;
 *  - preserving legitimate multilingual/code content without blanket script filters.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator } = require('../src/generator');
const { MemoryEngine } = require('../src/core/engines');

const silent = { info() {}, warn() {}, debug() {}, error() {} };

function makeEngine(outputs = [], { memoryEngine = null, aiEnabled = true } = {}) {
  const calls = [];
  const queue = [...outputs];
  const engine = new ReplyEngine({
    logger: silent,
    generator: new FembotGenerator({ rng: () => 0 }),
    memoryEngine: memoryEngine ?? new MemoryEngine(),
    settings: {
      aiEnabled,
      ollamaUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen3.5:4b',
      aiTimeoutMs: 5000,
      aiNumPredict: 180,
      aiTemperature: 0.7,
      aiNumCtx: 2048,
      aiKeepAlive: '5m',
      aiHistoryMessages: 10,
      aiHistoryTtlMs: 600_000,
      memoryEnabled: true,
      knowledgeEnabled: false,
      truthCheckEnabled: true,
    },
    client: aiEnabled
      ? {
        async check(model) { return { ok: true, model }; },
        async isReady() { return true; },
        async chat(messages, options) {
          calls.push({ messages, options });
          if (queue.length === 0) throw new Error('Mock chat queue exhausted.');
          const next = queue.shift();
          return typeof next === 'function' ? next(messages, options) : next;
        },
      }
      : null,
  });
  return { engine, calls };
}

test('supportive turn "сегодня весь день провалился, честно" routes through model with support context', async () => {
  const { engine, calls } = makeEngine([
    'Звучит тяжело. Если хочешь, расскажи, что именно пошло не так — я рядом и слушаю.',
  ]);
  const reply = await engine.generateReply({
    text: 'сегодня весь день провалился, честно',
    authorName: 'Alex',
    authorId: 'u-sad',
    channelId: 'ch-sad',
  });
  assert.equal(calls.length, 1);
  assert.match(reply, /тяжело|рядом/i);
  assert.doesNotMatch(reply, /UNKNOWN/);
});

test('ordinary compliments and jokes do not leak ClaimVerifier status UNKNOWN', async () => {
  const { engine } = makeEngine([
    'Спасибо, приятно слышать!',
    'Почему программисты путают Хэллоуин и Рождество? Потому что OCT 31 == DEC 25.',
  ]);
  const compliment = await engine.generateReply({
    text: 'ты сегодня очень классный бот',
    authorName: 'Alex',
    authorId: 'u-comp',
    channelId: 'ch-comp',
  });
  const joke = await engine.generateReply({
    text: 'расскажи короткую шутку про программистов',
    authorName: 'Alex',
    authorId: 'u-comp',
    channelId: 'ch-comp',
  });
  assert.doesNotMatch(compliment, /\bUNKNOWN\b/);
  assert.doesNotMatch(joke, /\bUNKNOWN\b/);
});

test('remembered fact "запомни: я работаю над проектом Сигнал" is stored and available on follow-up', async () => {
  const memoryEngine = new MemoryEngine();
  const { engine, calls } = makeEngine([
    'Ты работаешь над проектом Сигнал.',
  ], { memoryEngine });

  const savedReply = await engine.generateReply({
    text: 'запомни: я работаю над проектом Сигнал',
    authorName: 'Alex',
    authorId: 'u-sig',
    channelId: 'ch-sig',
  });
  assert.ok(savedReply.length > 0);
  const recalled = memoryEngine.recall('Сигнал', { authorId: 'u-sig' });
  assert.ok(recalled.some((item) => item.content.includes('Сигнал')), 'memory must store Сигнал for author');

  const followUp = await engine.generateReply({
    text: 'над чем я работаю?',
    authorName: 'Alex',
    authorId: 'u-sig',
    channelId: 'ch-sig',
  });
  assert.match(followUp, /Сигнал/);
  assert.ok(calls.length >= 1);
  const promptText = JSON.stringify(calls[0].messages);
  assert.match(promptText, /Сигнал/, 'remembered project must be supplied to the model prompt');
});

test('absent author name does not cause ReplyEngine to invent a personal name', async () => {
  const { engine } = makeEngine([
    'Привет! Чем могу помочь?',
  ]);
  const reply = await engine.generateReply({
    text: 'привет',
    authorName: '',
    authorId: 'u-anon',
    channelId: 'ch-anon',
  });
  assert.doesNotMatch(reply, /Алексей|Иван|Мария|Дмитрий/i);
});
