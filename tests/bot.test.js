'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { handleMessage, reportChannelConfiguration, stripTrigger } = require('../src/bot');
const { FembotGenerator, createSeededRandom } = require('../src/generator');
const { CooldownStore } = require('../src/utils/limits');

const silentLogger = {
  error() {},
  warn() {},
  info() {},
  debug() {},
};

const fastSettings = {
  replyDelayMin: 0,
  replyDelayMax: 0,
  userCooldownMs: 0,
  channelCooldownMs: 0,
};

function makeMessage(overrides = {}) {
  const calls = { replies: [], typing: 0 };

  const message = {
    author: { id: 'user-1', bot: false, username: 'Tester' },
    member: { displayName: 'Tester' },
    system: false,
    webhookId: null,
    inGuild: () => true,
    type: 0, // MessageType.Default
    channelId: 'channel-1',
    content: 'фем привет',
    channel: {
      async sendTyping() {
        calls.typing += 1;
      },
    },
    async reply(payload) {
      calls.replies.push(payload);
      return {};
    },
    ...overrides,
  };

  return { message, calls };
}

function context({ allowed = ['channel-1'], settings = fastSettings } = {}) {
  return {
    settings,
    generator: new FembotGenerator({ rng: createSeededRandom(77) }),
    cooldowns: new CooldownStore(),
    allowedChannels: allowed === null ? null : new Set(allowed),
    logger: silentLogger,
  };
}

test('replies to a message that contains the trigger word', async () => {
  const { message, calls } = makeMessage();

  await handleMessage(message, context());

  assert.equal(calls.replies.length, 1);
  assert.equal(calls.typing, 1);
  assert.equal(typeof calls.replies[0].content, 'string');
  assert.ok(calls.replies[0].content.length > 0);
  assert.deepEqual(calls.replies[0].allowedMentions, { parse: [], repliedUser: false });
});

test('ignores messages without the standalone trigger word', async () => {
  const cases = ['привет', 'как дела?', 'феминизм', 'фембой', 'фемчик'];

  for (const content of cases) {
    const { message, calls } = makeMessage({ content });
    await handleMessage(message, context());
    assert.equal(calls.replies.length, 0, content);
  }
});

test('strips the trigger word before generating a reply', async () => {
  const seen = [];
  const engine = {
    async generate({ text }) {
      seen.push(text);
      return 'ок';
    },
  };

  for (const [content, expected] of [
    ['фем, как дела?', 'как дела?'],
    ['ФЕМ привет!', 'привет!'],
    ['фем,привет', 'привет'],
    ['фем', 'привет'],
    ['слушай, фем, что думаешь?', 'слушай, что думаешь?'],
  ]) {
    const { message } = makeMessage({ content });
    await handleMessage(message, { ...context(), engine });
    assert.equal(seen.at(-1), expected, content);
  }
});

test('trigger detection ignores trigger-like substrings', () => {
  assert.equal(stripTrigger('фем'), 'привет');
  assert.equal(stripTrigger('ФЕМ, привет!'), 'привет!');
  assert.equal(stripTrigger('феминизм'), null);
  assert.equal(stripTrigger('фембой'), null);
  assert.equal(stripTrigger('фемчик'), null);
  assert.equal(stripTrigger(''), null);
});

test('ignores bots, webhooks, DMs, system messages and empty messages', async () => {
  const cases = [
    { author: { id: 'bot-1', bot: true, username: 'Bot' } },
    { webhookId: 'webhook-1' },
    { inGuild: () => false },
    { system: true },
    { content: '   ' },
  ];

  for (const overrides of cases) {
    const { message, calls } = makeMessage(overrides);
    await handleMessage(message, context());
    assert.equal(calls.replies.length, 0, JSON.stringify(overrides));
  }
});

test('ignores messages outside the allowlist', async () => {
  const { message, calls } = makeMessage({ channelId: 'other-channel' });

  await handleMessage(message, context({ allowed: ['channel-1'] }));

  assert.equal(calls.replies.length, 0);
});

test('respects the user cooldown', async () => {
  const shared = context({
    settings: { ...fastSettings, userCooldownMs: 60_000, channelCooldownMs: 0 },
  });
  const { message, calls } = makeMessage();

  await handleMessage(message, shared);
  await handleMessage(message, shared);

  assert.equal(calls.replies.length, 1);
});

test('works in all mode when allowedChannels is null', async () => {
  const { message, calls } = makeMessage({ channelId: 'any-channel' });

  await handleMessage(message, context({ allowed: null }));

  assert.equal(calls.replies.length, 1);
});

test('reports a server ID used instead of a channel ID', () => {
  const logs = [];
  const logger = {
    error: (message) => logs.push(['error', message]),
    info: (message) => logs.push(['info', message]),
    warn() {},
    debug() {},
  };
  const client = {
    channels: {
      cache: new Map([
        ['channel-1', { id: 'channel-1', name: 'test-channel', guild: {}, isTextBased: () => true }],
      ]),
    },
  };

  reportChannelConfiguration(
    client,
    { mode: 'test', testChannelId: 'guild-1', allowedChannelIds: [] },
    logger,
  );

  assert.ok(logs.some(([level, message]) => level === 'error' && message.includes('not a channel visible')));
  assert.ok(logs.some(([level, message]) => level === 'info' && message.includes('#test-channel (channel-1)')));
});

test('does not report missing channels when the configured channel exists', () => {
  let calls = 0;
  const logger = {
    error: () => { calls += 1; },
    info: () => { calls += 1; },
    warn() {},
    debug() {},
  };
  const client = {
    channels: {
      cache: new Map([
        ['channel-1', { id: 'channel-1', name: 'test-channel', guild: {}, isTextBased: () => true }],
      ]),
    },
  };

  reportChannelConfiguration(
    client,
    { mode: 'allowlist', testChannelId: '', allowedChannelIds: ['channel-1'] },
    logger,
  );

  assert.equal(calls, 0);
});

test('duplicate Discord event IDs do not generate or send twice, in-flight or completed', async () => {
  const ctx = context();
  let finish, started;
  const running = new Promise((resolve) => { started = resolve; });
  let generations = 0;
  ctx.engine = { generate: async () => { generations++; started(); return new Promise((resolve) => { finish = resolve; }); } };
  const { message, calls } = makeMessage({ id: 'same-discord-id' });
  const first = handleMessage(message, ctx);
  await running;
  await handleMessage({ ...message }, ctx);
  assert.equal(generations, 1);
  finish('Готовый ответ.');
  await first;
  await handleMessage({ ...message }, ctx);
  assert.equal(calls.replies.length, 1);
  assert.equal(generations, 1);
  await handleMessage({ ...message, id: 'another-event' }, { ...ctx, engine: { generate: async () => 'Следующий ответ.' } });
  assert.equal(calls.replies.length, 2);
});

test('failed send or generation does not replay same event, distinct requests still work', async () => {
  const ctx = context();
  let calls = 0;
  ctx.engine = { generate: async () => { calls++; throw new Error('SECRET'); } };
  const { message } = makeMessage({ id: 'failed-event' });
  await handleMessage(message, ctx);
  await handleMessage(message, ctx);
  assert.equal(calls, 1);
  const next = makeMessage({ id: 'next-event' });
  ctx.engine = { generate: async () => 'Восстановился.' };
  await handleMessage(next.message, ctx);
  assert.equal(next.calls.replies.length, 1);
});
