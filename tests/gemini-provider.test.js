'use strict';

/*
 * Gemini provider.
 *
 * Everything here is a mocked transport: no real key, no real request, no
 * charge. The mocks speak the *documented* wire contract -
 * `POST /models/{model}:generateContent` with `contents[]` in and a
 * `GenerateContentResponse` with `candidates[].content.parts[]` out - because
 * the previous version of this suite mocked an invented `/interactions` shape
 * and therefore passed while the live provider answered HTTP 200 without text.
 *
 * What a mock cannot prove is that the live API accepts the payload; that is a
 * limitation, recorded in the report, not claimed here.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_MAX_INPUT_CHARS,
  ERROR_CATEGORIES,
  GeminiClient,
  buildContents,
  buildGenerateContentBody,
  classifyStatus,
  limitContents,
  readGenerateContent,
  readInteraction,
  redact,
} = require('../src/ai/providers/gemini');

// Deliberately not shaped like a Google key: a fake must not trip secret scanners.
const KEY = 'test-key-not-a-real-credential';
const MODEL = 'gemini-3.5-flash-lite';

function response(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: String(status),
    headers: { get: (name) => headers[String(name).toLowerCase()] ?? null },
    json: async () => body,
  };
}

/** A minimal but faithful `GenerateContentResponse`. */
function answer(parts, { finishReason = 'STOP', usage = true, extra = {} } = {}) {
  return {
    candidates: [{ content: { role: 'model', parts }, finishReason }, ...(extra.candidates ?? [])],
    ...(usage ? { usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 9, totalTokenCount: 129 } } : {}),
    ...(extra.top ?? {}),
  };
}

/** A fetch double that records every call and replays the given responses. */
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

function client(responses, overrides = {}) {
  const { fetchImpl, calls } = transport(responses);
  const instance = new GeminiClient({ apiKey: KEY, model: MODEL, fetchImpl, timeoutMs: 5_000, ...overrides });
  return { client: instance, calls };
}

/**
 * A client whose waits are recorded instead of slept.
 *
 * Backoff is real behaviour and has to be asserted precisely, so the clock is
 * data: every wait advances it and is recorded, and `random` is fixed at 0.5 so
 * the jitter term cancels out. Pacing is off by default here so the recorded
 * waits are retry waits only.
 */
function clockedClient(responses, overrides = {}) {
  let now = 1_000_000;
  const waits = [];
  const { fetchImpl, calls } = transport(responses);
  const instance = new GeminiClient({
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
  return { client: instance, calls, waits, advance: (ms) => { now += ms; } };
}

const MESSAGES = [
  { role: 'system', content: 'Ты FemBot. Отвечай коротко.' },
  { role: 'user', content: 'Кто такой Бисмарк?' },
];

const BISMARCK = 'Отто фон Бисмарк — первый канцлер Германской империи.';

// --------------------------------------------------------------- payload ----

test('the request uses :generateContent and the documented body', async () => {
  const { client: gemini, calls } = client([response(200, answer([{ text: BISMARCK }]))]);
  const result = await gemini.chat(MESSAGES, { returnDetails: true });

  assert.equal(result.text, BISMARCK);
  assert.equal(result.doneReason, 'stop');
  assert.equal(result.metrics.prompt_eval_count, 120);
  assert.equal(result.metrics.eval_count, 9);

  assert.equal(calls.length, 1);
  assert.match(calls[0].url, new RegExp(`/v1beta/models/${MODEL}:generateContent$`, 'u'));
  assert.equal(calls[0].init.headers['x-goog-api-key'], KEY, 'the key travels in a header, never in the URL');
  assert.doesNotMatch(calls[0].url, /AIza|key=/u);

  const body = calls[0].body;
  assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: 'Кто такой Бисмарк?' }] }]);
  assert.deepEqual(body.systemInstruction, { parts: [{ text: 'Ты FemBot. Отвечай коротко.' }] });
  assert.equal(body.generationConfig.maxOutputTokens, 900);
  assert.deepEqual(body.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
});

test('unsupported generation parameters are never sent', async () => {
  const { client: gemini, calls } = client([response(200, answer([{ text: BISMARCK }]))]);
  await gemini.chat(MESSAGES, { options: { temperature: 0.9, top_p: 0.5, top_k: 40, num_predict: 300 } });

  const serialised = JSON.stringify(calls[0].body);
  for (const forbidden of ['temperature', 'topP', 'topK', 'top_p', 'top_k', 'frequencyPenalty', 'presencePenalty', 'stopSequences', 'candidateCount']) {
    assert.doesNotMatch(serialised, new RegExp(`"${forbidden}"`, 'u'), `${forbidden} must not be forwarded`);
  }
  assert.equal(calls[0].body.generationConfig.maxOutputTokens, 300, 'the only honoured local option is the length budget');
});

test('history becomes alternating contents: system out, leading and trailing model turns dropped', () => {
  const { instruction, contents } = buildContents([
    { role: 'system', content: 'Правило один.' },
    { role: 'system', content: 'Правило два.' },
    { role: 'assistant', content: 'история без вопроса' },
    { role: 'user', content: 'Вопрос.' },
    { role: 'assistant', content: 'Прошлый ответ.' },
    { role: 'model', content: 'ещё ответ' },
    { role: 'user', content: 'Ещё вопрос.' },
    { role: 'assistant', content: 'хвост без вопроса' },
  ]);
  assert.equal(instruction, 'Правило один.\n\nПравило два.');
  assert.deepEqual(contents.map((entry) => entry.role), ['user', 'model', 'user']);
  assert.equal(contents[0].parts[0].text, 'Вопрос.');
  assert.equal(contents[1].parts[0].text, 'Прошлый ответ.\nещё ответ', 'same-role neighbours merge');
  assert.equal(contents.at(-1).parts[0].text, 'Ещё вопрос.');
});

test('an oversized history loses its oldest turns and still starts with a user turn', () => {
  const history = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `реплика ${index} ${'x'.repeat(200)}`,
  }));
  const base = buildContents([{ role: 'system', content: 's' }, ...history, { role: 'user', content: 'последний вопрос' }]);
  const { contents, chars } = limitContents(base, 900);
  assert.ok(chars <= 900, `payload must fit: ${chars}`);
  assert.equal(contents[0].role, 'user', 'the API rejects an opening model turn');
  assert.equal(contents.at(-1).parts[0].text, 'последний вопрос');
});

test('a question that alone exceeds the limit is refused, not truncated', async () => {
  const { client: gemini, calls } = client([response(200, answer([{ text: 'x' }]))], { maxInputChars: 1_000 });
  await assert.rejects(
    gemini.chat([{ role: 'system', content: 's' }, { role: 'user', content: 'x'.repeat(5_000) }]),
    (error) => error.code === 'GEMINI_CONTEXT_TOO_LARGE',
  );
  assert.equal(calls.length, 0, 'an impossible request is not sent');
});

test('buildGenerateContentBody omits an empty system instruction and refuses a zero budget', () => {
  const body = buildGenerateContentBody({ instruction: '', contents: [{ role: 'user', parts: [{ text: 'q' }] }] }, { maxOutputTokens: 0 });
  assert.equal(body.systemInstruction, undefined);
  assert.equal(body.generationConfig.maxOutputTokens, 900);
});

// -------------------------------------------------------------- responses ---

test('multiple text parts are joined in order', async () => {
  const { client: gemini } = client([response(200, answer([{ text: 'Первая часть. ' }, { text: 'Вторая часть.' }]))]);
  assert.equal(await gemini.chat(MESSAGES), 'Первая часть. Вторая часть.');
});

test('thought parts are reasoning, not the answer', async () => {
  const read = readGenerateContent(answer([
    { text: 'внутренние рассуждения', thought: true },
    { text: BISMARCK },
  ]));
  assert.equal(read.text, BISMARCK);
  assert.equal(read.diagnostics.thoughtParts, 1);
  assert.equal(read.parts, 2);
});

test('a thoughts-only answer is named, not reported as a generic bad response', () => {
  assert.throws(
    () => readGenerateContent(answer([{ text: 'размышляю', thought: true }])),
    (error) => error.code === 'GEMINI_THOUGHTS_WITHOUT_TEXT' && error.diagnostics.thoughtParts === 1,
  );
});

test('an empty candidate list is NO_CANDIDATES', () => {
  assert.throws(
    () => readGenerateContent({ candidates: [] }),
    (error) => error.code === 'GEMINI_NO_CANDIDATES' && error.diagnostics.candidates === 0,
  );
});

test('a candidate with no parts is EMPTY_CONTENT', () => {
  assert.throws(
    () => readGenerateContent({ candidates: [{ content: { role: 'model', parts: [] }, finishReason: 'STOP' }] }),
    (error) => error.code === 'GEMINI_EMPTY_CONTENT' && error.diagnostics.parts === 0,
  );
});

test('a blocked prompt is PROMPT_BLOCKED and carries the provider reason', () => {
  assert.throws(
    () => readGenerateContent({ candidates: [], promptFeedback: { blockReason: 'SAFETY' } }),
    (error) => error.code === 'GEMINI_PROMPT_BLOCKED' && error.diagnostics.blockReason === 'SAFETY',
  );
});

test('a blocked answer is RESPONSE_BLOCKED only when the provider says so', () => {
  assert.throws(
    () => readGenerateContent({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }),
    (error) => error.code === 'GEMINI_RESPONSE_BLOCKED' && error.diagnostics.finishReason === 'SAFETY',
  );
  // A normal stop with no text is not a safety claim.
  assert.throws(
    () => readGenerateContent({ candidates: [{ content: { parts: [] }, finishReason: 'STOP' }] }),
    (error) => error.code === 'GEMINI_EMPTY_CONTENT',
  );
});

test('MAX_TOKENS before any text is its own failure; with text it is a length stop', () => {
  assert.throws(
    () => readGenerateContent(answer([], { finishReason: 'MAX_TOKENS' })),
    (error) => error.code === 'GEMINI_MAX_TOKENS',
  );
  const cut = readGenerateContent(answer([{ text: 'Половина отве' }], { finishReason: 'MAX_TOKENS' }));
  assert.equal(cut.text, 'Половина отве');
  assert.equal(cut.doneReason, 'length', 'a cut answer must not look complete');
});

test('a malformed body is INVALID_RESPONSE_SCHEMA, never a blank answer', () => {
  const cases = [
    null,
    'not json',
    [],
    { foo: 'bar' },
    { steps: [{ type: 'model_output', content: [{ type: 'text', text: 'x' }] }] },
  ];
  for (const body of cases) {
    assert.throws(
      () => readGenerateContent(body),
      (error) => error.code === 'GEMINI_INVALID_RESPONSE_SCHEMA',
      `body ${JSON.stringify(body)} must be a schema error`,
    );
  }
});

test('an unreadable success body is INVALID_RESPONSE_SCHEMA, not an empty answer', async () => {
  const { client: gemini } = client([{
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => { throw new SyntaxError('Unexpected token <'); },
  }]);
  await assert.rejects(gemini.chat(MESSAGES), (error) => error.code === 'GEMINI_INVALID_RESPONSE_SCHEMA');
});

test('diagnostics are safe: counts, statuses and timings, never content or the key', async () => {
  const { client: gemini } = client([response(200, answer([{ text: 'x'.repeat(40) }]))]);
  await gemini.chat(MESSAGES, { returnDetails: true });
  const { client: broken } = client([response(200, { candidates: [] })]);

  const error = await broken.chat(MESSAGES).then(() => null, (caught) => caught);
  assert.ok(error);
  const diagnostics = error.diagnostics;
  assert.equal(diagnostics.httpStatus, 200);
  assert.equal(diagnostics.model, MODEL);
  assert.equal(diagnostics.candidates, 0);
  assert.equal(diagnostics.textLength, 0);
  const serialised = JSON.stringify(diagnostics);
  assert.doesNotMatch(serialised, new RegExp(KEY, 'u'));
  assert.doesNotMatch(serialised, /Кто такой Бисмарк/u, 'the user question is not diagnostics');
});

// --------------------------------------------------------------- failures ---

test('without a key the client refuses before any request', async () => {
  const { client: gemini, calls } = client([response(200, answer([{ text: 'x' }]))], { apiKey: '' });
  await assert.rejects(gemini.chat(MESSAGES), (error) => error.code === 'GEMINI_NOT_CONFIGURED');
  assert.equal(calls.length, 0);
  assert.equal(gemini.configured, false);
  const probe = await gemini.check();
  assert.equal(probe.ok, false);
  assert.equal(probe.code, 'GEMINI_NOT_CONFIGURED');
});

test('401/403 are AUTHENTICATION_ERROR: one attempt, then a pause without more requests', async () => {
  const { client: gemini, calls } = client([response(401, { error: { status: 'UNAUTHENTICATED', message: 'API key not valid' } })]);
  await assert.rejects(gemini.chat(MESSAGES), (error) => error.code === 'GEMINI_AUTHENTICATION_ERROR');
  assert.equal(calls.length, 1, 'an unusable key is not retried');

  await assert.rejects(gemini.chat(MESSAGES), (error) => error.code === 'GEMINI_COOLDOWN');
  assert.equal(calls.length, 1, 'the pause is real: no second request');
  assert.equal(gemini.available(), false);

  const forbidden = client([response(403, { error: { status: 'PERMISSION_DENIED', message: 'denied' } })]);
  await assert.rejects(forbidden.client.chat(MESSAGES), (error) => error.code === 'GEMINI_AUTHENTICATION_ERROR');
});

test('404 is MODEL_NOT_FOUND and is not retried', async () => {
  const { client: gemini, calls } = client([response(404, { error: { status: 'NOT_FOUND', message: 'models/gemini-9-flash is not found' } })]);
  await assert.rejects(gemini.chat(MESSAGES), (error) => error.code === 'GEMINI_MODEL_NOT_FOUND');
  assert.equal(calls.length, 1);
  assert.equal(gemini.describe().disabledReason, 'model-unavailable');
});

test('a 429 that names the quota is QUOTA_EXCEEDED, a plain 429 is RATE_LIMITED', async () => {
  const quota = clockedClient([response(429, {
    error: { status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota', details: [{ reason: 'RATE_LIMIT_EXCEEDED' }] },
  })]);
  await assert.rejects(quota.client.chat(MESSAGES), (error) => error.code === 'GEMINI_QUOTA_EXCEEDED');
  // A spent budget is not a transient failure: retrying it only spends time.
  assert.equal(quota.calls.length, 1, 'quota exhaustion is not retried');

  const rate = clockedClient([response(429, { error: { status: 'RESOURCE_EXHAUSTED', message: 'Too many requests' } })]);
  const error = await rate.client.chat(MESSAGES).catch((caught) => caught);
  assert.equal(error.code, 'GEMINI_RATE_LIMITED');
  assert.equal(rate.calls.length, 4);
  assert.equal(rate.waits.length, 3, 'three waits between four attempts');
  assert.deepEqual(rate.waits, [500, 1000, 2000], 'exponential, and bounded');
  assert.equal(error.attempts, 4);
});

test('a 503 is retried with jittered backoff, and a good retry still delivers', async () => {
  const failing = clockedClient([response(503, { error: { status: 'UNAVAILABLE', message: 'overloaded' } })]);
  const error = await failing.client.chat(MESSAGES).catch((caught) => caught);
  assert.equal(error.code, 'GEMINI_HTTP_ERROR');
  assert.equal(error.status, 503);
  assert.equal(failing.calls.length, 4, 'bounded: four attempts, not an unbounded loop');
  assert.deepEqual(failing.waits, [500, 1000, 2000]);
  assert.equal(error.waitedMs, 3500);

  const recovered = clockedClient([response(500, {}), response(200, answer([{ text: BISMARCK }]))]);
  assert.match(await recovered.client.chat(MESSAGES), /Бисмарк/u);
  assert.equal(recovered.calls.length, 2);
  // The retry is the same request, byte for byte: nothing is rebuilt, amended
  // or re-truncated between attempts.
  assert.deepEqual(recovered.calls[0].body, recovered.calls[1].body);
  assert.equal(recovered.calls[0].url, recovered.calls[1].url);
});

test('a dropped connection is retried, then reported as a connection failure', async () => {
  const { client: gemini, calls } = clockedClient([new Error('socket hang up')]);
  await assert.rejects(gemini.chat(MESSAGES), (error) => error.code === 'GEMINI_CONNECTION');
  assert.equal(calls.length, 4);
});

test('a timeout is not retried: the budget is already spent', async () => {
  const { client: gemini, calls } = client([
    (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }),
  ]);
  await assert.rejects(gemini.chat(MESSAGES, { timeoutMs: 1_000 }), (error) => error.code === 'GEMINI_TIMEOUT');
  assert.equal(calls.length, 1);
});

test('cancellation by the caller is distinguished from a timeout', async () => {
  const { client: gemini } = client([
    (url, { signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
    }),
  ]);
  const controller = new AbortController();
  const pending = gemini.chat(MESSAGES, { signal: controller.signal, timeoutMs: 5_000 });
  controller.abort();
  await assert.rejects(pending, (error) => error.code === 'GEMINI_CANCELLED');
});

test('a rejected thinkingConfig is retried once without it', async () => {
  const { client: gemini, calls } = client([
    response(400, { error: { status: 'INVALID_ARGUMENT', message: 'Unknown name "thinkingConfig": cannot find field.' } }),
    response(200, answer([{ text: BISMARCK }])),
  ]);
  assert.equal(await gemini.chat(MESSAGES), BISMARCK);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].body.generationConfig.thinkingConfig);
  assert.equal(calls[1].body.generationConfig.thinkingConfig, undefined, 'the retry drops only the optional field');
  assert.equal(calls[1].body.generationConfig.maxOutputTokens, 900);
});

test('a generic 400 is not retried as if it were a thinking complaint', async () => {
  const { client: gemini, calls } = client([response(400, { error: { status: 'INVALID_ARGUMENT', message: 'Request contains an invalid argument.' } })]);
  await assert.rejects(gemini.chat(MESSAGES), (error) => error.code === 'GEMINI_HTTP_ERROR' && error.status === 400);
  assert.equal(calls.length, 1);
});

test('the key never appears in an error message the log could carry', async () => {
  const echo = `Bad key ${KEY} rejected for request body {"contents":"секрет"}`;
  const { client: gemini } = client([response(400, { error: { message: echo } })]);
  const error = await gemini.chat(MESSAGES).then(() => null, (caught) => caught);
  assert.ok(error, 'the call must fail');
  assert.doesNotMatch(String(error.message), new RegExp(KEY, 'u'));
  assert.match(String(error.message), /redacted/u);
});

test('redact strips keys in the shapes that leak in practice', () => {
  assert.doesNotMatch(redact(`key=${KEY}`, KEY), new RegExp(KEY, 'u'));
  assert.doesNotMatch(redact(`Authorization: Bearer ${KEY}`), new RegExp(KEY, 'u'));
  assert.doesNotMatch(redact(`AIza${'x'.repeat(30)}`), /AIza/u);
  assert.equal(redact('line one\nline two'), 'line one line two');
});

// ---------------------------------------------------------------- legacy ----

test('the legacy steps transport is only a fallback, and its answer still reads', async () => {
  const legacyBody = {
    status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'text', text: BISMARCK }] }],
    usage: { total_input_tokens: 10, total_output_tokens: 5 },
  };
  const read = readInteraction(legacyBody, { model: MODEL });
  assert.equal(read.text, BISMARCK);
  assert.equal(read.metrics.prompt_eval_count, 10);
  assert.throws(() => readInteraction({ status: 'completed', steps: [] }), (error) => error.code === 'GEMINI_EMPTY_CONTENT');

  // Only the 'auto' transport may fall back to it.
  const explicit = client([response(404, { error: { status: 'NOT_FOUND', message: 'no such method' } })]);
  await assert.rejects(explicit.client.chat(MESSAGES), (error) => error.code === 'GEMINI_MODEL_NOT_FOUND');

  const { client: gemini, calls } = client([
    response(404, { error: { status: 'NOT_FOUND', message: 'no such method' } }),
    response(200, legacyBody),
  ], { transport: 'auto' });
  assert.equal(await gemini.chat(MESSAGES), BISMARCK);
  assert.match(calls[0].url, /:generateContent$/u);
  assert.match(calls[1].url, /\/interactions$/u);
  assert.equal(gemini.describe().transport, 'interactions');
});

// ------------------------------------------------------------- readiness ----

test('check() reports an accepted key and a resolved model', async () => {
  const { client: gemini, calls } = client([response(200, { name: `models/${MODEL}` })]);
  const result = await gemini.check();
  assert.deepEqual(result, { ok: true, model: MODEL, code: null });
  assert.match(calls[0].url, new RegExp(`/models/${MODEL}$`, 'u'));
  assert.equal(calls[0].init.method, 'GET');
});

test('check() fails closed on a rejected key and carries safe details', async () => {
  const { client: gemini } = client([response(403, { error: { status: 'PERMISSION_DENIED', message: 'permission denied' } })]);
  const result = await gemini.check();
  assert.equal(result.ok, false);
  assert.equal(result.code, 'GEMINI_AUTHENTICATION_ERROR');
  assert.equal(result.details.httpStatus, 403);
  assert.equal(gemini.available(), false);
});

test('classifyStatus names the statuses this client actually sees', () => {
  assert.equal(classifyStatus(400), 'HTTP_ERROR');
  assert.equal(classifyStatus(401), 'AUTHENTICATION_ERROR');
  assert.equal(classifyStatus(403), 'AUTHENTICATION_ERROR');
  assert.equal(classifyStatus(404), 'MODEL_NOT_FOUND');
  assert.equal(classifyStatus(413), 'CONTEXT_TOO_LARGE');
  assert.equal(classifyStatus(429), 'RATE_LIMITED');
  assert.equal(classifyStatus(429, { reason: 'RATE_LIMIT_EXCEEDED', message: 'quota exceeded' }), 'QUOTA_EXCEEDED');
  assert.equal(classifyStatus(503), 'HTTP_ERROR');
});

test('every category the client can raise has a named code', () => {
  const raised = Object.keys(ERROR_CATEGORIES);
  for (const wanted of [
    'HTTP_ERROR', 'AUTHENTICATION_ERROR', 'MODEL_NOT_FOUND', 'QUOTA_EXCEEDED', 'RATE_LIMITED',
    'PROMPT_BLOCKED', 'RESPONSE_BLOCKED', 'NO_CANDIDATES', 'EMPTY_CONTENT',
    'THOUGHTS_WITHOUT_TEXT', 'MAX_TOKENS', 'INVALID_RESPONSE_SCHEMA',
  ]) {
    assert.ok(raised.includes(wanted), `${wanted} must be a real category`);
  }
});

test('describe() never carries the key', () => {
  const { client: gemini } = client([response(200, answer([{ text: 'x' }]))]);
  const described = JSON.stringify(gemini.describe());
  assert.doesNotMatch(described, /AIza|test-key/u);
  assert.match(described, /generativelanguage\.googleapis\.com/u);
});

test('the default input budget is a real number and a custom one is honoured', async () => {
  assert.equal(DEFAULT_MAX_INPUT_CHARS, 24_000);
  const { client: gemini } = client([response(200, answer([{ text: 'x' }]))], { maxInputChars: 300 });
  await assert.rejects(
    gemini.chat([{ role: 'system', content: 's' }, { role: 'user', content: 'x'.repeat(2_000) }]),
    (error) => error.code === 'GEMINI_CONTEXT_TOO_LARGE',
  );
});
