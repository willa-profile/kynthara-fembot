'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MemoryEngine, parseMemoryRecord, RuntimeOptimizer } = require('../src/core/engines');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { ConversationMemory } = require('../src/ai/conversation');

function save(memory, authorId, content) {
  return memory.remember({ ...parseMemoryRecord(content), authorId, explicit: true, source: `user:${authorId}` });
}
function engine(memoryEngine) {
  return new ReplyEngine({ memoryEngine, generator: { generate: () => 'fallback' },
    logger: { info() {}, warn() {}, error() {} }, settings: { aiEnabled: false } });
}
function command(bot, text, authorId = 'a') {
  return bot.generate({ text, authorId, channelId: 'shared', now: new Date() });
}

test('memory retrieval requires identity; RU prefix matches inflections and ranks topic overlap', () => {
  const memory = new MemoryEngine();
  save(memory, 'a', 'Проект Сигнал: работаю над маршрутизацией сообщений');
  save(memory, 'b', 'Проект Сигнал: чужая секретная запись');
  save(memory, 'a', 'Проект Другой: база данных');
  assert.deepEqual(memory.recall('Сигнал'), []);
  const found = memory.recall('помнишь маршрутизация Сигнала', { authorId: 'a' });
  assert.equal(found.length, 1);
  assert.match(found[0].content, /маршрутизацией/);
  assert.equal(found[0].author_id, 'a');
});

test('unrelated negative preferences do not supersede each other; keyed records do', () => {
  const memory = new MemoryEngine();
  save(memory, 'a', 'я люблю кофе');
  save(memory, 'a', 'я не люблю чай');
  assert.equal(memory.listForUser('a').length, 2);
  const first = save(memory, 'a', 'Проект Сигнал: прототип');
  save(memory, 'a', 'Проект Сигнал: готов');
  assert.equal(memory.items.find((item) => item.id === first.id).status, 'outdated');
  assert.equal(memory.listForUser('a', { kinds: ['project'] }).length, 1);
});

test('SQLite correction, owned deletion, FTS and history remain deleted after reopen', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-controls-'));
  const dbPath = path.join(directory, 'memory.sqlite');
  let memory;
  try {
    memory = new MemoryEngine({ dbPath });
    const initial = save(memory, 'a', 'Проект Сигнал: черновик');
    const other = save(memory, 'b', 'Проект Сигнал: чужая версия');
    assert.equal(memory.correctForUser('b', initial.id, 'подмена').ok, false);
    const corrected = memory.correctForUser('a', initial.id, 'Проект Сигнал: закончен');
    assert.equal(corrected.ok, true);
    assert.equal(memory.recall('Сигнала', { authorId: 'a' })[0].id, corrected.id);
    assert.equal(memory.deleteForUser('b', { id: corrected.id }), 0);
    assert.equal(memory.deleteForUser('a', { id: corrected.id }), 2);
    assert.equal(memory.db.prepare('SELECT count(*) AS n FROM memory_history WHERE memory_id IN (?, ?)').get(initial.id, corrected.id).n, 0);
    assert.equal(memory.db.prepare("SELECT count(*) AS n FROM memories_fts WHERE memories_fts MATCH 'закончен'").get().n, 0);
    memory.close();
    memory = new MemoryEngine({ dbPath });
    assert.deepEqual(memory.listForUser('a'), []);
    assert.deepEqual(memory.recall('Сигнал', { authorId: 'a', includeOutdated: true }), []);
    assert.equal(memory.listForUser('b')[0].id, other.id);
  } finally { memory?.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('memory controls save once, list owned IDs, correct and forget without resurrecting cached text', async () => {
  const memory = new MemoryEngine();
  const bot = engine(memory);
  assert.match(await command(bot, 'фем, запомни проект Сигнал: прототип'), /Сохранил/);
  const id = memory.listForUser('a')[0].id;
  assert.equal(memory.timeline({ actorId: 'a' }).filter((item) => item.action === 'created').length, 1);
  assert.match(await command(bot, 'что ты обо мне помнишь?'), new RegExp(`#${id}`));
  assert.doesNotMatch(await command(bot, 'что ты обо мне помнишь?', 'b'), /Сигнал/);
  assert.match(await command(bot, `исправь память #${id}: проект Сигнал: готов`), /исправлена/);
  assert.match(await command(bot, 'забудь всё'), /Удалено записей: 2/);
  assert.equal(memory.items.length, 0);
  assert.doesNotMatch(JSON.stringify(bot.memory.buildMessages('shared', Date.now(), { authorId: 'a' })), /Сигнал/);
});

test('forgetting cached author preserves other participants public history', () => {
  const memory = new ConversationMemory();
  for (const authorId of ['a', 'b']) memory.remember('channel', { authorId, userText: authorId, replyText: `reply ${authorId}`, at: Date.now() });
  memory.forgetAuthor('a');
  const entries = memory.getEntries('channel');
  assert.equal(entries.length, 2);
  assert.ok(entries.every((entry) => entry.authorId === 'b'));
});

test('CPU admission is sequential, bounded to two waiters, and hands over the slot', async () => {
  const bot = engine(new MemoryEngine());
  assert.equal(await bot.acquireGeneration(), true);
  let secondStarted = false;
  const second = bot.acquireGeneration().then((ok) => { secondStarted = true; return ok; });
  const third = bot.acquireGeneration();
  assert.equal(await bot.acquireGeneration(), false);
  assert.equal(secondStarted, false);
  bot.releaseGeneration();
  assert.equal(await second, true);
  bot.releaseGeneration();
  assert.equal(await third, true);
  bot.releaseGeneration();
  assert.equal(bot.generationBusy, false);
});

test('context is explicit not inflated by technical topic or long history', () => {
  const runtime = new RuntimeOptimizer();
  assert.equal(runtime.plan({ route: { category: 'technical' }, historyLength: 20 }).numCtx, 4096);
  assert.equal(runtime.plan({ modelParams: { numCtx: 6144 } }).numCtx, 6144);
});

test('private-history provenance propagates without a fresh SQLite hit', async () => {
  const memory = new MemoryEngine();
  const bot = new ReplyEngine({ memoryEngine: memory,
    generator: { generate: () => 'fallback' }, logger: { info() {}, warn() {}, error() {} },
    settings: { aiEnabled: true, ollamaModel: 'qwen2.5:1.5b' },
    client: { async check(model) { return { ok: true, model }; }, async chat() { return 'Проверка обработки ошибок поможет найти сбои при импорте данных.'; } },
  });
  await command(bot, 'запомни проект Сигнал: импорт');
  const reply = await command(bot, 'объясни обработку ошибок');
  assert.match(reply, /обработки ошибок/);
  const own = bot.memory.buildMessages('shared', Date.now(), { authorId: 'a' });
  const other = bot.memory.buildMessages('shared', Date.now(), { authorId: 'b' });
  assert.ok(own.some((entry) => entry.content.includes('обработки ошибок')));
  assert.deepEqual(other, []);
});

test('forget while generating suppresses stale reply and releases CPU slot', async () => {
  let finish;
  let started;
  const began = new Promise((resolve) => { started = resolve; });
  const bot = new ReplyEngine({ memoryEngine: new MemoryEngine(),
    generator: { generate: () => 'fallback' }, logger: { info() {}, warn() {}, error() {} },
    settings: { aiEnabled: true, ollamaModel: 'qwen2.5:1.5b' },
    client: { async check(model) { return { ok: true, model }; }, async chat() {
      started();
      return new Promise((resolve) => { finish = resolve; });
    } },
  });
  await command(bot, 'запомни проект Сигнал: импорт');
  const pending = command(bot, 'объясни обработку ошибок');
  await began;
  await command(bot, 'забудь всё');
  finish('Проверка обработки ошибок поможет найти сбои при импорте данных.');
  assert.match(await pending, /Память изменилась/);
  assert.equal(bot.generationBusy, false);
  assert.doesNotMatch(JSON.stringify(bot.memory.buildMessages('shared', Date.now(), { authorId: 'a' })), /Сигнал|объясни обработку/);
});
