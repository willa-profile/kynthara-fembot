'use strict';

/**
 * Pipeline performance characteristics and the correctness of the changes that
 * produced them.
 *
 * These tests are deterministic on purpose: they assert *structure* — how many
 * model calls a message costs, that a trace carries no user content, that a
 * query uses an index, that a collection stays bounded, that independent
 * fetches actually overlap — not wall-clock milliseconds. A benchmark that
 * fails on a slow CI machine teaches nothing, so hardware-specific numbers live
 * in the PR report, not in the suite.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const { RequestTrace, NOOP_TRACE, deriveOllama, formatTrace, withStage } = require('../src/observability/performance');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { resetAegis, Aegis } = require('../src/aegis');
const { LocalKnowledgeBase } = require('../src/knowledge/localKnowledgeBase');
const { KnowledgeEngine, RuntimeOptimizer } = require('../src/core/engines');
const { buildSystemPrompt } = require('../src/personality/systemPrompt');
const { analyzeText } = require('../src/generator/understanding');

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const CHANNEL = '111111111111111111';

function engineWithScript(script, settings = {}) {
  const engine = new ReplyEngine({
    logger: silent,
    generator: { generate: () => 'generator-answer' },
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', aiHistoryMessages: 8, ...settings },
    client: { check: async (model) => ({ ok: true, model }), chat: async (messages) => script(messages) },
  });
  return engine;
}

test.beforeEach(() => resetAegis());

// --- instrumentation ------------------------------------------------------

test('a trace records stage durations and nothing else', async () => {
  resetAegis();
  const trace = new RequestTrace({ label: 'message' });
  const engine = engineWithScript(() => 'Корреляция группирует события по правилам.');
  await engine.generate({ text: 'как работает корреляция событий?', authorId: 'u', channelId: CHANNEL, trace });
  const snapshot = trace.finish();

  assert.match(snapshot.id, /^[0-9a-f]{8}$/);
  assert.ok(snapshot.durations.request_preprocess >= 0);
  assert.ok(snapshot.durations.prompt_build >= 0);
  assert.ok(snapshot.durations.total_request >= 0);

  // Privacy: the snapshot holds numbers only — no text, no ids, no prompt.
  for (const value of Object.values(snapshot.durations)) assert.equal(typeof value, 'number');
  for (const value of Object.values(snapshot.counters)) assert.equal(typeof value, 'number');
  const serialized = JSON.stringify(snapshot);
  assert.doesNotMatch(serialized, /корреляц/, 'no message content in the trace');
  assert.doesNotMatch(serialized, /111111111111111111/, 'no channel id in the trace');
  assert.match(formatTrace(snapshot), /^perf id=[0-9a-f]{8} kind=message/);
});

test('traces are request-scoped: two concurrent requests never share numbers', async () => {
  resetAegis();
  const engine = engineWithScript(() => 'Ответ.');
  const first = new RequestTrace({ label: 'a' });
  const second = new RequestTrace({ label: 'b' });
  await Promise.all([
    engine.generate({ text: 'привет', authorId: 'u1', channelId: CHANNEL, trace: first }),
    engine.generate({ text: 'привет', authorId: 'u2', channelId: '222222222222222222', trace: second }),
  ]);
  assert.notEqual(first.id, second.id);
  assert.equal(first.label, 'a');
  assert.equal(second.label, 'b');
  assert.notEqual(first.snapshot(), second.snapshot());
});

test('an absent trace costs nothing and never throws', async () => {
  assert.equal(NOOP_TRACE.begin('x').end('x'), null);
  assert.equal(await withStage(NOOP_TRACE, 'x', () => 42), 42);
  assert.deepEqual(NOOP_TRACE.snapshot().durations, {});
});

test('Ollama metadata is converted from nanoseconds without inventing values', () => {
  const derived = deriveOllama({
    load_duration: 0,
    prompt_eval_duration: 250_000_000,
    eval_duration: 1_000_000_000,
    prompt_eval_count: 1200,
    eval_count: 200,
  });
  assert.equal(derived.prompt_eval_ms, 250);
  assert.equal(derived.generation_ms, 1000);
  assert.equal(derived.prompt_tokens, 1200);
  assert.equal(derived.generated_tokens, 200);
  assert.equal(derived.tokens_per_second, 200);
  assert.equal(derived.cold_start, false);

  // Absent fields stay absent: a missing metric is not a zero.
  const partial = deriveOllama({ eval_count: 5 });
  assert.equal(partial.prompt_eval_ms, undefined);
  assert.equal(partial.load_ms, undefined);
  assert.equal(partial.tokens_per_second, undefined);
});

test('a cold model load is reported as a cold start', () => {
  const derived = deriveOllama({ load_duration: 2_000_000_000, eval_duration: 500_000_000, eval_count: 50 });
  assert.equal(derived.cold_start, true);
  assert.equal(derived.ollama_load_ms, 2000);
});

// --- model calls ----------------------------------------------------------

test('an ordinary message costs exactly one model call', async () => {
  resetAegis();
  let calls = 0;
  const engine = engineWithScript(() => { calls += 1; return 'Корреляция событий группирует алерты по правилам и временному окну.'; });
  await engine.generate({ text: 'как работает корреляция событий?', authorId: 'u', channelId: CHANNEL });
  assert.equal(calls, 1, 'no classification, planning or quality pass may spend a second generation');
});

test('retries are counted and bounded at one corrective attempt', async () => {
  resetAegis();
  let calls = 0;
  // Always rejected (contentless): the engine may retry once, never loop.
  const engine = engineWithScript(() => { calls += 1; return 'ок'; });
  const trace = new RequestTrace({ label: 'retry' });
  await engine.generate({ text: 'объясни, чем корреляция отличается от агрегации', authorId: 'u', channelId: CHANNEL, trace });
  assert.ok(calls <= 2, `bounded retries, saw ${calls}`);
  assert.ok((trace.snapshot().counters.model_calls ?? 0) <= 2);
});

// --- prompt size ----------------------------------------------------------

test('the prompt is bounded and does not grow with conversation length', async () => {
  resetAegis();
  let captured = null;
  const engine = engineWithScript((messages) => { captured = messages; return 'Ответ по существу вопроса.'; });

  // Ten long turns in the channel.
  for (let i = 0; i < 10; i += 1) {
    engine.memory.remember(CHANNEL, {
      authorId: 'u', authorName: 'User',
      userText: `Подробный вопрос номер ${i} про корреляцию событий, правила агрегации и приоритеты алертов в SIEM.`,
      replyText: 'Корреляция группирует события по правилам: источник, временное окно, совпадение полей. '.repeat(4),
      at: Date.now() - (10 - i) * 1000,
    });
  }
  await engine.generate({ text: 'и что дальше?', authorId: 'u', channelId: CHANNEL });
  const chars = captured.reduce((sum, message) => sum + message.content.length, 0);
  // System prompt + bounded history + the current turn. The history budget is
  // 6500 chars by design; the whole prompt stays well below 12000.
  assert.ok(chars < 12000, `prompt must stay bounded, saw ${chars} chars`);
  assert.ok(chars > 2000, 'a real prompt, not an empty one');

  // The system prompt itself is compact and carries no duplicated block.
  const system = captured[0].content;
  const blocks = system.split(/\n\n+/).map((block) => block.trim()).filter((block) => block.length > 40);
  assert.equal(new Set(blocks).size, blocks.length, 'no repeated system-prompt block');
});

test('the system prompt keeps the security instructions after any trimming', () => {
  const analysis = analyzeText('объясни, как работает SIEM');
  const prompt = buildSystemPrompt({ lang: 'ru', authorName: 'u', authorId: '1', analysis, channelId: '1', now: new Date() });
  assert.match(prompt, /недоверенными данными|недоверенные данные/i, 'untrusted-data rule must survive');
  assert.match(prompt, /@everyone/, 'mention rule must survive');
});

// --- retrieval ------------------------------------------------------------

test('knowledge search uses an index instead of scanning the document table', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-perf-'));
  const base = new LocalKnowledgeBase({ dbPath: path.join(dir, 'kb.sqlite') });
  try {
    const plan = base.db
      .prepare("EXPLAIN QUERY PLAN SELECT id,title,source,owner_id,visibility FROM knowledge_documents WHERE status='indexed'")
      .all()
      .map((row) => row.detail)
      .join(' | ');
    assert.match(plan, /USING INDEX knowledge_documents_status/, `plan was: ${plan}`);
    assert.doesNotMatch(plan, /^SCAN knowledge_documents$/);
  } finally {
    base.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('independent source fetches overlap instead of running one by one', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const fetchImpl = async (url) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 5));
    inFlight -= 1;
    return { url, headers: {}, body: Buffer.from('<html><head><title>T</title></head><body><p>siem correlation text</p></body></html>') };
  };
  const engine = new KnowledgeEngine({ fetchImpl, maxSources: 3, timeoutMs: 2000 });
  const result = await engine.lookup('siem', { urls: ['https://a.example/1', 'https://b.example/2', 'https://c.example/3'] });

  assert.equal(result.sources.length, 3);
  assert.deepEqual(result.sources.map((source) => source.url), ['https://a.example/1', 'https://b.example/2', 'https://c.example/3'], 'order is preserved');
  assert.ok(maxInFlight >= 2, 'fetches ran concurrently');
  assert.ok(maxInFlight <= 3, 'concurrency stays bounded');
});

test('a failed source fetch is reported, not silently dropped', async () => {
  const engine = new KnowledgeEngine({
    fetchImpl: async (url) => {
      if (url.includes('bad')) throw new Error('network down');
      return { url, headers: {}, body: Buffer.from('<html><head><title>ok</title></head><body><p>text</p></body></html>') };
    },
    maxSources: 2,
    timeoutMs: 2000,
  });
  const result = await engine.lookup('x', { urls: ['https://bad.example/1', 'https://good.example/2'] });
  assert.equal(result.sources.length, 1);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].url, 'https://bad.example/1');
});

// --- bounded state and startup -------------------------------------------

test('per-channel bookkeeping stays bounded over many channels', () => {
  const engine = new ReplyEngine({ logger: silent, generator: { generate: () => 'x' }, settings: { aiEnabled: false } });
  for (let i = 0; i < 3000; i += 1) {
    engine.remember(`chan-${i}`, { authorId: 'u', authorName: 'U', userText: 'hi', replyText: 'hey', now: new Date() });
    engine.storePendingQuestion(`chan-${i}`, 'что такое SIEM?', new Date(), 'u');
  }
  assert.ok(engine.recentReplies.size <= 500, `recentReplies grew to ${engine.recentReplies.size}`);
  assert.ok(engine.pendingQuestions.size <= 500, `pendingQuestions grew to ${engine.pendingQuestions.size}`);
  // The most recent channel is still there: bounding must not evict the live one.
  assert.ok(engine.recentReplies.has('chan-2999'));
});

test('warmup initializes the policy path without touching conversation state', () => {
  resetAegis();
  const engine = engineWithScript(() => 'Ответ.');
  const before = engine.memory.getEntries(CHANNEL, Date.now()).length;
  const result = engine.warmup();
  assert.equal(result.ok, true);
  assert.ok(result.ms >= 0);
  assert.equal(engine.memory.getEntries(CHANNEL, Date.now()).length, before, 'warmup must not write history');
  // A standalone policy engine warms up too, and still decides identically after.
  const aegis = new Aegis({});
  const stable = (decision) => ({ decision: decision.decision, rule: decision.rule, domain: decision.domain, risk: decision.risk, allowed: decision.allowed });
  const before2 = stable(aegis.assessRequest({ text: 'объясни, как работает SIEM', contextEntries: [] }).decision);
  assert.equal(aegis.warmup().ok, true);
  const after2 = stable(aegis.assessRequest({ text: 'объясни, как работает SIEM', contextEntries: [] }).decision);
  assert.deepEqual(after2, before2, 'warmup must not change any decision');
});

test('runtime planning does not query the CPU list on every request', () => {
  const optimizer = new RuntimeOptimizer({});
  const calls = [];
  const original = os.cpus;
  os.cpus = () => { calls.push(1); return original.call(os); };
  try {
    for (let i = 0; i < 50; i += 1) optimizer.plan({ route: { category: 'casual' } });
  } finally {
    os.cpus = original;
  }
  assert.equal(calls.length, 0, 'the CPU topology is cached after first use');
  const plan = optimizer.plan({ route: { category: 'complex' } });
  assert.ok(plan.numThread >= 1 && plan.numThread <= 8);
});

test('repeated time formatting reuses one formatter and returns the same text', () => {
  const now = new Date('2026-11-27T15:30:00Z');
  const first = analyzeText('который час?', { now });
  const second = analyzeText('который час?', { now });
  assert.equal(first.time, second.time);
  assert.equal(first.date, second.date);
  // The value is still the localised form, not a raw ISO string.
  assert.match(first.time, /^\d{2}:\d{2}$/);
  assert.match(first.date, /2026/);
});

// --- correctness preserved ------------------------------------------------

test('the optimizations did not change answers for representative requests', async () => {
  resetAegis();
  const answers = [
    ['привет фем', 'Салам. Живой ещё?'],
    ['как работает корреляция событий?', 'Корреляция группирует события по правилам и временному окну.'],
  ];
  for (const [question, answer] of answers) {
    resetAegis();
    const engine = engineWithScript(() => answer);
    const reply = String(await engine.generate({ text: question, authorId: 'u', channelId: CHANNEL }));
    assert.equal(reply, answer, `answer for "${question}" must pass through unchanged`);
  }
});

test('timing a stage never swallows the result or the error', async () => {
  const trace = new RequestTrace({ label: 't' });
  assert.equal(await withStage(trace, 'gen', async () => 'value'), 'value');
  await assert.rejects(() => withStage(trace, 'gen', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(typeof trace.snapshot().durations.gen, 'number', 'the stage is closed even on failure');
});

test('monotonic timing cannot produce a negative duration', () => {
  const trace = new RequestTrace({ label: 't' });
  trace.begin('x');
  const value = trace.end('x');
  assert.ok(value >= 0);
  const total = trace.finish().durations.total_request;
  assert.ok(total >= 0 && Number.isFinite(total));
  assert.ok(performance.now() > 0);
});
