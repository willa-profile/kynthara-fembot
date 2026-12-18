'use strict';

/*
 * Gemini provider reliability.
 *
 * These cases exist because the live deployment produced HTTP 503 and HTTP 499
 * in the AI Studio log and the client had no bounded answer to either:
 *
 *   503 ServiceUnavailable - the provider is temporarily unable to serve. It is
 *   worth another attempt, but three is enough; a storm of retries against an
 *   overloaded API makes the overload worse.
 *
 *   499 Client Closed Request - the provider telling us, in its own log, that
 *   the socket closed before the answer existed. That is the echo of *our*
 *   abort: a timeout we set, a stop the user asked for, or a shutdown. Naming it
 *   an outage would blame the provider for our decision, and retrying it would
 *   retry a decision.
 *
 * The waits below are data, not sleeps: the clock and the random source are
 * injected, so an assertion can say "500 ms, then 1 s, then 2 s" instead of
 * hoping.
 *
 * A local HTTP server is used where the point is the real transport (a real
 * socket, a real AbortController, real headers). A stubbed `fetch` is used where
 * the point is the policy. Neither is a live provider test, and neither claims
 * to be one.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const {
  DEFAULT_MAX_CONCURRENT,
  MAX_HTTP_ATTEMPTS,
  MAX_RETRY_DELAY_MS,
  MAX_TOTAL_RETRY_WAIT_MS,
  MIN_ATTEMPT_BUDGET_MS,
  GeminiClient,
  classifyStatus,
} = require('../src/ai/providers/gemini');

const KEY = 'test-key-not-a-real-credential';
const MODEL = 'gemini-3.5-flash-lite';
const MESSAGES = [
  { role: 'system', content: 'You are FemBot.' },
  { role: 'user', content: 'Who was Bismarck?' },
];
const ANSWER = {
  candidates: [{ content: { role: 'model', parts: [{ text: 'Otto von Bismarck.' }] }, finishReason: 'STOP' }],
  usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 },
};

function response(status, body = {}, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    json: async () => body,
  };
}

function transport(responses) {
  const queue = [...responses];
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    const next = queue.length > 1 ? queue.shift() : queue[0];
    if (typeof next === 'function') return next(url, init);
    if (next instanceof Error) throw next;
    return next;
  };
  return { fetchImpl, calls };
}

function clocked(responses, overrides = {}) {
  let now = 5_000_000;
  const waits = [];
  const { fetchImpl, calls } = transport(responses);
  const client = new GeminiClient({
    apiKey: KEY,
    model: MODEL,
    fetchImpl,
    timeoutMs: 30_000,
    minIntervalMs: 0,
    now: () => now,
    random: () => 0.5,
    waitImpl: (ms) => {
      waits.push(ms);
      now += ms;
      return undefined;
    },
    ...overrides,
  });
  return { client, calls, waits };
}

// ------------------------------------------------------------- 503 handling ---

test('a 503 followed by a good answer is delivered, and the retry is the same request', async () => {
  const { client, calls, waits } = clocked([response(503, { error: { status: 'UNAVAILABLE' } }), response(200, ANSWER)]);
  assert.equal(await client.chat(MESSAGES), 'Otto von Bismarck.');
  assert.equal(calls.length, 2);
  assert.deepEqual(waits, [500]);
  assert.deepEqual(calls[0].body, calls[1].body, 'the retry is not rebuilt or re-truncated');
  assert.equal(calls[0].url, calls[1].url);
  assert.ok(calls[0].init.headers['x-goog-api-key'], 'the key still travels in a header');
});

test('repeated 503 stops at the attempt ceiling and reports what it spent', async () => {
  const { client, calls, waits } = clocked([response(503, { error: { status: 'UNAVAILABLE' } })]);
  const error = await client.chat(MESSAGES).catch((caught) => caught);

  assert.equal(error.code, 'GEMINI_HTTP_ERROR');
  assert.equal(error.status, 503);
  assert.equal(calls.length, MAX_HTTP_ATTEMPTS);
  assert.deepEqual(waits, [500, 1000, 2000]);
  assert.equal(error.attempts, MAX_HTTP_ATTEMPTS);
  assert.equal(error.waitedMs, 3500);

  const stats = client.describe().stats;
  assert.equal(stats.attempts, MAX_HTTP_ATTEMPTS);
  assert.equal(stats.retries, MAX_HTTP_ATTEMPTS - 1);
  assert.equal(stats.failures, 1);
  assert.equal(stats.requests, 0);
});

test('the attempt ceiling is configurable but still bounded', () => {
  const { client } = clocked([response(200, ANSWER)], { maxAttempts: 99 });
  assert.equal(client.maxAttempts, MAX_HTTP_ATTEMPTS, 'a typo cannot raise the ceiling above the constant');
  const single = clocked([response(503)], { maxAttempts: 1 }).client;
  assert.equal(single.maxAttempts, 1);
  assert.equal(DEFAULT_MAX_CONCURRENT, 2);
});

// ------------------------------------------------------------ Retry-After -----

test('Retry-After in seconds is respected exactly, not shortened', async () => {
  const { client, waits, calls } = clocked([
    response(503, {}, { 'retry-after': '2' }),
    response(200, ANSWER),
  ]);
  assert.equal(await client.chat(MESSAGES), 'Otto von Bismarck.');
  assert.deepEqual(waits, [2000], 'the provider said two seconds and got two seconds');
  assert.equal(calls.length, 2);
});

test('Retry-After as an HTTP date is understood too', async () => {
  const date = new Date(Date.now() + 3_000).toUTCString();
  // The date form is relative to the wall clock, so this case keeps the real
  // clock and only replaces the waiting itself.
  const { client, waits } = clocked(
    [response(503, {}, { 'retry-after': date }), response(200, ANSWER)],
    { now: Date.now },
  );
  assert.equal(await client.chat(MESSAGES), 'Otto von Bismarck.');
  assert.equal(waits.length, 1);
  assert.ok(waits[0] >= 1_900 && waits[0] <= 3_100, `unexpected wait ${waits[0]}`);
});

test('a Retry-After longer than the call budget ends the call instead of waiting it out', async () => {
  const { client, calls, waits } = clocked([response(503, {}, { 'retry-after': '20' })], { timeoutMs: 9_000 });
  const error = await client.chat(MESSAGES).catch((caught) => caught);
  assert.equal(error.code, 'GEMINI_HTTP_ERROR');
  assert.equal(error.retryAfterMs, 8_000, 'the hint is capped at the delay ceiling');
  assert.equal(calls.length, 1, 'no attempt is started that could not finish');
  assert.deepEqual(waits, []);
});

test('the total retry wait has its own ceiling', async () => {
  const { client, calls, waits } = clocked([response(503, {}, { 'retry-after': '8' })], {
    timeoutMs: 60_000,
    retryBudgetMs: 5_000,
  });
  await client.chat(MESSAGES).catch(() => {});
  assert.ok(waits.reduce((sum, ms) => sum + ms, 0) <= 5_000, 'the retry budget is what bounds the waiting');
  assert.ok(calls.length >= 1 && calls.length <= MAX_HTTP_ATTEMPTS);
  assert.ok(MAX_TOTAL_RETRY_WAIT_MS >= 5_000);
});

// ------------------------------------------------------------------- 499 ------

test('499 is the provider echoing our abort: its own category, not an outage, no retry', async () => {
  assert.equal(classifyStatus(499), 'CLIENT_CLOSED');

  const { client, calls } = clocked([response(499, {})]);
  const error = await client.chat(MESSAGES).catch((caught) => caught);
  assert.equal(error.code, 'GEMINI_CLIENT_CLOSED');
  assert.equal(calls.length, 1, 'a closed connection is not retried');
  assert.equal(client.available(), true, 'our own abort must not pause the provider');
  assert.equal(client.describe().disabledReason, null);
});

// ----------------------------------------------------- timeout vs cancellation -

test('a timeout is our abort: TIMEOUT, with elapsed time and no retry', async () => {
  const { client, calls } = clocked([
    (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }),
  ]);
  const error = await client.chat(MESSAGES, { timeoutMs: 1_000 }).catch((caught) => caught);

  assert.equal(error.code, 'GEMINI_TIMEOUT');
  assert.equal(error.abortReason, 'timeout');
  assert.equal(typeof error.elapsedMs, 'number');
  assert.equal(calls.length, 1, 'the budget is spent, so there is nothing left to retry with');

  const describe = client.describe();
  assert.equal(describe.lastAbort.reason, 'timeout');
  assert.equal(describe.lastAbort.path, `/models/${MODEL}:generateContent`);
  assert.equal(describe.stats.timeouts, 1);
  assert.equal(describe.stats.retries, 0);
});

test('a deliberate cancellation is CANCELLED, never retried, and never counted as a timeout', async () => {
  const { client, calls } = clocked([
    (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }),
  ]);
  const controller = new AbortController();
  const pending = client.chat(MESSAGES, { signal: controller.signal, timeoutMs: 30_000 });
  // Abort while the request is on the wire, which is the case the 499 log entry
  // describes: an answer was expected and the client walked away.
  while (calls.length === 0) await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  const error = await pending.catch((caught) => caught);

  assert.equal(error.code, 'GEMINI_CANCELLED');
  assert.equal(error.abortReason, 'caller');
  assert.equal(calls.length, 1);
  assert.equal(client.describe().stats.aborted, 1);
  assert.equal(client.describe().stats.timeouts, 0);
});

test('an already-aborted signal sends nothing at all', async () => {
  const { client, calls } = clocked([response(200, ANSWER)]);
  const controller = new AbortController();
  controller.abort();
  const error = await client.chat(MESSAGES, { signal: controller.signal }).catch((caught) => caught);
  assert.equal(error.code, 'GEMINI_CANCELLED');
  assert.equal(calls.length, 0, 'no request leaves the machine');
  assert.equal(client.describe().stats.attempts, 0);
});

// --------------------------------------------------- concurrency and pacing ---

test('the concurrency ceiling holds, and the waiters are served in order', async () => {
  let active = 0;
  let peak = 0;
  const releases = [];
  const fetchImpl = async () => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise((resolve) => releases.push(resolve));
    active -= 1;
    return response(200, ANSWER);
  };
  const client = new GeminiClient({
    apiKey: KEY, model: MODEL, fetchImpl, timeoutMs: 30_000, maxConcurrent: 1, minIntervalMs: 0,
  });

  const first = client.chat(MESSAGES);
  const second = client.chat(MESSAGES);
  while (releases.length === 0) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 1, 'the second call waits instead of opening a second connection');
  assert.equal(client.describe().stats.throttled, 1);

  releases.shift()();
  while (releases.length === 0) await new Promise((resolve) => setImmediate(resolve));
  releases.shift()();

  assert.equal(await first, 'Otto von Bismarck.');
  assert.equal(await second, 'Otto von Bismarck.');
  assert.equal(peak, 1);
  assert.equal(client.inFlight, 0, 'every slot is returned');
});

test('a request that cannot get a slot fails visibly instead of arriving late', async () => {
  const fetchImpl = () => new Promise(() => {}); // never resolves: it holds the slot
  const client = new GeminiClient({
    apiKey: KEY, model: MODEL, fetchImpl, timeoutMs: 30_000, maxConcurrent: 1, minIntervalMs: 0,
    queueTimeoutMs: 400,
  });

  const stuck = client.chat(MESSAGES).catch((caught) => caught);
  const error = await client.chat(MESSAGES).catch((caught) => caught);
  assert.equal(error.code, 'GEMINI_CONCURRENCY_LIMIT');
  assert.equal(error.maxConcurrent, 1);
  assert.equal(client.describe().stats.throttled, 1);
  void stuck; // left pending on purpose: the point is that it holds the slot
});

test('pacing keeps a minimum gap between request starts', async () => {
  let now = 0;
  const waits = [];
  const starts = [];
  const client = new GeminiClient({
    apiKey: KEY,
    model: MODEL,
    timeoutMs: 30_000,
    maxConcurrent: 2,
    minIntervalMs: 250,
    now: () => now,
    waitImpl: (ms) => {
      waits.push(ms);
      now += ms;
      return undefined;
    },
    fetchImpl: async () => {
      starts.push(now);
      return response(200, ANSWER);
    },
  });

  await client.chat(MESSAGES);
  await client.chat(MESSAGES);
  assert.deepEqual(starts, [0, 250], 'the second start is paced, not simultaneous');
  assert.deepEqual(waits, [250]);
  assert.equal(client.describe().stats.pacedMs, 250);
});

// -------------------------------------------------------------- backoff shape -

test('backoff doubles, is jittered inside its bounds, and never exceeds the ceiling', () => {
  const low = new GeminiClient({ apiKey: KEY, fetchImpl: async () => response(200, ANSWER), random: () => 0 });
  const high = new GeminiClient({ apiKey: KEY, fetchImpl: async () => response(200, ANSWER), random: () => 1 });

  assert.equal(low.backoffDelay({ attempt: 1 }), 375);
  assert.equal(high.backoffDelay({ attempt: 1 }), 625);
  assert.equal(low.backoffDelay({ attempt: 2 }), 750);
  assert.equal(low.backoffDelay({ attempt: 3 }), 1500);
  assert.equal(low.backoffDelay({ attempt: 99 }), MAX_RETRY_DELAY_MS * 0.75, 'the ceiling applies before jitter');
  assert.equal(high.backoffDelay({ attempt: 99 }), MAX_RETRY_DELAY_MS, 'and jitter never exceeds it');
  assert.equal(low.backoffDelay({ attempt: 1, retryAfterMs: 3_000 }), 3_000, 'a provider hint is taken as given');
  assert.equal(high.backoffDelay({ attempt: 1, retryAfterMs: 60_000 }), MAX_RETRY_DELAY_MS, 'and capped');
});

test('the retry budget and the attempt floor are the numbers the docs promise', () => {
  assert.equal(MIN_ATTEMPT_BUDGET_MS, 2_000);
  assert.equal(MAX_TOTAL_RETRY_WAIT_MS, 15_000);
  assert.equal(MAX_RETRY_DELAY_MS, 8_000);
  assert.equal(MAX_HTTP_ATTEMPTS, 4);
});

// ------------------------------------------------------- real socket, really ---

test('over a real socket: 503 then 200 is retried, and a 499 is reported as CLIENT_CLOSED', async () => {
  let seen = 0;
  const server = http.createServer((request, response_) => {
    seen += 1;
    if (seen === 1) {
      response_.writeHead(503, { 'content-type': 'application/json' });
      response_.end(JSON.stringify({ error: { status: 'UNAVAILABLE', message: 'The model is overloaded.' } }));
      return;
    }
    response_.writeHead(200, { 'content-type': 'application/json' });
    response_.end(JSON.stringify(ANSWER));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const client = new GeminiClient({
      apiKey: KEY,
      model: MODEL,
      baseUrl: `http://127.0.0.1:${port}/v1beta`,
      timeoutMs: 10_000,
      minIntervalMs: 0,
      waitImpl: async () => {},
    });
    assert.equal(await client.chat(MESSAGES), 'Otto von Bismarck.');
    assert.equal(seen, 2);
    assert.equal(client.describe().stats.retries, 1);
  } finally {
    server.close();
  }

  const fourNineNine = http.createServer((request, response_) => {
    response_.writeHead(499, { 'content-type': 'application/json' });
    response_.end(JSON.stringify({ error: { status: 'CANCELLED' } }));
  });
  await new Promise((resolve) => fourNineNine.listen(0, '127.0.0.1', resolve));
  const { port: port499 } = fourNineNine.address();
  try {
    const client = new GeminiClient({
      apiKey: KEY,
      model: MODEL,
      baseUrl: `http://127.0.0.1:${port499}/v1beta`,
      timeoutMs: 10_000,
      minIntervalMs: 0,
      waitImpl: async () => {},
    });
    const error = await client.chat(MESSAGES).catch((caught) => caught);
    assert.equal(error.code, 'GEMINI_CLIENT_CLOSED');
    assert.equal(error.status, 499);
  } finally {
    fourNineNine.close();
  }
});

test('over a real socket: the caller abort closes the connection and is named as a cancellation', async () => {
  let closed = false;
  const server = http.createServer(() => {
    // Never answers: the client is expected to give up.
  });
  server.on('close', () => { closed = true; });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  try {
    const client = new GeminiClient({
      apiKey: KEY,
      model: MODEL,
      baseUrl: `http://127.0.0.1:${server.address().port}/v1beta`,
      timeoutMs: 15_000,
      minIntervalMs: 0,
    });
    const controller = new AbortController();
    const pending = client.chat(MESSAGES, { signal: controller.signal });
    setTimeout(() => controller.abort(), 50);
    const error = await pending.catch((caught) => caught);
    assert.equal(error.code, 'GEMINI_CANCELLED');
    assert.equal(error.abortReason, 'caller');
    assert.equal(client.describe().lastAbort.reason, 'caller');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  assert.ok(closed, 'the socket was closed by the client, which is what the provider logs as 499');
});

// ------------------------------------------------------------- diagnostics ----

test('describe() reports counts and durations, never the key or the text', async () => {
  const { client } = clocked([response(503), response(200, ANSWER)]);
  await client.chat(MESSAGES);
  const text = JSON.stringify(client.describe());
  assert.doesNotMatch(text, /test-key-not-a-real-credential/);
  assert.doesNotMatch(text, /Bismarck/);
  const describe = client.describe();
  assert.equal(describe.stats.requests, 1);
  assert.equal(describe.stats.retries, 1);
  assert.equal(describe.stats.lastAttempts, 2);
  assert.equal(describe.lastAbort, null);
  assert.equal(describe.maxAttempts, MAX_HTTP_ATTEMPTS);
  assert.equal(describe.maxConcurrent, DEFAULT_MAX_CONCURRENT);
});
