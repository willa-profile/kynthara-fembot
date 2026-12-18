'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { explainLoginError } = require('../src/index');
const { sendReply, handleMessage } = require('../src/bot');
const { getAllowedChannelIds } = require('../src/config/settings');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator, createSeededRandom } = require('../src/generator');
const { CooldownStore } = require('../src/utils/limits');

const FAKE_TOKEN = 'FAKE_TOKEN_SENTINEL_DO_NOT_PRINT';
const TEST_CHANNEL = '123456789012345678';
const logger = { info() {}, warn() {}, error() {}, debug() {} };

function makeMessage({ content = 'фем привет', channelId = TEST_CHANNEL, replyImpl } = {}) {
  const calls = { replies: [] };
  const message = {
    content,
    author: { id: 'user-1', bot: false, username: 'Tester' },
    member: { displayName: 'Tester' },
    system: false,
    webhookId: null,
    inGuild: () => true,
    type: 0,
    channelId,
    channel: { async sendTyping() {} },
    async reply(payload) {
      calls.replies.push(payload);
      if (replyImpl) return replyImpl();
      return {};
    },
  };
  return { message, calls };
}

test('test mode maps only the configured test channel as allowed', () => {
  const allowed = getAllowedChannelIds({
    mode: 'test',
    testChannelId: TEST_CHANNEL,
    allowedChannelIds: ['999999999999999999'],
  });

  assert.deepEqual([...allowed], [TEST_CHANNEL]);
});

test('a message in another channel is ignored in test mode', async () => {
  const settings = { replyDelayMin: 0, replyDelayMax: 0, userCooldownMs: 0, channelCooldownMs: 0 };
  const allowed = getAllowedChannelIds({
    mode: 'test',
    testChannelId: TEST_CHANNEL,
    allowedChannelIds: [],
  });
  const context = {
    settings,
    generator: new FembotGenerator({ rng: createSeededRandom(5) }),
    cooldowns: new CooldownStore(),
    allowedChannels: allowed,
    logger,
  };

  const outside = makeMessage({ channelId: '999999999999999999' });
  await handleMessage(outside.message, context);
  assert.equal(outside.calls.replies.length, 0);

  const inside = makeMessage();
  await handleMessage(inside.message, context);
  assert.equal(inside.calls.replies.length, 1);
});

test('login errors are explained without revealing the token', () => {
  const cases = [
    [
      Object.assign(new Error(`Invalid token ${FAKE_TOKEN}`), { name: 'TokenInvalid' }),
      /Discord rejected DISCORD_TOKEN/,
    ],
    [
      Object.assign(new Error('Used disallowed intents'), { code: 4014 }),
      /Message Content Intent/,
    ],
    [
      new Error('fetch failed: ENOTFOUND discord.com'),
      /Could not reach Discord/,
    ],
    [
      new Error('Unknown failure'),
      /Discord login failed/,
    ],
  ];

  for (const [error, expected] of cases) {
    const explanation = explainLoginError(error, FAKE_TOKEN);
    assert.match(explanation, expected);
    assert.doesNotMatch(explanation, new RegExp(FAKE_TOKEN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('missing channel permissions are logged, not converted into a crash', async () => {
  const warnings = [];
  const warnLogger = {
    info() {},
    warn(message) { warnings.push(String(message)); },
    error() {},
    debug() {},
  };
  const { message, calls } = makeMessage({
    replyImpl: () => {
      const error = new Error('Missing Access');
      error.code = '50013';
      throw error;
    },
  });

  const result = await sendReply(message, 'ответ', warnLogger);

  assert.equal(result, null);
  assert.equal(calls.replies.length, 1);
  assert.ok(warnings.some((text) => /Missing permissions/.test(text)));
});

test('an AI fallback is visible in the engine status and never claims generation', async () => {
  let chatCalls = 0;
  const client = {
    async check() { return { ok: false, error: 'Ollama unavailable', models: [] }; },
    async chat() { chatCalls += 1; throw new Error('must not be called'); },
  };
  const engine = new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(13) }),
    settings: { aiEnabled: true, ollamaModel: 'qwen2.5:1.5b', knowledgeEnabled: false, truthCheckEnabled: false },
    logger,
    client,
  });

  const reply = await engine.generate({
    text: 'кто такой бобби фишер?',
    authorName: 'Алекс',
    authorId: '1',
    channelId: 'visible-fallback',
    now: new Date(2026, 10, 26, 12, 0, 0),
  });

  assert.match(reply, /не смог сформировать|не стану выдумывать/i);
  assert.equal(chatCalls, 0);
  assert.equal(engine.getModelStatus().lastUsedModel, null);
});

test('a deleted source message is reported without a token or stack trace', async () => {
  const warnings = [];
  const warnLogger = {
    info() {},
    warn(message) { warnings.push(String(message)); },
    error() {},
    debug() {},
  };
  const { message } = makeMessage({
    replyImpl: () => {
      const error = new Error('Unknown Message');
      error.code = '10008';
      throw error;
    },
  });

  assert.equal(await sendReply(message, 'ответ', warnLogger), null);
  assert.ok(warnings.some((text) => /deleted before the reply/.test(text)));
});
