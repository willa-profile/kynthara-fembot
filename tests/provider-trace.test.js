'use strict';

/*
 * The provider trace must describe calls that happened (PR #45).
 *
 * The bug: `switchedTo` was read from `diagnostics.escalation`, and that field
 * records escalation *intent*. A turn the router sent to the cloud and the quota
 * refused therefore produced a trace claiming a switch to the cloud, for a turn
 * in which no cloud request was ever made. The trace is the operator's only
 * evidence of where an answer came from, so a trace that claims a call that did
 * not happen is worse than no trace at all.
 *
 * The rule now: a transition is derived from recorded attempts, and a call only
 * counts as an attempt when the client says it opened a connection. An attempt
 * that was cancelled before dispatch is visible in `calls` but is not counted as
 * a provider that was tried.
 *
 * No key, no network, no paid request.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReplyEngine, providerTrace } = require('../src/ai/reply-engine');

const silent = { info() {}, warn() {}, debug() {}, error() {} };

const GORBACHEV = 'Михаил Горбачёв — последний генеральный секретарь ЦК КПСС и первый президент СССР, инициатор перестройки.';
const BISMARCK = 'Отто фон Бисмарк — первый канцлер Германской империи, объединивший немецкие земли и проводивший политику «железа и крови».';

function makeEngine({ failLocal = null, failCloud = null, cloudEnabled = true, settings = {}, logger = silent } = {}) {
  const calls = { local: 0, cloud: 0 };
  const engine = new ReplyEngine({
    logger,
    generator: { generate: () => 'generated' },
    settings: {
      aiEnabled: true,
      ollamaModel: 'qwen3.5:4b',
      kynthara: { enabled: false, mode: 'off' },
      knowledgeEnabled: false,
      truthCheckEnabled: false,
      cloudAiEnabled: cloudEnabled,
      geminiModel: 'gemini-3.8-flash',
      ...settings,
    },
    client: {
      check: async (model) => ({ ok: true, model }),
      chat: async () => {
        calls.local += 1;
        if (failLocal) throw failLocal;
        return { text: BISMARCK, doneReason: 'stop', metrics: {} };
      },
    },
    cloudClient: cloudEnabled ? {
      configured: true,
      available: () => true,
      describe: () => ({ configured: true, model: 'gemini-3.8-flash', host: 'generativelanguage.googleapis.com' }),
      check: async () => ({ ok: true, model: 'gemini-3.8-flash' }),
      chat: async () => {
        calls.cloud += 1;
        if (failCloud) throw failCloud;
        return { text: GORBACHEV, doneReason: 'stop', metrics: { prompt_eval_count: 180, eval_count: 24 } };
      },
    } : null,
  });
  return { engine, calls };
}

/** An error shaped the way the cloud client throws one. */
function geminiError(code = 'GEMINI_HTTP_ERROR', status = 400) {
  return Object.assign(new Error(`Gemini HTTP ${status}: provider message redacted (${code})`), {
    code,
    status,
    category: 'HTTP_ERROR',
    dispatched: true,
  });
}

// ------------------------------------------------ one turn, one honest record ---

test('a cloud turn refused by the quota never claims a switch to the cloud', async () => {
  const { engine, calls } = makeEngine({ settings: { cloudUserLimit: 1 } });
  await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'quota-user', channelId: 'c-1', correlationId: 'm-1' });
  await engine.generate({ text: 'Кто такой Михаил Горбачёв?', authorId: 'quota-user', channelId: 'c-2', correlationId: 'm-2' });

  assert.equal(calls.cloud, 1, 'the second turn never reached the provider');
  const trace = engine.getProviderStatus().cloud.lastTrace;
  assert.equal(trace.chosen, 'cloud', 'the routing decision is still reported');
  assert.equal(trace.skipped, 'user-limit', 'and it is reported as skipped');
  assert.equal(trace.switched, false, 'no switch happened');
  assert.equal(trace.switchedTo, null);
  assert.equal(trace.switchReason, null);
  assert.deepEqual(trace.attempted, ['local']);
  assert.deepEqual(trace.succeeded, ['local']);
  assert.ok(trace.calls.every((call) => call.provider !== 'cloud'), 'no cloud call is recorded');
  assert.equal(trace.final, 'local');
});

test('a turn where the cloud is switched off never claims a switch either', async () => {
  const { engine, calls } = makeEngine({ cloudEnabled: false });
  await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'u1', channelId: 'c-1', correlationId: 'm-3' });

  assert.equal(calls.cloud, 0);
  const trace = engine.getProviderStatus().cloud.lastTrace;
  assert.equal(trace.chosen, 'local');
  assert.equal(trace.reason, 'cloud-disabled');
  assert.equal(trace.switched, false);
  assert.equal(trace.switchedTo, null);
  assert.deepEqual(trace.attempted, ['local']);
  assert.equal(trace.final, 'local');
});

test('a cloud call that failed and fell back to the local model is a real switch', async () => {
  const { engine, calls } = makeEngine({ failCloud: geminiError('GEMINI_HTTP_ERROR', 400) });
  await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'u1', channelId: 'c-1', correlationId: 'm-4' });

  assert.equal(calls.cloud, 1);
  assert.equal(calls.local, 1);
  const trace = engine.getProviderStatus().cloud.lastTrace;
  assert.equal(trace.chosen, 'cloud');
  assert.equal(trace.skipped, null, 'the cloud was not skipped');
  assert.equal(trace.switched, true);
  assert.equal(trace.switchedTo, 'local');
  assert.equal(trace.switchReason, 'GEMINI_HTTP_ERROR', 'the reason is the code that ended the cloud call');
  assert.deepEqual(trace.attempted, ['cloud', 'local']);
  assert.deepEqual(trace.failed, ['cloud']);
  assert.deepEqual(trace.succeeded, ['local']);
  assert.equal(trace.calls[0].provider, 'cloud');
  assert.equal(trace.calls[0].dispatched, true);
  assert.equal(trace.calls[0].httpStatus, 400);
  assert.equal(trace.final, 'local', 'the answer came from the local model');
});

test('a cloud call that succeeded is not a switch and is reported as the answer', async () => {
  const { engine, calls } = makeEngine();
  await engine.generate({ text: 'Что такое SQL Injection?', authorId: 'u1', channelId: 'c-1', correlationId: 'm-5' });

  assert.equal(calls.cloud, 1);
  assert.equal(calls.local, 0);
  const trace = engine.getProviderStatus().cloud.lastTrace;
  assert.equal(trace.chosen, 'cloud');
  assert.equal(trace.switched, false);
  assert.equal(trace.switchedTo, null);
  assert.deepEqual(trace.attempted, ['cloud']);
  assert.deepEqual(trace.succeeded, ['cloud']);
  assert.deepEqual(trace.failed, []);
  assert.equal(trace.final, 'cloud');
});

test('a trace is rebuilt for every message, so a stale one cannot answer for the next', async () => {
  const { engine } = makeEngine({ failCloud: geminiError('GEMINI_CONNECTION', 0) });
  await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'u1', channelId: 'c-1', correlationId: 'first' });
  assert.equal(engine.getProviderStatus().cloud.lastTrace.switched, true);

  const second = await engine.generate({ text: 'привет', authorId: 'u1', channelId: 'c-1', correlationId: 'second' });
  assert.ok(second.length > 0);
  const trace = engine.getProviderStatus().cloud.lastTrace;
  assert.equal(trace.id, 'second');
  assert.equal(trace.switched, false);
  assert.equal(trace.final, 'local');
});

// ------------------------------------ the cases that only the record can show ---

test('an escalation that was decided and then skipped is not a cloud call', () => {
  const trace = providerTrace({
    attempts: [{ provider: 'local', outcome: 'QUALITY_REJECTED', httpMs: 900, dispatched: true }],
    provider: { chosen: 'local', reason: 'chat-short', reserved: false, skipped: null },
    // The escalation block says the router *wanted* the cloud; the budget said no.
    escalation: { skipped: 'global-limit', reason: 'quality-rejection' },
  }, 'c-1');

  assert.equal(trace.escalationSkipped, 'global-limit');
  assert.equal(trace.switched, false, 'intent is not evidence');
  assert.equal(trace.switchedTo, null);
  assert.equal(trace.attempted.length, 1);
  assert.equal(trace.attempted[0], 'local');
  assert.equal(trace.calls[0].outcome, 'QUALITY_REJECTED');
  // Nothing answered: the local reply was rejected and the escalation was
  // refused, so the user gets the honest fallback rather than a provider answer.
  assert.equal(trace.final, 'none');
  assert.ok(!trace.calls.some((call) => call.provider === 'cloud'), 'no cloud call is invented');
});

test('a request cancelled before dispatch is recorded but never counted as an attempt', () => {
  const trace = providerTrace({
    cancelled: true,
    attempts: [{ provider: 'cloud', outcome: 'GEMINI_CANCELLED', httpMs: 0, dispatched: false, abortReason: 'caller' }],
    provider: { chosen: 'cloud', reason: 'factual-question', reserved: true, skipped: null },
  }, 'c-2');

  assert.equal(trace.cancelled, true);
  assert.equal(trace.calls.length, 1, 'the cancelled call is visible');
  assert.equal(trace.calls[0].dispatched, false);
  assert.deepEqual(trace.attempted, [], 'nothing reached the provider');
  assert.equal(trace.switched, false);
  assert.equal(trace.final, 'none', 'no provider answered');
});

test('several attempts across two providers produce one honest transition', () => {
  const trace = providerTrace({
    attempts: [
      { provider: 'local', outcome: 'QUALITY_REJECTED', httpMs: 700, dispatched: true },
      { provider: 'local', outcome: 'RESPONSE_TOO_WEAK', httpMs: 640, dispatched: true },
      { provider: 'cloud', outcome: 'GEMINI_TIMEOUT', httpMs: 20_000, dispatched: true, timeoutMs: 20_000 },
      { provider: 'local', outcome: 'response-received', httpMs: 800, dispatched: true },
    ],
    provider: { chosen: 'local', reason: 'chat-short' },
    escalation: { reason: 'quality-rejection', trigger: 'QUALITY_REJECTED' },
  }, 'c-3');

  assert.equal(trace.attempts, 4);
  // Every provider that was really called is visible, including the cloud that
  // timed out: an escape to the cloud that failed is not erased from the record.
  assert.deepEqual(trace.attempted, ['local', 'cloud']);
  assert.deepEqual(trace.failed, ['local', 'cloud']);
  assert.deepEqual(trace.succeeded, ['local']);
  // The turn started and finished on the same provider. `switched` describes the
  // net transition (first call -> answering call), so a trip to the cloud and
  // back is not reported as a permanent switch; the trip itself stays visible in
  // `calls`, `attempted` and `failed` above.
  assert.equal(trace.switched, false);
  assert.equal(trace.switchedTo, null);
  assert.equal(trace.switchReason, null);
  assert.equal(trace.final, 'local');
});

test('a local failure followed by a successful cloud escalation names the cloud', () => {
  const trace = providerTrace({
    attempts: [
      { provider: 'local', outcome: 'QUALITY_REJECTED', httpMs: 640, dispatched: true },
      { provider: 'cloud', outcome: 'response-received', httpMs: 1_100, dispatched: true },
    ],
    provider: { chosen: 'local', reason: 'chat-short' },
    cloud: { provider: 'cloud', reserved: true, skipped: null },
    escalation: { reason: 'quality-rejection' },
  }, 'c-4');

  assert.equal(trace.switched, true);
  assert.equal(trace.switchedTo, 'cloud');
  assert.equal(trace.switchReason, 'QUALITY_REJECTED');
  assert.equal(trace.final, 'cloud');
});

test('an unavailable cloud that left the local model answering is not a switch to the cloud', () => {
  const trace = providerTrace({
    attempts: [{ provider: 'local', outcome: 'response-received', httpMs: 400, dispatched: true }],
    provider: { chosen: 'cloud', reason: 'factual-question', reserved: false, skipped: 'GEMINI_AUTHENTICATION_ERROR' },
  }, 'c-5');

  assert.equal(trace.chosen, 'cloud');
  assert.equal(trace.skipped, 'GEMINI_AUTHENTICATION_ERROR', 'the refusal keeps its cause');
  assert.equal(trace.switched, false);
  assert.equal(trace.switchedTo, null);
  assert.deepEqual(trace.attempted, ['local']);
  assert.equal(trace.final, 'local');
});

test('an empty record says nothing happened rather than guessing', () => {
  const trace = providerTrace({});
  assert.equal(trace.attempts, 0);
  assert.deepEqual(trace.calls, []);
  assert.deepEqual(trace.attempted, []);
  assert.equal(trace.switched, false);
  assert.equal(trace.switchedTo, null);
  assert.equal(trace.final, 'not-called');
  // A missing result object must not throw: the log line runs in a `finally`.
  assert.doesNotThrow(() => providerTrace(null));
  assert.equal(providerTrace(null).final, 'not-called');
});
