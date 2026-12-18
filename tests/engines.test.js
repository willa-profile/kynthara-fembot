'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  MemoryEngine,
  KnowledgeEngine,
  RequestRouter,
  RuntimeOptimizer,
  TruthEngine,
} = require('../src/core/engines');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator, createSeededRandom } = require('../src/generator');

const NOW = new Date(2026, 10, 26, 12, 0, 0);

function memory(overrides = {}) {
  return new MemoryEngine({ now: () => NOW.getTime(), ...overrides });
}

function assess(text, options = {}) {
  const route = RequestRouter.route(text);
  return new TruthEngine({ offline: true }).assess(text, { route, ...options });
}

test('router covers all eight request categories without an LLM', () => {
  const cases = [
    ['как дела', 'casual'],
    ['фем, расскажи анекдот', 'humor'],
    ['что такое чёрная дыра?', 'factual'],
    ['почему ошибка в node api', 'technical'],
    ['какая последняя версия python', 'current'],
    ['помнишь наш разговор про кота?', 'memory'],
    ['разбери подробно разницу между двумя теориями', 'complex'],
    ['', 'unclear'],
  ];
  for (const [text, expected] of cases) {
    const route = RequestRouter.route(text, { isQuestion: /\?/.test(text) });
    assert.equal(route.category, expected, text);
  }
});

test('router does not request web sources for jokes or casual chat', () => {
  const joke = RequestRouter.route('расскажи анекдот');
  assert.equal(joke.resources.knowledge, false);
  assert.equal(joke.resources.memory, true);
  assert.equal(joke.effort, 'low');

  const current = RequestRouter.route('какая цена бензина сегодня');
  assert.equal(current.resources.knowledge, true);
  assert.equal(current.resources.truth, true);
});

test('memory stores only explicitly provided facts with provenance', () => {
  const engine = memory();
  assert.equal(engine.remember({ content: 'я люблю кофе', source: 'user:1' }).ok, false);
  assert.equal(engine.remember({ content: 'я люблю чай', source: 'model:guess', explicit: true }).ok, true);

  const result = engine.remember({
    content: 'я люблю кофе',
    kind: 'preference',
    authorId: '111',
    source: 'user:111',
    explicit: true,
  });
  assert.equal(result.ok, true);
  const recalled = engine.recall('кофе', { authorId: '111' });
  assert.equal(recalled.length, 1);
  assert.equal(recalled[0].source, 'user:111');
  assert.equal(recalled[0].kind, 'preference');
  assert.match(engine.formatForPrompt(recalled), /\[preference\]/);
});

test('memory detects and supersedes contradictions instead of keeping both as facts', () => {
  const engine = memory();
  engine.remember({ content: 'я люблю кофе', authorId: '1', source: 'user:1', explicit: true });
  const second = engine.remember({
    content: 'я не люблю кофе',
    authorId: '1',
    source: 'user:1',
    explicit: true,
  });

  assert.ok(second.conflictId);
  assert.equal(engine.items.find((item) => item.id === second.conflictId).status, 'outdated');
  assert.equal(engine.recall('кофе', { authorId: '1' }).length, 1);
  assert.match(engine.recall('кофе', { authorId: '1' })[0].content, /не люблю/);
});

test('memory can forget an item and marks it outdated', () => {
  const engine = memory();
  const { id } = engine.remember({
    content: 'проект Сигнал стартовал',
    authorId: '1',
    source: 'user:1',
    explicit: true,
  });
  assert.equal(engine.forget(id), true);
  assert.equal(engine.recall('Сигнал').length, 0);
});

test('SQLite memory persists and uses FTS5 when available', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-memory-'));
  const file = path.join(dir, 'memory.sqlite');
  try {
    const first = memory({ dbPath: file });
    first.remember({
      content: 'меня зовут Марина',
      authorId: '42',
      source: 'user:42',
      explicit: true,
    });
    first.close();

    const second = memory({ dbPath: file });
    const found = second.recall('Марина', { authorId: '42' });
    assert.equal(found.length, 1);
    assert.equal(found[0].source, 'user:42');
    second.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('truth engine flags a fabricated historical event instead of agreeing', () => {
  const result = assess('правда ли, что в 1897 году люди высадились на Луне?');
  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.guidance, /предпосылк/);
});

test('truth engine refuses to invent characteristics of an unknown product', () => {
  const result = assess('какая производительность у ZzzQuark 9000?');
  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.guidance, /не выдумывай характеристики/);
});

test('truth engine does not assert an unverified program version', () => {
  const result = assess('python 4.0 уже вышел?');
  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.guidance, /Версия не проверена/);
});

test('truth engine marks a question with a false premise', () => {
  const result = assess('почему экспедиция 1897 года на Марс провалилась?');
  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.guidance, /предпосылк/);
});

test('truth engine asks for a source when exact statistics are requested', () => {
  const result = assess('какая точная статистика по безработице?');
  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.guidance, /статистика без источника/);
});

test('truth engine does not pretend to check fresh news offline', () => {
  const result = assess('какая сегодня новость?');
  assert.equal(result.status, 'OUTDATED');
  assert.match(result.guidance, /Нет доступа к проверке свежих данных/);
});

test('truth engine exposes conflicting memory instead of choosing one version', () => {
  const result = assess('что я говорил про кофе?', {
    memories: [{ status: 'conflicting', content: 'люблю кофе' }],
  });
  assert.equal(result.status, 'CONFLICTING');
  assert.match(result.guidance, /противоречие/);
});

test('truth engine refuses to fabricate a previous conversation', () => {
  const result = assess('как мы обсуждали в прошлый раз?', { route: RequestRouter.route('как мы обсуждали в прошлый раз?') });
  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.guidance, /не выдумывай воспоминание/);
});

test('truth engine does not turn casual chat into a knowledge-disclaimer bot', () => {
  const result = assess('привет, как дела?');
  assert.equal(result.status, 'INFERRED');
  assert.equal(result.guidance, '');
});

test('knowledge engine stays honest offline and never invents URLs', async () => {
  let fetches = 0;
  const engine = new KnowledgeEngine({
    offline: true,
    fetchImpl: async () => { fetches += 1; return {}; },
  });
  const result = await engine.lookup('какая последняя версия node?');
  assert.equal(fetches, 0);
  assert.equal(result.offline, true);
  assert.equal(result.sources.length, 0);
  assert.deepEqual(engine.urlsFor('совсем неизвестная тема'), []);
});

test('knowledge engine records real fetched sources only', async () => {
  const engine = new KnowledgeEngine({
    offline: false,
    fetchImpl: async (url) => ({
      url,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from('<html><head><title>Docs</title><meta property="article:published_time" content="2026-11-01"></head><body><p>Actual documentation text.</p></body></html>'),
    }),
  });
  const result = await engine.lookup('python docs');
  assert.equal(result.errors.length, 0);
  assert.equal(result.sources.length, 1);
  assert.equal(result.sources[0].url, 'https://docs.python.org/3/');
  assert.equal(result.sources[0].publishedAt, '2026-11-01');
  assert.match(engine.formatForPrompt(result), /docs\.python\.org/);
});

test('runtime optimizer keeps small contexts and caps threads', () => {
  const optimizer = new RuntimeOptimizer({ numThreads: 16, historyLimit: 8 });
  const casual = optimizer.plan({ route: RequestRouter.route('как дела'), historyLength: 2 });
  const complex = optimizer.plan({ route: RequestRouter.route('разбери подробно API'), historyLength: 8 });

  assert.equal(casual.numCtx, 4096);
  assert.equal(complex.numCtx, 4096);
  assert.equal(casual.numThread, 8);
  assert.equal(casual.maxHistory, 8);
  assert.equal(complex.maxHistory, 8);
});

test('reply engine injects memory, sources and truth guidance without a second model', async () => {
  const calls = [];
  const client = {
    async check(model) { return { ok: true, model }; },
    async chat(messages, options) {
      calls.push({ messages, options });
      return 'Ответ с учётомsources и памяти.';
    },
    async unload() {},
  };
  const mem = memory();
  mem.remember({ content: 'я люблю кофе', authorId: '1', source: 'user:1', explicit: true });
  const knowledge = {
    async lookup() {
      return { sources: [{ url: 'https://docs.python.org/3/', title: 'Docs', excerpt: 'Python docs' }] };
    },
    formatForPrompt(result) { return `Sources: ${result.sources.map((s) => s.url).join(', ')}`; },
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };

  const engine = new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(7) }),
    settings: {
      aiEnabled: true,
      ollamaUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen2.5:1.5b',
      memoryEnabled: true,
      knowledgeEnabled: true,
      knowledgeOffline: false,
      truthCheckEnabled: true,
      runtimeNumThreads: 2,
    },
    logger,
    client,
    memoryEngine: mem,
    knowledgeEngine: knowledge,
    truthEngine: new TruthEngine({ offline: false }),
  });

  const reply = await engine.generate({
    text: 'какая последняя версия python и почему кофе?',
    authorName: 'Алекс',
    authorId: '1',
    channelId: 'engines-integration',
    now: NOW,
  });

  assert.ok(reply.length > 0);
  assert.equal(calls.length, 1);
  const system = calls[0].messages[0].content;
  assert.match(system, /Извлечённая память/);
  assert.match(system, /docs\.python\.org/);
  assert.doesNotMatch(system, /Речевой акт:|Ресурсы:/);
  assert.equal(calls[0].options.options.num_thread, 2);
});
