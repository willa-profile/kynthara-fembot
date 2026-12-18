'use strict';

/*
 * Provider diagnostics must never carry the provider's own words (PR #45).
 *
 * The failure this fixes was not cosmetic. `Gemini HTTP 400: <body>` put the
 * provider's sentence - which routinely quotes the request it rejected - into
 * `error.message`, into `client.lastErrorDiagnostics`, into `/cloudtest`, into
 * `getProviderStatus().cloud.lastFailure`, into the `get_runtime_status` tool
 * result and into the runtime log. Pattern-based redaction cannot fix that:
 * the leaking text is unknown in advance, so a finite list of shapes only
 * removes what somebody already thought of.
 *
 * Every test here plants a canary string that no regex in this project knows
 * anything about, then asserts the canary is absent from every surface a user,
 * an operator or the audit trail can read - while the *safe* metadata (category,
 * HTTP status, model id, finish reason) survives, because a diagnostic that says
 * nothing is not a fix either.
 *
 * No key, no network: the transport is a double and the canary is synthetic.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  GeminiClient,
  readInteraction,
} = require('../src/ai/providers/gemini');
const { OllamaClient } = require('../src/ai/ollama');
const { ReplyEngine } = require('../src/ai/reply-engine');
const {
  STATIC_ERROR_TEXT,
  UNKNOWN_ERROR_TEXT,
  failureSummary,
  sanitizeProviderDiagnostics,
  sanitizeRoutingDiagnostics,
  staticErrorText,
} = require('../src/ai/providers/diagnostics');
const { createCloudTestCommand, formatDiagnostics, formatReport } = require('../src/commands/cloudtest');
const { formatCurrent, formatRuntimeStatus } = require('../src/commands/model');

const silent = { info() {}, warn() {}, debug() {}, error() {} };
const KEY = 'test-key-not-a-real-credential';
const MODEL = 'gemini-3.5-flash-lite';

// A string shaped like nothing this project can filter: not a key, not a URL,
// not a phone number, just prose that a provider echoed back to us.
const CANARY = 'CANARY-ECHO-9f3a: пользователь спросил про «секретный» фрагмент 77';
const GORBACHEV = 'Михаил Горбачёв — последний генеральный секретарь ЦК КПСС и первый президент СССР, инициатор перестройки.';

/** True when the canary, or any distinctive piece of it, is present. */
function leaks(value) {
  if (value === null || value === undefined) return false;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return false;
  // Distinctive pieces of the canary only. Bare digits would collide with
  // ordinary metadata such as a timestamp, and a flaky guard is not a guard.
  return text.includes('CANARY-ECHO-9f3a') || text.includes('секретный') || text.includes('фрагмент 77');
}

function response(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    json: async () => body,
  };
}

function geminiWith(fetchImpl, overrides = {}) {
  return new GeminiClient({ apiKey: KEY, model: MODEL, fetchImpl, timeoutMs: 2_000, ...overrides });
}

/** A body that carries the provider's prose in every place it has ever appeared. */
function poisonedBody({ status = 400, reason = 'API_KEY_INVALID' } = {}) {
  return {
    error: {
      code: status,
      status: 'INVALID_ARGUMENT',
      message: CANARY,
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com', metadata: { prompt: CANARY } }],
    },
    promptFeedback: { blockReason: 'OTHER', blockReasonMessage: CANARY },
    candidates: [{ content: { parts: [] }, finishReason: 'OTHER', safetyRatings: [{ blocked: true, note: CANARY }] }],
    note: CANARY,
  };
}

// ------------------------------------------------------------- the allowlist ---

test('the sanitiser keeps allowlisted metadata and drops everything else', () => {
  const clean = sanitizeProviderDiagnostics({
    provider: 'gemini',
    transport: 'generateContent',
    httpStatus: 429,
    providerCode: 'RESOURCE_EXHAUSTED',
    providerReason: 'RATE_LIMIT_EXCEEDED',
    model: 'gemini-3.5-flash-lite',
    finishReason: 'SAFETY',
    blockReason: 'OTHER',
    blockReasonMessage: CANARY,
    message: CANARY,
    error: CANARY,
    detail: CANARY,
    elapsedMs: 812,
    candidates: 2,
    usage: { promptTokens: 120, outputTokens: 0, totalTokens: 120, note: CANARY },
    nested: { body: CANARY },
  }, { provider: 'gemini' });

  assert.equal(clean.httpStatus, 429);
  assert.equal(clean.providerCode, 'RESOURCE_EXHAUSTED');
  assert.equal(clean.providerReason, 'RATE_LIMIT_EXCEEDED');
  assert.equal(clean.model, 'gemini-3.5-flash-lite');
  assert.equal(clean.finishReason, 'SAFETY');
  assert.equal(clean.blockReason, 'OTHER');
  assert.equal(clean.elapsedMs, 812);
  assert.deepEqual(clean.usage, { promptTokens: 120, outputTokens: 0, totalTokens: 120 });
  assert.equal(clean.blockReasonMessage, undefined, 'the block reason message is not a field');
  assert.equal(clean.message, undefined);
  assert.equal(clean.nested, undefined);
  assert.ok(!leaks(clean), 'no fragment of the provider sentence survives');
});

test('a diagnostics object is frozen, so nothing can attach prose to it later', () => {
  const clean = sanitizeProviderDiagnostics({ provider: 'gemini', httpStatus: 500 });
  assert.ok(Object.isFrozen(clean));
  assert.throws(() => { clean.blockReasonMessage = CANARY; }, TypeError);
  assert.ok(!leaks(clean));
});

test('free text cannot pass as a code, a model id or a provider name', () => {
  const clean = sanitizeProviderDiagnostics({
    provider: CANARY,
    transport: CANARY,
    httpStatus: 'HTTP 400 (bad request)',
    providerCode: 'the key is invalid, said the provider',
    model: 'gemini 3.5 flash-lite: <html>',
    finishReason: CANARY,
  }) ?? {};
  assert.equal(clean.provider, undefined);
  assert.equal(clean.transport, undefined);
  assert.equal(clean.httpStatus, undefined);
  assert.equal(clean.providerCode, undefined);
  assert.equal(clean.model, undefined);
  assert.equal(clean.finishReason, undefined);
  assert.ok(!leaks(clean));
});

test('every user-facing description is ours, not the provider\'s', () => {
  for (const [code, text] of Object.entries(STATIC_ERROR_TEXT)) {
    assert.doesNotMatch(text, /CANARY|provider said|failed to load/u);
    assert.equal(staticErrorText(code), text, `${code} has a fixed sentence`);
  }
  assert.equal(staticErrorText('GEMINI_SOMETHING_NEW'), UNKNOWN_ERROR_TEXT);
  assert.ok(!leaks(UNKNOWN_ERROR_TEXT));
});

// ------------------------------------------------------- the Gemini transport ---

test('a provider sentence never reaches the thrown Gemini error', async () => {
  const client = geminiWith(async () => response(400, poisonedBody()));
  const error = await client.chat([{ role: 'user', content: 'привет' }]).catch((failure) => failure);

  assert.equal(error.code, 'GEMINI_HTTP_ERROR');
  assert.equal(error.status, 400);
  assert.ok(!leaks(error.message), `the message carries no provider prose: ${error.message}`);
  assert.match(error.message, /redacted/u, 'the operator can see that something was withheld');
  assert.ok(!leaks(error.diagnostics), 'the attached diagnostics are rebuilt, not trimmed');
  assert.equal(error.diagnostics.httpStatus, 400);
  assert.equal(error.diagnostics.providerCode, 'INVALID_ARGUMENT');
  assert.equal(error.diagnostics.model, MODEL);
  assert.ok(!leaks(error), 'nothing on the error object carries the canary');
});

test('the client\'s own state keeps codes after a failure, not the body', async () => {
  const client = geminiWith(async () => response(403, poisonedBody({ status: 403, reason: 'API_KEY_INVALID' })));
  await client.chat([{ role: 'user', content: 'привет' }]).catch(() => {});
  assert.equal(client.lastError, 'GEMINI_AUTHENTICATION_ERROR');
  assert.ok(!leaks(client.lastErrorDiagnostics));
  assert.ok(!leaks(client.describe()), 'describe() is printed by /model and startup logs');
});

test('/cloudtest reports the category and the status, never the sentence', async () => {
  const client = geminiWith(async () => response(400, poisonedBody()));
  const result = await client.check().catch(() => null);
  // `check()` reports failure instead of throwing, so the canary must be absent
  // from the returned object rather than from an exception.
  const report = result ?? { ok: false };
  assert.equal(report.ok, false);
  assert.equal(report.code, 'GEMINI_HTTP_ERROR');
  assert.ok(!leaks(report), `the check result is clean: ${JSON.stringify(report)}`);
  assert.equal(report.details.httpStatus, 400);
  assert.equal(report.error, STATIC_ERROR_TEXT.GEMINI_HTTP_ERROR, 'the description is a fixed sentence');
});

test('an interaction failure keeps its code and drops the provider message', () => {
  const data = {
    status: 'failed',
    errors: [{ code: 'INVALID_ARGUMENT', message: CANARY }],
  };
  let thrown = null;
  try {
    readInteraction(data, { model: MODEL, httpStatus: 400, startedAt: 0, transport: 'interactions' });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, 'a failed interaction still throws');
  assert.equal(thrown.code, 'GEMINI_HTTP_ERROR');
  assert.equal(thrown.status, 'failed', 'the interaction state is kept as-is');
  assert.equal(thrown.diagnostics.httpStatus, 400);
  assert.ok(!leaks(thrown.message), `the interaction error is clean: ${thrown.message}`);
  assert.match(thrown.message, /redacted/u);
  assert.ok(!leaks(thrown.diagnostics));
});

test('a blocked response keeps blockReason and never blockReasonMessage', async () => {
  const body = {
    promptFeedback: { blockReason: 'SAFETY', blockReasonMessage: CANARY },
    candidates: [{ content: { parts: [{ text: 'нет' }] }, finishReason: 'SAFETY' }],
  };
  const client = geminiWith(async () => response(200, body));
  const result = await client.chat([{ role: 'user', content: 'привет' }], { returnDetails: true }).catch((error) => error);
  const details = result?.diagnostics ?? result?.details ?? null;
  const surface = JSON.stringify(result, (key, value) => (typeof value === 'function' ? undefined : value));
  assert.ok(!leaks(surface), 'the returned details are clean');
  if (details) assert.equal(details.blockReason, 'SAFETY');
});

// ------------------------------------------------------------- the Ollama side ---

test('the Ollama server\'s own message is not delivered to the user', async () => {
  const client = new OllamaClient({
    model: 'qwen3.5:4b',
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({ error: CANARY }) }),
  });
  const error = await client.chat([{ role: 'user', content: 'привет' }]).catch((failure) => failure);
  assert.equal(error.code, 'OLLAMA_HTTP');
  assert.equal(error.status, 500);
  assert.ok(!leaks(error.message), `the Ollama error is clean: ${error.message}`);
  assert.match(error.message, /redacted/u);
});

// -------------------------------------------------- what the operator surfaces ---

/**
 * An engine whose cloud client fails exactly the way the real client fails.
 *
 * The error is produced by the real `GeminiClient` over a poisoned transport, so
 * the diagnostics under test are the ones production would build - then handed
 * to a stub that throws it. The stub also reports a healthy probe, which keeps
 * the readiness gate out of the way: the point here is what the *generation*
 * failure leaves on the operator surfaces.
 */
function engineWithCloud(fetchImpl, { logger = silent } = {}) {
  const real = new GeminiClient({ apiKey: KEY, model: MODEL, fetchImpl, timeoutMs: 2_000, logger });
  let captured = null;
  const capture = async () => {
    if (!captured) captured = { error: await real.chat([{ role: 'user', content: 'ping' }]).catch((failure) => failure) };
    return captured;
  };
  const cloud = {
    configured: true,
    get keyPresent() { return true; },
    available: () => true,
    describe: () => ({ configured: true, model: MODEL, host: 'generativelanguage.googleapis.com' }),
    check: async () => ({ ok: true, model: MODEL }),
    chat: async () => { throw (await capture()).error; },
  };
  const engine = new ReplyEngine({
    logger,
    generator: { generate: () => 'generated' },
    settings: {
      aiEnabled: true,
      ollamaModel: 'qwen3.5:4b',
      kynthara: { enabled: false, mode: 'off' },
      knowledgeEnabled: false,
      truthCheckEnabled: false,
      cloudAiEnabled: true,
      geminiModel: MODEL,
    },
    client: {
      check: async (model) => ({ ok: true, model }),
      chat: async () => ({ text: GORBACHEV, doneReason: 'stop', metrics: {} }),
    },
    cloudClient: cloud,
  });
  return { engine, cloud, real };
}

test('lastFailure, /model and the runtime status keep codes and lose the sentence', async () => {
  const logs = [];
  const logger = { info: (line) => logs.push(String(line)), warn: (line) => logs.push(String(line)), debug() {}, error() {} };
  const { engine } = engineWithCloud(async () => response(400, poisonedBody()), { logger });

  await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'u1', channelId: 'c1', correlationId: 'm-canary' });
  // The terminal shape: the cloud failed and there was no local model to fall
  // back to, so the cloud error itself is what `handleFailure` is given.
  engine.handleFailure(await engine.cloud.chat([]).catch((error) => error));

  const status = engine.getProviderStatus();
  assert.ok(!leaks(status), 'the whole provider status is clean');
  assert.equal(status.cloud.lastFailure.code, 'GEMINI_HTTP_ERROR');
  assert.equal(status.cloud.lastFailure.httpStatus, 400);
  assert.equal(status.cloud.lastFailure.source, 'generation');
  assert.equal(status.cloud.lastFailure.diagnostics.httpStatus, 400);
  assert.ok(!leaks(status.cloud.lastFailure.diagnostics));

  const runtime = engine.getRuntimeStatus();
  assert.ok(!leaks(runtime), 'the runtime status is clean');
  assert.ok(!leaks(engine.getModelLifecycle()));

  // `/model current` renders exactly these two calls.
  const modelStatus = engine.getModelStatus();
  const modelText = formatCurrent({ id: modelStatus.id, displayName: modelStatus.id }, modelStatus);
  const runtimeText = formatRuntimeStatus({ id: modelStatus.id }, runtime);
  assert.ok(!leaks(modelText), `the /model block is clean: ${modelText}`);
  assert.ok(!leaks(runtimeText), `the runtime block is clean: ${runtimeText}`);

  assert.ok(logs.length > 0);
  assert.ok(!leaks(logs.join('\n')), 'the audit trail carries codes and timings, never provider prose');
});

test('/cloudtest prints the failure category and never the provider body', async () => {
  const { engine } = engineWithCloud(async () => response(400, poisonedBody()));
  const report = await engine.cloudTest({ timeoutMs: 2_000 });

  assert.equal(report.ok, false);
  assert.equal(report.code, 'GEMINI_HTTP_ERROR');
  assert.ok(!leaks(report), 'the report object is clean');
  assert.ok(!leaks(formatReport(report)), 'the rendered report is clean');
  assert.ok(!leaks(engine.getProviderStatus().cloud.lastFailure));

  // Defense in depth: the formatter re-filters whatever it is handed.
  assert.deepEqual(formatDiagnostics({ message: CANARY, blockReasonMessage: CANARY }), []);
  assert.deepEqual(formatDiagnostics({ message: CANARY, providerCode: 'INVALID_ARGUMENT', blockReason: 'OTHER' }),
    ['blockReason: OTHER', 'код провайдера: INVALID_ARGUMENT']);
});

test('a failure summary is codes only, even when handed a raw body', () => {
  const summary = failureSummary(Object.assign(new Error(CANARY), {
    code: 'GEMINI_HTTP_ERROR',
    status: 400,
    diagnostics: { providerCode: 'INVALID_ARGUMENT', httpStatus: 400, message: CANARY, blockReasonMessage: CANARY },
  }), { provider: 'gemini', source: 'generation' });
  assert.ok(!leaks(summary));
  assert.equal(summary.code, 'GEMINI_HTTP_ERROR');
  assert.equal(summary.httpStatus, 400);
  assert.equal(summary.diagnostics.providerCode, 'INVALID_ARGUMENT');
  // Even a whole poisoned body attached to the error is rebuilt, not trimmed.
  const raw = failureSummary(Object.assign(new Error(CANARY), { code: 'GEMINI_HTTP_ERROR', status: 400, diagnostics: poisonedBody() }),
    { provider: 'gemini' });
  assert.ok(!leaks(raw));
});

test('the routing log is rebuilt from our own tokens', () => {
  const clean = sanitizeRoutingDiagnostics({
    request: 'text',
    provider: { chosen: 'cloud', reason: 'factual-question', skipped: 'user-limit', reserved: false },
    cloud: { failed: 'GEMINI_HTTP_ERROR', fellBackTo: 'local', note: CANARY },
    escalation: { skipped: 'user-limit', reason: 'quality-rejection', trigger: 'QUALITY_REJECTED' },
    attempts: [{ provider: 'cloud', outcome: 'GEMINI_HTTP_ERROR', httpMs: 41, httpStatus: 400, dispatched: true, note: CANARY }],
    cancelled: false,
  });
  assert.equal(clean.provider.chosen, 'cloud');
  assert.equal(clean.cloud.failed, 'GEMINI_HTTP_ERROR');
  assert.equal(clean.escalation.skipped, 'user-limit');
  assert.equal(clean.attempts[0].httpStatus, 400);
  assert.ok(!leaks(clean));
});

// --------------------------------------------------------------- the command ---

test('/cloudtest as a command renders categories, not the body', async () => {
  const { engine } = engineWithCloud(async () => response(400, poisonedBody()));
  const command = createCloudTestCommand({ replyEngine: engine, getOwnerIds: () => ['owner-1'], cooldownMs: 0 });
  const replies = [];
  await command.execute({
    user: { id: 'owner-1' },
    guildId: 'g1',
    deferred: false,
    replied: false,
    memberPermissions: { has: (flag) => flag === 8n || flag === 'Administrator' },
    async deferReply() {},
    async reply(payload) { replies.push(typeof payload === 'string' ? payload : payload.content); return payload; },
    async editReply(payload) { replies.push(typeof payload === 'string' ? payload : payload.content); return payload; },
  });
  assert.equal(replies.length, 1);
  assert.ok(!leaks(replies[0]), `the command reply is clean: ${replies[0]}`);
  assert.match(replies[0], /GEMINI_HTTP_ERROR/u);
});
