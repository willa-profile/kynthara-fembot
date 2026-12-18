'use strict';

// These transcripts exercise orchestration with fixed transport replies, not
// model intelligence. Actual Qwen quality requires actual generations.
const test = require('node:test');
const assert = require('node:assert/strict');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { ConversationMemory } = require('../src/ai/conversation');
const { MemoryEngine } = require('../src/core/engines');
const { detectLanguage } = require('../src/generator/classifier');
const { planResponse, evaluateReply } = require('../src/personality/responsePolicy');
const { getCorePrompt } = require('../src/personality/systemPrompt');
const { cleanReply } = require('../src/ai/ollama');
const { DEFAULT_MODEL_ID, SUPPORTED_MODELS } = require('../src/ai/modelManager');
const logger = { info() {}, warn() {}, error() {} };
function setup(replies) {
  const calls = [];
  const memoryEngine = new MemoryEngine();
  const bot = new ReplyEngine({ logger, memoryEngine, generator: { generate: () => 'local fallback' },
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', aiHistoryMessages: 8 },
    client: { async check(model) { return { ok: true, model }; }, async chat(messages, options) {
      calls.push({ messages, options });
      return typeof replies === 'function' ? replies(calls.length) : replies.shift();
    } },
  });
  const ask = (text, authorId = '111') => bot.generate({ text, authorId, channelId: 'shared', now: new Date() });
  return { bot, calls, memoryEngine, ask };
}

test('deployment uses only the existing five models, defaults to Qwen3.5 4B', () => {
  assert.equal(DEFAULT_MODEL_ID, 'qwen3.5:4b');
  assert.equal(SUPPORTED_MODELS.length, 5);
  assert.ok(!SUPPORTED_MODELS.some((model) => /gemma4|instruct-2507/.test(model.id)));
});

test('Russian prose is not outvoted by English library names or code', () => {
  assert.equal(detectLanguage('почему AbortController Promise.allSettled TypeScript выдаёт ошибку'), 'ru');
  assert.equal(detectLanguage('объясни код ```js\nconst ridiculousLongEnglishVariable = new AbortController();\n```'), 'ru');
  assert.equal(detectLanguage('How do I handle concurrent requests in JavaScript?'), 'en');
});

test('history selects complete bounded pairs, recent exchange and earlier matching topic', () => {
  const memory = new ConversationMemory({ maxMessages: 32 });
  const topics = ['Сигнал импорт', 'астрономия', 'музыка', 'религия', 'шахматы', 'кино', 'живопись', 'история'];
  for (const [i, topic] of topics.entries()) memory.remember('c', { authorId: i % 2 ? '222' : '111', userText: `обсудим ${topic}`, replyText: `ответ по теме ${topic}` });
  const selected = memory.buildMessages('c', Date.now(), { authorId: '111', query: 'вернёмся к импорту Сигнала', limit: 6 });
  assert.equal(selected.length, 6);
  assert.match(selected[0].content, /Сигнал/);
  assert.match(selected.at(-1).content, /история/);
  selected.forEach((entry, i) => assert.equal(entry.role, i % 2 ? 'assistant' : 'user'));
  // The other participant is present by name, never by numeric ID.
  assert.ok(selected.some((entry) => entry.role === 'user' && /guest-[0-9a-f]{4}/.test(entry.content)));
  for (const entry of selected) assert.doesNotMatch(entry.content, /\b222\b|\b111\b/);
  assert.deepEqual(memory.buildMessages('c', Date.now(), { limit: 0 }), []);
  assert.deepEqual(memory.buildMessages('c', Date.now(), { charBudget: 1 }), []);
});

test('greeting and reaction use the model history path; neutral punctuation inherits owner language', async () => {
  const { ask, calls } = setup(['Hey. That queue finally behaving?', 'At least the logs have stopped auditioning for a tragedy.', 'Exactly.']);
  await ask('hello');
  await ask('that was funny');
  await ask('...');
  assert.equal(calls.length, 3);
  assert.match(calls[1].messages.map((entry) => entry.content).join('\n'), /queue finally/);
  assert.ok(calls[2].messages[0].content.startsWith(getCorePrompt('en')));
  assert.equal(calls[2].options.model, 'qwen3.5:4b');
});

test('ordinary own project statements persist and update, without assigning them to another user', async () => {
  const { ask, calls, memoryEngine } = setup(() => 'Импорт лучше проверить отдельно от сохранения состояния.');
  await ask('я работаю над проектом Сигнал, пока делаю импорт');
  await ask('я работаю над проектом Сигнал, импорт уже готов');
  const records = memoryEngine.listForUser('111');
  assert.equal(records.length, 1);
  assert.equal(records[0].kind, 'project');
  assert.match(records[0].content, /уже готов/);
  assert.equal(memoryEngine.items.filter((item) => item.status === 'outdated').length, 1);
  // Move past the public statement; durable private recall must not leak.
  await ask('что думаешь про импорт Сигнала?');
  assert.match(calls.at(-1).messages[0].content, /Приватные слова/);
  assert.deepEqual(memoryEngine.recall('Сигнал', { authorId: '222' }), []);
});

test('long dialogue keeps assistant replies and can return to an older topic without inflating context', async () => {
  const { ask, calls } = setup((i) => `У этого решения есть конкретное следствие номер ${i}.`);
  await ask('обсудим импорт проекта Сигнал');
  for (const topic of ['музыку', 'астрономию', 'кино', 'шахматы', 'культуру', 'историю']) await ask(`давай обсудим ${topic}`);
  await ask('вернёмся к импорту Сигнала');
  const last = calls.at(-1);
  assert.ok(last.messages.some((entry) => entry.role === 'assistant' && /следствие номер 1\./.test(entry.content)));
  assert.ok(last.messages.length <= 10);
  assert.equal(last.options.options.num_ctx, 4096);
  assert.ok(last.messages.filter((entry) => entry.role === 'system').length === 1);
});

test('code, underscores and indentation survive generation instead of being removed as decoration', async () => {
  const code = 'Вот ограниченная очередь:\n```js\nasync function run_task() {\n  return fetch("http://localhost:3000/api");\n}\n```';
  const { ask, calls } = setup([code]);
  const reply = await ask('напиши код ограниченной очереди');
  assert.match(reply, /async function run_task/);
  assert.match(reply, /\n  return fetch/);
  assert.match(reply, /http:\/\/localhost:3000\/api/);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(cleanReply('@everyone <@123> ```js\nconst a_b = 1;\n```', { preserveFormatting: true }), /@everyone|<@123>/);
});

test('opinion is not rejected for a reasoned first-person opening; short acknowledgment can repeat', () => {
  const question = 'твоё мнение о минимализме?';
  const intent = planResponse(question, { isQuestion: true });
  assert.equal(intent.opinion, true);
  assert.equal(intent.factual, false);
  assert.equal(evaluateReply('Вот что я думаю: минимализм полезен, пока не мешает пользоваться вещью.', { question, intent }).ok, true);
  assert.equal(evaluateReply('Да.', { recent: ['Да.'], intent: { act: 'reaction' } }).ok, true);
  assert.equal(evaluateReply('UNKNOWN', { intent: { act: 'reaction' } }).reason, 'social-status');
});

test('follow-up permission is based on active exchange, not a short phrase whitelist', async () => {
  const { ask, bot } = setup(['Да, очередь ограничивает нагрузку, но не устраняет причину перегрузки.']);
  await ask('объясни зачем ограничивать очередь');
  const now = new Date();
  assert.equal(bot.isFollowUpWithoutTrigger({ text: 'я не согласен, ведь очередь может просто подождать освобождения ресурсов', authorId: '111', channelId: 'shared', now }), true);
  assert.equal(bot.isFollowUpWithoutTrigger({ text: 'продолжай', authorId: '222', channelId: 'shared', now }), false);
  assert.equal(bot.isFollowUpWithoutTrigger({ text: '/model', authorId: '111', channelId: 'shared', now }), false);
});
