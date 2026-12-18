'use strict';

/**
 * Concurrency contracts for the reply engine's single-generation gate.
 *
 * Deterministic: no network, no local Ollama. The gate itself is exercised
 * directly, which is where queue depth, timeout and cancellation live.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReplyEngine } = require('../src/ai/reply-engine');

const logger = { info() {}, warn() {}, error() {}, debug() {} };

function makeEngine() {
  return new ReplyEngine({
    logger,
    generator: { generate: () => 'fallback' },
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b' },
    client: { chat: async () => ({ message: { content: 'ok' } }), check: async () => true },
  });
}

const admission = (extra = {}) => ({ outcome: null, authorId: 'user-1', channelId: 'c-1', ...extra });

test('the first caller acquires the single generation slot immediately', async () => {
  const engine = makeEngine();
  const first = admission();
  assert.equal(await engine.acquireGeneration(first), true);
  assert.equal(first.outcome, 'admitted');
  assert.equal(engine.generationQueue.length, 0);
});

test('waiting is bounded: two queue, the third is rejected as queue-full', async () => {
  const engine = makeEngine();
  await engine.acquireGeneration(admission());

  const second = admission();
  const third = admission();
  const waitSecond = engine.acquireGeneration(second);
  const waitThird = engine.acquireGeneration(third);
  assert.equal(engine.generationQueue.length, 2, 'at most two callers wait');

  const fourth = admission();
  const admitted = await engine.acquireGeneration(fourth);
  assert.equal(admitted, false);
  assert.equal(fourth.outcome, 'queue-full');
  assert.equal(engine.generationQueue.length, 2, 'the queue never grows past its bound');

  // Drop both waiters so no 30s queue timer outlives the test.
  engine.cancelRequest({ authorId: 'user-1', channelId: 'c-1' });
  assert.deepEqual(await Promise.all([waitSecond, waitThird]), [false, false]);
});

test('releasing the slot hands it to the next waiter and keeps the gate usable', async () => {
  const engine = makeEngine();
  await engine.acquireGeneration(admission());

  const waiter = admission();
  const waiting = engine.acquireGeneration(waiter);

  engine.releaseGeneration();
  assert.equal(await waiting, true, 'the waiter is admitted on release');
  assert.equal(waiter.outcome, 'admitted');
  assert.equal(engine.generationQueue.length, 0);

  engine.releaseGeneration();
  const later = admission();
  assert.equal(await engine.acquireGeneration(later), true, 'the gate is free again, not stuck busy');
});

test('a cancelled waiter resolves false, leaves the queue, and never consumes the slot', async () => {
  const engine = makeEngine();
  await engine.acquireGeneration(admission());

  const waiter = admission({ authorId: 'user-1', channelId: 'c-1' });
  const waiting = engine.acquireGeneration(waiter);

  engine.cancelRequest({ authorId: 'user-1', channelId: 'c-1' });
  assert.equal(await waiting, false);
  assert.equal(waiter.outcome, 'cancelled');
  assert.equal(engine.generationQueue.length, 0);

  // The active slot is still held, then released normally.
  engine.releaseGeneration();
  assert.equal(engine.generationQueue.length, 0);
});

test('a waiter that waits too long times out instead of blocking forever', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const engine = makeEngine();
  await engine.acquireGeneration(admission());

  const waiter = admission();
  const waiting = engine.acquireGeneration(waiter);
  t.mock.timers.tick(30_000);

  assert.equal(await waiting, false);
  assert.equal(waiter.outcome, 'queue-timeout');
  assert.equal(engine.generationQueue.length, 0, 'the timed-out entry is removed from the queue');
});

test('twelve simultaneous callers never over-admit and never crash', async () => {
  const engine = makeEngine();
  const calls = Array.from({ length: 12 }, () => {
    const a = { outcome: null, authorId: 'burst-user', channelId: 'c-burst' };
    const pending = engine.acquireGeneration(a);
    return { a, pending };
  });

  assert.equal(engine.generationQueue.length, 2, 'the queue stays at its bound under a burst');

  for (const call of calls) {
    if (call.a.outcome === 'queue-full') assert.equal(await call.pending, false);
  }
  // Note: admission.outcome is initialised to 'admitted' on entry, so waiters
  // carry it too. The meaningful invariants are the busy flag, the bounded
  // queue, and how many callers were rejected outright.
  assert.equal(engine.generationBusy, true, 'exactly one generation holds the slot');
  assert.equal(calls.filter((c) => c.a.outcome === 'queue-full').length, 9);
  assert.equal(engine.generationQueue.length + 1 + 9, 12, 'every caller is accounted for once');

  // Drop the two waiters so no 30s queue timer outlives the test.
  engine.cancelRequest({ authorId: 'burst-user', channelId: 'c-burst' });
  const settled = await Promise.all(calls.map((c) => c.pending));
  assert.ok(settled.every((value) => typeof value === 'boolean'));
  assert.equal(engine.generationQueue.length, 0);
});

test('an admission queued without an author is still cancellable', async () => {
  // Defensive: the two production call sites always pass a normalised
  // authorId, but an optional-argument caller used to create a queue entry
  // that cancelRequest could never match, so it would hold a 30s timer.
  const engine = makeEngine();
  await engine.acquireGeneration({ outcome: null, channelId: 'c-2' });

  const waiter = { outcome: null, channelId: 'c-2' };
  const waiting = engine.acquireGeneration(waiter);

  assert.equal(engine.cancelRequest({ authorId: '', channelId: 'c-2' }), true);
  assert.equal(await waiting, false);
  assert.equal(waiter.outcome, 'cancelled');
  assert.equal(engine.generationQueue.length, 0);
});
