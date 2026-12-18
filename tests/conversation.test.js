'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { FembotGenerator, createSeededRandom } = require('../src/generator');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { ConversationMemory, formatUserMessage } = require('../src/ai/conversation');

const NOW = new Date(2026, 10, 9, 14, 35, 0);

const SETTINGS = {
  aiEnabled: true,
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen2.5:1.5b',
  aiTimeoutMs: 5000,
  aiNumPredict: 120,
  aiTemperature: 0.7,
  aiNumCtx: 4096,
  aiMaxChars: 300,
  aiHistoryMessages: 4,
  aiHistoryTtlMs: 30 * 60 * 1000,
  aiKeepAlive: '10m',
};

function makeLogger() {
  return { error() {}, warn() {}, info() {}, debug() {} };
}

function makeClient() {
  const calls = [];
  return {
    calls,
    async check(model) {
      return { ok: true, model, models: [model] };
    },
    async chat(messages) {
      calls.push(messages);
      return `Это ответ на сообщение номер ${calls.length}. Держи короткий ответ.`;
    },
  };
}

function makeEngine(client) {
  return new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(41) }),
    settings: SETTINGS,
    logger: makeLogger(),
    client,
  });
}

test('production history retains public dialogue between Discord participants', async () => {
  const client = makeClient();
  const engine = makeEngine(client);

  await engine.generate({
    text: 'расскажи про пиццу',
    authorName: 'Алекс',
    authorId: '111111111111111111',
    channelId: 'shared-channel',
    now: NOW,
  });

  await engine.generate({
    text: 'а что насчёт суши?',
    authorName: 'Мария',
    authorId: '222222222222222222',
    channelId: 'shared-channel',
    now: NOW,
  });

  const second = client.calls[1];
  const historyUsers = second.filter((message) => message.role === 'user');

  assert.ok(historyUsers.some((message) => message.content.includes('Алекс')));
  assert.ok(historyUsers.some((message) => message.content.includes('Мария')));

  const current = second.at(-1);
  assert.match(current.content, /Мария/);
  // Participants stay distinguishable, but the numeric Discord ID must never
  // be written into the transcript the model reads.
  assert.doesNotMatch(current.content, /222222/);
  assert.doesNotMatch(current.content, /111111/);
  for (const message of second) assert.doesNotMatch(message.content, /\d{17,20}/);
});

test('two users with the same display name stay distinguishable without exposing IDs', () => {
  const memory = new ConversationMemory({ maxMessages: 8, ttlMs: 60_000, now: () => 1000 });

  memory.remember('same-name', {
    authorId: '111111111111111111',
    authorName: 'Алекс',
    userText: 'первое сообщение',
    replyText: 'ответ один',
  });
  memory.remember('same-name', {
    authorId: '999999999999999999',
    authorName: 'Алекс',
    userText: 'второе сообщение',
    replyText: 'ответ два',
  });

  const entries = memory.getEntries('same-name');
  assert.equal(entries[0].authorId, '111111111111111111');
  assert.equal(entries[2].authorId, '999999999999999999');

  const messages = memory.buildMessages('same-name');
  // Same display name, two people: one shared name plus a short disambiguating
  // suffix, and no numeric ID anywhere in the transcript.
  assert.match(messages[0].content, /^Алекс~[0-9a-f]{4}: первое сообщение$/);
  assert.match(messages[2].content, /^Алекс~[0-9a-f]{4}: второе сообщение$/);
  assert.notEqual(messages[0].content.split(':')[0], messages[2].content.split(':')[0]);
  for (const message of messages) assert.doesNotMatch(message.content, /\d{17,20}|\bid\b/);
});

test('conversation memory trims old messages but keeps the latest user turn', () => {
  let times = 1000;
  const memory = new ConversationMemory({ maxMessages: 2, ttlMs: 60_000, now: () => times });

  memory.remember('trim', {
    authorId: '1', authorName: 'A', userText: 'старое', replyText: 'старый ответ',
  });
  times += 10;
  memory.remember('trim', {
    authorId: '2', authorName: 'B', userText: 'новое', replyText: 'новый ответ',
  });

  const messages = memory.buildMessages('trim');
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'user');
  assert.match(messages[0].content, /новое/);
  assert.equal(messages[1].content, 'новый ответ');
});

test('conversation memory expires stale channels', () => {
  let times = 1000;
  const memory = new ConversationMemory({ maxMessages: 4, ttlMs: 100, now: () => times });

  memory.remember('ttl', {
    authorId: '1', authorName: 'A', userText: 'привет', replyText: 'приветик',
  });

  assert.equal(memory.getEntries('ttl').length, 2);
  times += 101;
  assert.equal(memory.getEntries('ttl').length, 0);
});

test('formatUserMessage never leaves an empty speaker label and never prints an ID', () => {
  assert.match(formatUserMessage({ authorId: '', authorName: '', text: 'привет' }), /пользователь/);
  const anonymous = formatUserMessage({ authorId: '123', authorName: '  ', text: 'привет' });
  assert.match(anonymous, /^guest-[0-9a-f]{4}: привет$/);
  assert.doesNotMatch(anonymous, /\bid\b/);
});
