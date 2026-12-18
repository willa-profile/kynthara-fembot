'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ClaimVerifier,
  MemoryEngine,
  TruthEngine,
  extractClaims,
  sourceSupportsClaim,
} = require('../src/core/engines');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator, createSeededRandom } = require('../src/generator');
const { getCorePrompt } = require('../src/personality/systemPrompt');

const NOW = new Date(2026, 10, 26, 12, 0, 0);

function source(url, excerpt, overrides = {}) {
  return {
    url,
    title: 'Local documentation',
    excerpt,
    fetchedAt: NOW.toISOString(),
    ...overrides,
  };
}

function memory() {
  return new MemoryEngine({ now: () => NOW.getTime() });
}

test('claim extraction ignores greetings and jokes but finds checkable assertions', () => {
  const claims = extractClaims('Привет! Как дела? Python 3.12 supports type parameters.');
  assert.equal(claims.length, 1);
  assert.match(claims[0].text, /Python 3\.12/);
  assert.deepEqual(claims[0].numbers, ['3.12']);
});

test('a source without fetch time cannot support a claim', () => {
  const claim = extractClaims('Python 3.12 supports type parameters.')[0];
  const result = sourceSupportsClaim(claim, source('https://docs.python.org/3/', 'Python 3.12 supports type parameters.', { fetchedAt: null }));
  assert.equal(result, false);
});

test('keyword overlap alone is not treated as proof', () => {
  const claim = extractClaims('Python 3.12 supports type parameters.')[0];
  const unrelated = source('https://example.invalid/', 'Python python python parameters parameters. 3.12 appeared in an unrelated list.');
  assert.equal(sourceSupportsClaim(claim, unrelated), false);
});

test('VERIFIED denotes exact textual support, not keyword overlap or truth certification', () => {
  const verifier = new ClaimVerifier({ now: () => NOW.getTime() });
  const claim = 'Python 3.12 supports type parameters.';
  const supporting = source('https://docs.python.org/3/', 'Python 3.12 supports type parameters.');
  const result = verifier.verify(claim, [supporting]);

  assert.equal(result.verifications[0].status, 'VERIFIED');
  assert.equal(result.verifications[0].sourceUrls[0], 'https://docs.python.org/3/');
  assert.equal(result.verifications[0].fetchedAt[0], NOW.toISOString());
});

test('a loaded but unrelated source leaves the claim UNKNOWN', () => {
  const engine = new TruthEngine({ offline: false, sourceMaxAgeMs: 7 * 24 * 60 * 60 * 1000 });
  const result = engine.assess('Python 3.12 supports type parameters.', {
    route: { category: 'technical', resources: { truth: true } },
    sources: [source('https://docs.python.org/3/', 'General Python news and community links.')],
  });

  assert.equal(result.status, 'UNKNOWN');
  assert.match(result.guidance, /не подтверждает конкретное утверждение/);
});

test('conflicting evidence is reported instead of silently choosing one', () => {
  const verifier = new ClaimVerifier({ now: () => NOW.getTime() });
  const claim = 'Python 3.12 supports type parameters.';
  const a = source('https://a.example/', 'Python 3.12 supports type parameters.');
  const b = source('https://b.example/', 'Python 3.12 supports not type parameters.');
  const result = verifier.verify(claim, [a, b]);

  assert.equal(result.verifications[0].status, 'CONFLICTING');
});

test('old fetched sources are marked OUTDATED, not VERIFIED', () => {
  const old = '2026-01-01T00:00:00.000Z';
  const verifier = new ClaimVerifier({ now: () => NOW.getTime() });
  const claim = 'Python 3.12 supports type parameters.';
  const result = verifier.verify(claim, [source('https://docs.python.org/3/', 'Python 3.12 supports type parameters.', { fetchedAt: old })]);

  assert.equal(result.verifications[0].status, 'OUTDATED');
});

test('memory statements are USER_PROVIDED, not objective truth', () => {
  const engine = new TruthEngine({ offline: true });
  const result = engine.assess('что я сказал про кофе?', {
    route: { category: 'memory', resources: { truth: true } },
    memories: [{ status: 'active', content: 'я люблю кофе' }],
  });

  assert.equal(result.status, 'USER_PROVIDED');
  assert.match(result.guidance, /слова пользователя/);
});

test('memory keeps superseded rows and exposes a change timeline', () => {
  const mem = memory();
  const first = mem.remember({
    content: 'я люблю кофе',
    authorId: '1',
    source: 'user:1',
    explicit: true,
  });
  const second = mem.remember({
    content: 'я не люблю кофе',
    authorId: '1',
    source: 'user:1',
    explicit: true,
  });

  const old = mem.items.find((item) => item.id === first.id);
  assert.equal(old.status, 'outdated');
  assert.equal(old.superseded_by, second.id);
  assert.equal(mem.recall('кофе', { authorId: '1' }).length, 1);
  assert.equal(mem.recall('кофе', { includeOutdated: true, authorId: '1' }).length, 2);
  assert.ok(mem.getHistory(first.id).some((event) => event.action === 'superseded'));
  assert.ok(mem.timeline({ actorId: '1' }).some((event) => event.action === 'created'));
});

test('long mock dialogue keeps the canonical core prompt and varies only nudges', async () => {
  const calls = [];
  const client = {
    async check(model) { return { ok: true, model }; },
    async chat(messages, options) {
      calls.push({ messages, options });
      return 'Понятный содержательный ответ без шаблонов.';
    },
    async unload() {},
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const engine = new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(3) }),
    settings: {
      aiEnabled: true,
      ollamaUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'qwen2.5:1.5b',
      aiHistoryMessages: 8,
    },
    logger,
    client,
  });

  const prompts = [
    'что такое пентест?',
    'расскажи анекдот',
    'это серьёзный разговор, мне тяжело',
    'объясни подробно разницу между TCP и UDP',
  ];
  const nudges = new Set();
  for (let index = 0; index < 32; index += 1) {
    await engine.generate({
      text: prompts[index % prompts.length],
      authorName: 'Алекс',
      authorId: '111',
      channelId: 'long-dialogue',
      now: new Date(NOW.getTime() + index * 1000),
    });
  }

  // A generic mock answer can be rejected for one prompt and retried once;
  // the core prompt must stay identical across retries as well.
  assert.ok(calls.length >= 32 && calls.length <= 64, `expected 32..64 calls (one retry maximum per turn), got ${calls.length}`);
  const cores = new Set();
  for (const call of calls) {
    const system = call.messages[0];
    assert.equal(system.role, 'system');
    assert.equal(call.messages.filter((message) => message.role === 'system').length, 1);
    cores.add(system.content.slice(0, getCorePrompt('ru').length));
    if (system.content.includes('Подстройка тона:')) nudges.add(system.content.split('Подстройка тона:')[1].split('\n')[0]);
  }
  assert.equal(cores.size, 1, 'canonical core must never drift');
  assert.ok(nudges.size >= 2, 'contextual nudges should change with the dialogue');
});

test('history is assembled once per generation instead of twice', async () => {
  const client = {
    async check(model) { return { ok: true, model }; },
    async chat() { return 'Достаточно длинный и содержательный ответ.'; },
    async unload() {},
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const engine = new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(9) }),
    settings: { aiEnabled: true, ollamaUrl: 'http://127.0.0.1:11434', ollamaModel: 'qwen2.5:1.5b' },
    logger,
    client,
  });
  let historyCalls = 0;
  const original = engine.getHistoryMessages.bind(engine);
  engine.getHistoryMessages = (...args) => { historyCalls += 1; return original(...args); };

  await engine.generate({
    text: 'расскажи интересный факт',
    authorName: 'Алекс',
    authorId: '111',
    channelId: 'history-count',
    now: NOW,
  });
  assert.equal(historyCalls, 1);
});
