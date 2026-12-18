'use strict';

// Behavioural tests for scripts/benchmark.js.
//
// The benchmark's failure mode used to be silent: it looked for `data:` prefixes
// in a stream that never contains them, so every answer arrived empty and the
// timings were null while the process still exited 0. These tests therefore care
// as much about what the script refuses as about what it reports:
//
//   * the NDJSON reader survives arbitrary chunking, split UTF-8, CRLF, a last
//     line without a newline, and rejects truncated, oversized or SSE-framed
//     responses instead of dropping them;
//   * the CLI rejects bad input before the first request;
//   * cold start is only claimed when /api/ps confirms the unload;
//   * statistics are medians over the measurements that exist, never zeros.

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const execFileAsync = promisify(execFile);

const SCRIPT = path.join(__dirname, '..', 'scripts', 'benchmark.js');
const benchmark = require('../scripts/benchmark');

const {
  BenchmarkError,
  SCENARIOS,
  describeMetric,
  evaluateQuality,
  median,
  ndjsonValues,
  parseArgs,
  parseEndpoint,
  runBenchmark,
  satisfiesRange,
  streamChat,
  unloadModel,
  checkRuntime,
} = benchmark;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function bytes(text) {
  return Buffer.from(text, 'utf8');
}

function streamOf(chunks) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(typeof chunk === 'string' ? bytes(chunk) : chunk);
      controller.close();
    },
  });
}

async function collect(stream, options) {
  const values = [];
  for await (const value of ndjsonValues(stream, { label: 'test stream', ...options })) values.push(value);
  return values;
}

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof BenchmarkError, `expected BenchmarkError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, `expected code ${code}, got ${error.code}: ${error.message}`);
    return true;
  });
}

/** A fake Ollama endpoint. Handlers get (request, body, response). */
async function fakeOllama(handler) {
  const requests = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk) => { raw += chunk; });
    request.on('end', async () => {
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const record = { method: request.method, path: request.url, body };
      requests.push(record);
      try {
        await handler(record, response);
      } catch (error) {
        response.destroy(error);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    endpoint: { origin: `http://127.0.0.1:${port}`, loopback: true, label: `http://127.0.0.1:${port}` },
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function ndjson(response, objects, { type = 'application/x-ndjson', chunk = null } = {}) {
  response.writeHead(200, { 'content-type': type });
  const text = objects.map((object) => `${JSON.stringify(object)}\n`).join('');
  if (chunk) {
    for (const piece of chunk(text)) response.write(piece);
    response.end();
    return;
  }
  response.end(text);
}

// A two-byte-per-character word assembled from code points, so this file stays
// English-only while the decoder is still tested against real multi-byte input.
const MULTI_BYTE_WORD = String.fromCodePoint(0x041f, 0x0440, 0x0438, 0x0432, 0x0435, 0x0442);

const SETTINGS = Object.freeze({
  numCtx: 512,
  numPredict: 32,
  numThread: 0,
  timeoutMs: 5000,
  runs: 1,
  keepAlive: '10m',
});

function chatMessages() {
  return [{ role: 'user', content: 'hello' }];
}

function completion(content, extra = {}) {
  return {
    model: 'test:1b',
    created_at: '2026-01-01T00:00:00Z',
    message: { role: 'assistant', content },
    done: false,
    ...extra,
  };
}

const finalStats = {
  model: 'test:1b',
  created_at: '2026-01-01T00:00:00Z',
  message: { role: 'assistant', content: '' },
  done: true,
  done_reason: 'stop',
  eval_count: 10,
  eval_duration: 500_000_000,
  prompt_eval_count: 7,
  total_duration: 900_000_000,
  load_duration: 100_000_000,
};

// ---------------------------------------------------------------------------
// NDJSON reader
// ---------------------------------------------------------------------------

test('the reader parses several content chunks and the final statistics', async () => {
  const values = await collect(streamOf([
    '{"message":{"content":"Hel"}}\n{"message":{"content":"lo"}}\n{"done":true,"eval_count":2}\n',
  ]));
  assert.deepEqual(values.map((value) => value.message?.content ?? null), ['Hel', 'lo', null]);
  assert.equal(values.at(-1).done, true);
  assert.equal(values.at(-1).eval_count, 2);
});

test('the reader accepts CRLF line endings', async () => {
  const values = await collect(streamOf(['{"a":1}\r\n{"b":2}\r\n']));
  assert.deepEqual(values, [{ a: 1 }, { b: 2 }]);
});

test('the reader accepts a last line without a trailing newline', async () => {
  const values = await collect(streamOf(['{"a":1}\n{"b":2}']));
  assert.deepEqual(values, [{ a: 1 }, { b: 2 }]);
});

test('the reader survives every possible chunk boundary', async () => {
  const text = '{"message":{"content":"alpha"}}\n{"message":{"content":"beta"}}\n{"done":true}\n';
  const whole = Buffer.from(text, 'utf8');
  for (const size of [1, 2, 3, 5, 7, 11, 64]) {
    const chunks = [];
    for (let offset = 0; offset < whole.length; offset += size) chunks.push(whole.subarray(offset, offset + size));
    const values = await collect(streamOf(chunks));
    assert.equal(values.length, 3, `chunk size ${size}`);
    assert.equal(values[0].message.content, 'alpha');
    assert.equal(values[1].message.content, 'beta');
    assert.equal(values[2].done, true);
  }
});

test('a multi-byte character split across two network chunks is decoded once', async () => {
  const payload = Buffer.from(`${JSON.stringify({ message: { content: MULTI_BYTE_WORD } })}\n`, 'utf8');
  // Split inside the first letter: it is two bytes, cut after the first.
  const splitAt = payload.indexOf(Buffer.from(MULTI_BYTE_WORD, 'utf8')) + 1;
  const values = await collect(streamOf([payload.subarray(0, splitAt), payload.subarray(splitAt)]));
  assert.equal(values.length, 1);
  assert.equal(values[0].message.content, MULTI_BYTE_WORD);
});

test('invalid UTF-8 is reported, not replaced with a question mark', async () => {
  await expectCode(collect(streamOf([bytes('{"a":1}\n'), Buffer.from([0xff, 0xfe, 0x0a])])), 'invalid-utf8');
});

test('a truncated multi-byte character at the end of the stream is reported', async () => {
  const letter = MULTI_BYTE_WORD[0];
  const payload = Buffer.from(`{"a":"${letter}"}\n`, 'utf8');
  // Cut after the first byte of that letter, so the stream ends mid-character.
  const cut = payload.indexOf(Buffer.from(letter, 'utf8')) + 1;
  await expectCode(collect(streamOf([payload.subarray(0, cut)])), 'invalid-utf8');
});

test('invalid JSON is an error, not a line to skip', async () => {
  await expectCode(collect(streamOf(['{"a":1}\n{"broken":\n'])), 'invalid-json');
});

test('an SSE data: prefix is named as the protocol error it is', async () => {
  await expectCode(collect(streamOf(['data: {"a":1}\n'])), 'invalid-ndjson');
});

test('blank lines are skipped and an empty stream yields nothing', async () => {
  assert.deepEqual(await collect(streamOf(['\n\n{"a":1}\n\n'])), [{ a: 1 }]);
  assert.deepEqual(await collect(streamOf([])), []);
});

test('a line longer than the limit is refused instead of buffered forever', async () => {
  await expectCode(
    collect(streamOf([`{"a":"${'x'.repeat(200)}"}\n`]), { maxLineBytes: 64 }),
    'stream-line-too-long',
  );
});

test('a response larger than the limit is refused', async () => {
  const big = `${JSON.stringify({ a: 'x'.repeat(500) })}\n`;
  await expectCode(collect(streamOf([big, big, big]), { maxResponseBytes: 600 }), 'stream-too-large');
});

// ---------------------------------------------------------------------------
// Chat request: content type, statuses, timeouts
// ---------------------------------------------------------------------------

test('a valid chat stream produces latency, TTFT and tokens per second', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [completion('Hello'), completion(' there'), finalStats]);
  });
  try {
    const result = await streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'Hello there');
    assert.ok(result.latencyMs >= 0);
    assert.ok(result.timeToFirstTokenMs >= 0);
    assert.equal(result.timeToFirstTokenMs <= result.latencyMs, true);
    // 10 tokens in 0.5 s.
    assert.equal(result.tokensPerSecond, 20);
    assert.equal(result.metrics.evalCount, 10);
    assert.equal(result.chunks, 3);
  } finally {
    await ollama.close();
  }
});

test('the request body asks for a stream and carries the fixed settings', async () => {
  const ollama = await fakeOllama((request, response) => ndjson(response, [finalStats]));
  try {
    await streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    });
    const chat = ollama.requests.find((request) => request.path === '/api/chat');
    assert.equal(chat.body.stream, true);
    assert.equal(chat.body.think, false);
    assert.equal(chat.body.options.num_ctx, 512);
    assert.equal(chat.body.options.num_thread, undefined, 'num_thread is omitted when 0 means auto');
  } finally {
    await ollama.close();
  }
});

test('a Content-Type other than application/x-ndjson is refused', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [finalStats], { type: 'text/event-stream' });
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), 'invalid-content-type');
  } finally {
    await ollama.close();
  }
});

test('MIME parameters on the NDJSON content type are accepted', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [completion('ok'), finalStats], { type: 'application/x-ndjson; charset=utf-8' });
  });
  try {
    const result = await streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    });
    assert.equal(result.text, 'ok');
  } finally {
    await ollama.close();
  }
});

test('a missing model is reported as model-missing, not as an empty answer', async () => {
  const ollama = await fakeOllama((request, response) => {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: 'model "test:1b" not found, try pulling it first' }));
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), 'model-missing');
  } finally {
    await ollama.close();
  }
});

test('an HTTP failure is reported with its status', async () => {
  const ollama = await fakeOllama((request, response) => {
    response.writeHead(500, { 'content-type': 'application/json' });
    response.end('{"error":"internal"}');
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), 'http-error');
  } finally {
    await ollama.close();
  }
});

test('a redirect is refused and never followed', async () => {
  let followed = 0;
  const target = await fakeOllama((request, response) => {
    followed += 1;
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    response.end(`${JSON.stringify(finalStats)}\n`);
  });
  const ollama = await fakeOllama((request, response) => {
    response.writeHead(302, { location: `${target.origin}/api/chat` });
    response.end();
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), 'redirect-refused');
    assert.equal(followed, 0, 'the redirect target must not be contacted');
  } finally {
    await ollama.close();
    await target.close();
  }
});

test('a stream that ends without a completion object is an error', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [completion('partial answer')]);
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), 'stream-incomplete');
  } finally {
    await ollama.close();
  }
});

test('an empty body is an error, not a zero-length answer', async () => {
  const ollama = await fakeOllama((request, response) => {
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    response.end();
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), 'stream-incomplete');
  } finally {
    await ollama.close();
  }
});

test('data after the completion object is refused', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [finalStats, completion('late')]);
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), 'stream-after-completion');
  } finally {
    await ollama.close();
  }
});

test('an error object inside the stream is reported with its message', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [{ error: 'llama runner process has terminated' }]);
  });
  try {
    await assert.rejects(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), (error) => {
      assert.equal(error.code, 'ollama-error');
      assert.match(error.message, /llama runner/);
      return true;
    });
  } finally {
    await ollama.close();
  }
});

test('a line that is JSON but not an object is refused', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [[1, 2, 3], finalStats]);
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    }), 'invalid-stream-shape');
  } finally {
    await ollama.close();
  }
});

test('a stalled endpoint becomes a timeout error', async () => {
  const ollama = await fakeOllama(async (request, response) => {
    response.writeHead(200, { 'content-type': 'application/x-ndjson' });
    response.write(`${JSON.stringify(completion('slow'))}\n`);
    // Never ends: the request must be abandoned by the timeout, not waited on.
  });
  try {
    await expectCode(streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(),
      settings: { ...SETTINGS, timeoutMs: 150 },
    }), 'timeout');
  } finally {
    await ollama.close();
  }
});

test('a missing server is reported as ollama-unavailable', async () => {
  const ollama = await fakeOllama((request, response) => response.end('{}'));
  const origin = ollama.origin;
  await ollama.close();
  await expectCode(streamChat({
    endpoint: { origin, loopback: true, label: origin }, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
  }), 'ollama-unavailable');
});

test('content and the completion flag in one object are both handled', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [completion('all of it'), { ...finalStats, message: { role: 'assistant', content: ' and the rest' } }].slice(0, 2));
  });
  try {
    const result = await streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    });
    // The completion object may carry the last piece of text: it belongs to the
    // answer, and dropping it would silently lose a fragment.
    assert.equal(result.text, 'all of it and the rest');
    assert.equal(result.chunks, 2);
  } finally {
    await ollama.close();
  }
});

test('a line with an empty content delta is a heartbeat, not an error', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [completion(''), completion('answer'), finalStats]);
  });
  try {
    const result = await streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    });
    assert.equal(result.text, 'answer');
    assert.equal(result.chunks, 3);
  } finally {
    await ollama.close();
  }
});

test('a valid stream with an empty answer is a measured run that fails quality', async () => {
  const ollama = await fakeOllama((request, response) => {
    if (request.path === '/api/generate') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"done":true}');
      return;
    }
    if (request.path === '/api/ps') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"models":[]}');
      return;
    }
    ndjson(response, [{ ...finalStats, message: { role: 'assistant', content: '' } }]);
  });
  try {
    const chunks = [];
    const code = await runBenchmark(
      { model: 'test:1b', context: 512, runs: 1, threads: 0, predict: 32, timeout: 5000, allowRemote: false },
      { env: { OLLAMA_URL: ollama.origin }, stdout: { write: (chunk) => chunks.push(chunk) }, stderr: { write: () => {} } },
    );
    const report = JSON.parse(chunks.join(''));
    const first = report.scenarios[0];
    assert.equal(first.warm[0].ok, true, 'the stream was valid, so the run measured something');
    assert.equal(first.warm[0].quality.passed, false);
    assert.equal(first.warm[0].quality.reason, 'empty-response');
    assert.equal(first.quality.passRatio, 0);
    assert.equal(first.quality.failures[0].reason, 'empty-response');
    assert.equal(first.statistics.fullAnswerLatencyMs.count, 1);
    assert.equal(code, 0, 'a measured run is not an exit-1 failure even when its answer is empty');
  } finally {
    await ollama.close();
  }
});

test('a final object without timing fields yields null metrics, never zero', async () => {
  const ollama = await fakeOllama((request, response) => {
    ndjson(response, [completion('answer'), { done: true }]);
  });
  try {
    const result = await streamChat({
      endpoint: ollama.endpoint, model: 'test:1b', messages: chatMessages(), settings: SETTINGS,
    });
    assert.equal(result.tokensPerSecond, null);
    assert.equal(result.metrics.evalCount, null);
    assert.ok(result.latencyMs > 0);
  } finally {
    await ollama.close();
  }
});

// ---------------------------------------------------------------------------
// Cold start
// ---------------------------------------------------------------------------

function unloadServer({ generate, ps }) {
  return fakeOllama((request, response) => {
    if (request.path === '/api/generate') {
      const result = generate();
      response.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result.body ?? { model: 'test:1b', done: true, response: '' }));
      return;
    }
    if (request.path === '/api/ps') {
      const result = ps();
      response.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(result.body ?? { models: [] }));
      return;
    }
    response.writeHead(404);
    response.end();
  });
}

test('cold start is confirmed only when ps no longer lists the model', async () => {
  const ollama = await unloadServer({ generate: () => ({}), ps: () => ({ body: { models: [] } }) });
  try {
    const result = await unloadModel(ollama.endpoint, 'test:1b', 2000);
    assert.equal(result.status, 'confirmed-cold');
    assert.match(result.detail, /ps no longer lists/);
  } finally {
    await ollama.close();
  }
});

test('cold start is unverified when ps is unavailable', async () => {
  const ollama = await unloadServer({ generate: () => ({}), ps: () => ({ status: 500, body: { error: 'no' } }) });
  try {
    const result = await unloadModel(ollama.endpoint, 'test:1b', 2000);
    assert.equal(result.status, 'unverified-cold');
  } finally {
    await ollama.close();
  }
});

test('a refused unload is unload-failed, never cold', async () => {
  const ollama = await unloadServer({ generate: () => ({ status: 500, body: { error: 'busy' } }), ps: () => ({}) });
  try {
    const result = await unloadModel(ollama.endpoint, 'test:1b', 2000);
    assert.equal(result.status, 'unload-failed');
  } finally {
    await ollama.close();
  }
});

test('a model that stays loaded is unload-failed, never cold', async () => {
  const ollama = await unloadServer({
    generate: () => ({}),
    ps: () => ({ body: { models: [{ name: 'test:1b', size: 10 }] } }),
  });
  try {
    const result = await unloadModel(ollama.endpoint, 'test:1b', 2000);
    assert.equal(result.status, 'unload-failed');
    assert.match(result.detail, /still loaded/);
  } finally {
    await ollama.close();
  }
});

test('an unload answer carrying an error object is unload-failed', async () => {
  const ollama = await unloadServer({
    generate: () => ({ body: { error: 'model is in use' } }),
    ps: () => ({ body: { models: [] } }),
  });
  try {
    const result = await unloadModel(ollama.endpoint, 'test:1b', 2000);
    assert.equal(result.status, 'unload-failed');
  } finally {
    await ollama.close();
  }
});

test('an unreachable endpoint during unload is unload-failed', async () => {
  const ollama = await fakeOllama((request, response) => response.end('{}'));
  const endpoint = { origin: ollama.origin, loopback: true, label: ollama.origin };
  await ollama.close();
  const result = await unloadModel(endpoint, 'test:1b', 1000);
  assert.equal(result.status, 'unload-failed');
});

// ---------------------------------------------------------------------------
// CLI validation
// ---------------------------------------------------------------------------

test('defaults are the documented ones', () => {
  const parsed = parseArgs([]);
  assert.equal(parsed.run, false);
  assert.equal(parsed.help, false);
  assert.deepEqual(parsed.config, {
    model: 'qwen2.5:1.5b', context: 4096, runs: 3, threads: 0, predict: 220, seed: 20260101, timeout: 120000,
  });
});

test('every documented option is accepted, in both value forms', () => {
  const parsed = parseArgs([
    '--run', '--model', 'qwen3:4b', '--context=8192', '--runs', '5',
    '--threads', '8', '--predict', '512', '--timeout=30000', '--hardware-label', 'test laptop',
    '--seed', '7',
  ]);
  assert.equal(parsed.run, true);
  assert.equal(parsed.config.model, 'qwen3:4b');
  assert.equal(parsed.config.context, 8192);
  assert.equal(parsed.config.runs, 5);
  assert.equal(parsed.config.threads, 8);
  assert.equal(parsed.config.predict, 512);
  assert.equal(parsed.config.timeout, 30000);
  assert.equal(parsed.config.hardwareLabel, 'test laptop');
  assert.equal(parsed.config.seed, 7);
});

test('invalid numbers are rejected', () => {
  for (const argv of [
    ['--context', 'abc'], ['--context', '-1'], ['--context', '0'], ['--context', '1e9'],
    ['--context', 'Infinity'], ['--context', 'NaN'], ['--runs', '0'], ['--runs', '21'],
    ['--threads', '-4'], ['--predict', '9000'], ['--timeout', '10'], ['--runs', '2.5'],
  ]) {
    assert.throws(() => parseArgs(argv), (error) => {
      assert.equal(error.code, 'cli-invalid', `${argv.join(' ')} should be rejected`);
      return true;
    }, argv.join(' '));
  }
});

test('a missing option value is rejected', () => {
  assert.throws(() => parseArgs(['--model']), (error) => error.code === 'cli-invalid');
  assert.throws(() => parseArgs(['--model', '--runs', '3']), (error) => error.code === 'cli-invalid');
});

test('unknown options and stray arguments are rejected', () => {
  assert.throws(() => parseArgs(['--nope']), (error) => error.code === 'cli-invalid');
  assert.throws(() => parseArgs(['extra']), (error) => error.code === 'cli-invalid');
  assert.throws(() => parseArgs(['--run=yes']), (error) => error.code === 'cli-invalid');
});

test('a model id that is not a model id is rejected', () => {
  for (const model of ['has space', 'semi;colon', '', 'quote"here', '..']) {
    assert.throws(() => parseArgs(['--model', model]), (error) => error.code === 'cli-invalid', model);
  }
  assert.equal(parseArgs(['--model', 'hf.co/user/model:q4']).config.model, 'hf.co/user/model:q4');
});

test('--help is recognised and guessed nowhere else', () => {
  const parsed = parseArgs(['--help']);
  assert.equal(parsed.help, true);
  assert.equal(parsed.run, false);
});

test('the hardware label is bounded and control characters are refused', () => {
  assert.throws(() => parseArgs(['--hardware-label', 'x'.repeat(81)]), (error) => error.code === 'cli-invalid');
  assert.throws(() => parseArgs(['--hardware-label', 'a\tb']), (error) => error.code === 'cli-invalid');
});

test('an invalid command line exits 2 without contacting the endpoint', async () => {
  const ollama = await fakeOllama((request, response) => response.end('{}'));
  try {
    const result = await execFileAsync(process.execPath, [SCRIPT, '--run', '--runs', 'abc'], {
      encoding: 'utf8',
      env: { ...process.env, OLLAMA_URL: ollama.origin },
    }).catch((error) => error);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /cli-invalid/);
    assert.equal(ollama.requests.length, 0, 'configuration errors must not reach the network');
  } finally {
    await ollama.close();
  }
});

test('--help prints usage and exits 0 without contacting the endpoint', async () => {
  const ollama = await fakeOllama((request, response) => response.end('{}'));
  try {
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT, '--help'], {
      encoding: 'utf8',
      env: { ...process.env, OLLAMA_URL: ollama.origin },
    });
    assert.match(stdout, /Usage:/);
    assert.match(stdout, /--allow-remote/);
    assert.equal(ollama.requests.length, 0);
  } finally {
    await ollama.close();
  }
});

test('without --run the protocol is printed and nothing is sent', async () => {
  const ollama = await fakeOllama((request, response) => response.end('{}'));
  try {
    const { stdout } = await execFileAsync(process.execPath, [SCRIPT], {
      encoding: 'utf8',
      env: { ...process.env, OLLAMA_URL: ollama.origin },
    });
    assert.match(stdout, /no network calls performed/);
    assert.equal(ollama.requests.length, 0);
  } finally {
    await ollama.close();
  }
});

// ---------------------------------------------------------------------------
// Endpoint safety
// ---------------------------------------------------------------------------

test('a loopback endpoint is reported as itself', () => {
  const endpoint = parseEndpoint('http://127.0.0.1:11434');
  assert.equal(endpoint.loopback, true);
  assert.equal(endpoint.label, 'http://127.0.0.1:11434');
  assert.equal(parseEndpoint('http://localhost:11434').loopback, true);
  assert.equal(parseEndpoint('http://[::1]:11434').loopback, true);
});

test('embedded credentials are refused', () => {
  assert.throws(() => parseEndpoint('http://user:pass@127.0.0.1:11434'), (error) => error.code === 'endpoint-credentials');
});

test('query strings, fragments and other schemes are refused', () => {
  assert.throws(() => parseEndpoint('http://127.0.0.1:11434/?token=x'), (error) => error.code === 'endpoint-invalid');
  assert.throws(() => parseEndpoint('http://127.0.0.1:11434/#x'), (error) => error.code === 'endpoint-invalid');
  assert.throws(() => parseEndpoint('file:///tmp/ollama'), (error) => error.code === 'endpoint-invalid');
  assert.throws(() => parseEndpoint('not a url'), (error) => error.code === 'endpoint-invalid');
});

test('a remote endpoint needs --allow-remote and stays redacted in reports', () => {
  assert.throws(() => parseEndpoint('http://192.168.1.50:11434'), (error) => error.code === 'endpoint-remote');
  const endpoint = parseEndpoint('http://192.168.1.50:11434', { allowRemote: true });
  assert.equal(endpoint.loopback, false);
  assert.equal(endpoint.label, 'remote-endpoint (host redacted)');
  assert.ok(!endpoint.label.includes('192.168'));
});

test('a remote endpoint without the flag exits 2 before any request', async () => {
  const ollama = await fakeOllama((request, response) => response.end('{}'));
  try {
    const result = await execFileAsync(process.execPath, [SCRIPT, '--run'], {
      encoding: 'utf8',
      env: { ...process.env, OLLAMA_URL: 'http://10.0.0.5:11434' },
    }).catch((error) => error);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /endpoint-remote/);
    assert.equal(ollama.requests.length, 0);
  } finally {
    await ollama.close();
  }
});

// ---------------------------------------------------------------------------
// Statistics and quality
// ---------------------------------------------------------------------------

test('the median is the middle value on odd counts and the mean of two on even counts', () => {
  assert.equal(median([3]), 3);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
  assert.equal(median([null, undefined, NaN, 5]), 5, 'missing values are skipped, not counted as zero');
});

test('a metric reports the count of values it actually measured', () => {
  const metric = describeMetric([10, null, 20, undefined], 1);
  assert.equal(metric.median, 15);
  assert.equal(metric.count, 2, 'null is missing data, not a measurement of zero');
  assert.equal(metric.min, 10);
  assert.equal(metric.max, 20);
  assert.deepEqual(describeMetric([null, null], 1), { median: null, count: 0, min: null, max: null });
});

test('a scenario states what its heuristic can see', () => {
  assert.equal(SCENARIOS.length, 4);
  const ids = SCENARIOS.map((scenario) => scenario.id);
  assert.deepEqual(ids, ['ru-casual', 'ru-technical', 'en-dialogue', 'multi-turn-recall']);
  assert.ok(!ids.includes('long-context'), 'the renamed scenario keeps no stale id');
  for (const scenario of SCENARIOS) {
    assert.ok(scenario.heuristic.length > 10, `${scenario.id} needs a stated heuristic`);
    assert.ok(scenario.messages.length >= 2);
  }
});

test('quality failures carry an explicit reason', () => {
  const [casual, , , recall] = SCENARIOS;
  assert.deepEqual(evaluateQuality(casual, { text: 'ok' }).reason, 'heuristic-failed');
  assert.deepEqual(evaluateQuality(casual, { text: '' }).reason, 'empty-response');
  assert.deepEqual(evaluateQuality(casual, { text: 'Hello, everything is fine.' }).passed, true);
  assert.equal(evaluateQuality(recall, { text: 'the number was 73194' }).passed, true);
  assert.equal(evaluateQuality(recall, { text: 'I do not remember' }).passed, false);
});

test('the runtime check compares against the project declaration', () => {
  const runtime = checkRuntime();
  assert.equal(typeof runtime.node, 'string');
  assert.match(runtime.required, /\d+\.\d+/);
  assert.equal(satisfiesRange([22, 22, 3], '^24.15.0 || ^26.0.0'), false);
  assert.equal(satisfiesRange([24, 15, 0], '^24.15.0 || ^26.0.0'), true);
  assert.equal(satisfiesRange([26, 1, 0], '^24.15.0 || ^26.0.0'), true);
  assert.equal(satisfiesRange([27, 0, 0], '^24.15.0 || ^26.0.0'), false);
});

// ---------------------------------------------------------------------------
// End to end: a full run against a fake Ollama
// ---------------------------------------------------------------------------

function scriptedServer({ psModels = [], failChatsFrom = Infinity } = {}) {
  let chats = 0;
  let chatsInScenario = 0;
  // 10 tokens in 0.4 s is 25 tokens/s; the three warm runs of a scenario see
  // 8, 12 and 10 tokens, so their median is 25 and the last run is not the
  // median. A last-run sample would report 20.
  const evalCounts = [8, 12, 10];
  return fakeOllama((request, response) => {
    if (request.path === '/api/generate') {
      chatsInScenario = 0;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ model: 'test:1b', done: true, response: '' }));
      return;
    }
    if (request.path === '/api/ps') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ models: psModels }));
      return;
    }
    if (request.path === '/api/chat') {
      chats += 1;
      const evalCount = evalCounts[chatsInScenario % evalCounts.length];
      chatsInScenario += 1;
      if (chats >= failChatsFrom) {
        response.writeHead(500, { 'content-type': 'application/json' });
        response.end('{"error":"engine crashed"}');
        return;
      }
      // Long enough and specific enough to satisfy all four heuristics, so a
      // scenario's pass ratio reflects the measurement path, not the fixture.
      const answer = 'token context code failed three 73194 and a deliberately long tail for the length checks';
      ndjson(response, [
        completion(answer.slice(0, 10)),
        completion(answer.slice(10)),
        { ...finalStats, eval_count: evalCount, eval_duration: 400_000_000 },
      ]);
      return;
    }
    response.writeHead(404);
    response.end();
  });
}

test('a full run reports medians, pass ratio and a verified cold start', async () => {
  const ollama = await scriptedServer();
  const chunks = [];
  const stdout = { write: (chunk) => chunks.push(chunk) };
  const stderr = { write: () => {} };
  try {
    const code = await runBenchmark(
      { model: 'test:1b', context: 512, runs: 3, threads: 0, predict: 32, timeout: 5000, allowRemote: false },
      { env: { OLLAMA_URL: ollama.origin }, stdout, stderr },
    );
    assert.equal(code, 0);
    const report = JSON.parse(chunks.join(''));
    assert.equal(report.schemaVersion, 2);
    assert.equal(report.synthetic, false);
    assert.equal(report.endpoint, ollama.origin);
    assert.equal(report.endpointKind, 'loopback');
    assert.equal(report.model, 'test:1b');
    assert.equal(report.scenarios.length, 4);
    assert.equal(report.protocol.warmRunsPerScenario, 3);
    // A result nobody can reproduce is not a measurement: the sampler settings
    // that shape the answer are part of the report.
    assert.equal(report.protocol.temperature, 0.4);
    assert.equal(report.protocol.seed, 20260101);

    for (const scenario of report.scenarios) {
      assert.equal(scenario.coldStart.status, 'confirmed-cold');
      assert.equal(scenario.coldStart.coldMeasurementValid, true);
      assert.equal(scenario.warm.length, 3);
      // The three warm runs measure 20, 30 and 25 tokens/s: the median is 25.
      // Sampling only the last run would report 25 by luck here, so the next
      // assertion pins the individual values as well.
      assert.equal(scenario.statistics.tokensPerSecond.count, 3);
      assert.equal(scenario.statistics.tokensPerSecond.median, 25);
      assert.deepEqual(
        scenario.warm.map((run) => run.tokensPerSecond).sort((left, right) => left - right),
        [20, 25, 30],
      );
      assert.equal(scenario.statistics.fullAnswerLatencyMs.count, 3);
      assert.equal(scenario.statistics.timeToFirstTokenMs.count, 3);
      assert.equal(scenario.quality.totalRuns, 3);
      assert.equal(scenario.quality.passedRuns, 3);
      assert.equal(scenario.quality.passRatio, 1);
      assert.deepEqual(scenario.quality.failures, []);
    }
    assert.equal(report.summary.totalRuns, 12);
    assert.equal(report.summary.passedRuns, 12);
    assert.equal(report.summary.passRatio, 1);
    assert.equal(report.summary.coldStart.confirmed, 4);
    assert.equal(report.hardware.label, null);
  } finally {
    await ollama.close();
  }
});

test('the report never contains the raw endpoint when the endpoint is remote', () => {
  const endpoint = parseEndpoint('http://192.168.7.9:11434', { allowRemote: true });
  const report = benchmark.buildReport({
    endpoint,
    model: 'test:1b',
    settings: { numCtx: 512, numPredict: 32, numThread: 0, timeoutMs: 5000, runs: 1, keepAlive: '10m' },
    runtime: { node: '22.0.0', required: '^24.15.0 || ^26.0.0', supported: false },
    hardwareLabel: null,
    ps: null,
    scenarios: [],
  });
  assert.equal(report.endpoint, 'remote-endpoint (host redacted)');
  assert.equal(report.endpointKind, 'remote');
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes('192.168'), 'a LAN address must not reach the report');
  assert.ok(!serialized.includes('11434'), 'a remote port must not reach the report');
});

test('failed runs are counted as failures with their error code', async () => {
  // Three chats belong to the first scenario (one cold, two warm), so a failure
  // from the fourth chat onwards lands entirely inside the second scenario.
  const ollama = await scriptedServer({ failChatsFrom: 4 });
  const chunks = [];
  try {
    const code = await runBenchmark(
      { model: 'test:1b', context: 512, runs: 2, threads: 0, predict: 32, timeout: 5000, allowRemote: false },
      { env: { OLLAMA_URL: ollama.origin }, stdout: { write: (chunk) => chunks.push(chunk) }, stderr: { write: () => {} } },
    );
    const report = JSON.parse(chunks.join(''));
    const first = report.scenarios[0];
    const second = report.scenarios[1];
    assert.equal(first.cold.ok, true, 'the first scenario completes before the injected failure');
    assert.equal(first.quality.passedRuns, 2);
    assert.equal(second.cold.ok, false);
    assert.equal(second.cold.error.code, 'http-error');
    assert.equal(second.warm.length, 2);
    assert.equal(second.warm[0].ok, false);
    assert.equal(second.warm[0].error.code, 'http-error');
    assert.equal(second.quality.failedRuns, 2);
    assert.equal(second.quality.passedRuns, 0);
    assert.equal(second.quality.passRatio, 0);
    assert.equal(second.quality.failures[0].reason, 'http-error');
    assert.equal(second.statistics.fullAnswerLatencyMs.count, 0);
    assert.equal(second.statistics.fullAnswerLatencyMs.median, null);
    // Every chat from the fourth onwards fails, so the last three scenarios
    // contribute two failed runs each.
    assert.equal(report.summary.failedRuns, 6);
    assert.equal(code, 1, 'a scenario without a single measurement is not a successful run');
  } finally {
    await ollama.close();
  }
});

test('a run against a missing model exits 1 and says why', async () => {
  const ollama = await fakeOllama((request, response) => {
    if (request.path === '/api/generate') {
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{"error":"model not found"}');
      return;
    }
    if (request.path === '/api/ps') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"models":[]}');
      return;
    }
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end('{"error":"model \\"test:1b\\" not found"}');
  });
  const error = await execFileAsync(process.execPath, [SCRIPT, '--run', '--runs', '1', '--model', 'test:1b'], {
    encoding: 'utf8',
    env: { ...process.env, OLLAMA_URL: ollama.origin },
  }).catch((failure) => failure);
  try {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.equal(report.scenarios[0].warm[0].error.code, 'model-missing');
    assert.equal(report.scenarios[0].coldStart.status, 'unload-failed');
    assert.match(error.stderr, /no measurement/);
  } finally {
    await ollama.close();
  }
});

test('the CLI writes the report to stdout and progress to stderr', async () => {
  const ollama = await scriptedServer();
  try {
    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [SCRIPT, '--run', '--runs', '1', '--model', 'test:1b', '--context', '512', '--predict', '32'],
      { encoding: 'utf8', env: { ...process.env, OLLAMA_URL: ollama.origin } },
    );
    const report = JSON.parse(stdout);
    assert.equal(report.scenarios.length, 4);
    assert.match(stderr, /ru-casual/);
    assert.ok(!stdout.includes('ru-casual\nbenchmark'), 'progress lines must not corrupt the JSON on stdout');
  } finally {
    await ollama.close();
  }
});

test('the hardware label is carried into the report when given', async () => {
  const ollama = await scriptedServer();
  const chunks = [];
  try {
    await runBenchmark(
      {
        model: 'test:1b', context: 512, runs: 1, threads: 0, predict: 32, timeout: 5000,
        allowRemote: false, hardwareLabel: 'owner laptop, 16 GB',
      },
      { env: { OLLAMA_URL: ollama.origin }, stdout: { write: (chunk) => chunks.push(chunk) }, stderr: { write: () => {} } },
    );
    const report = JSON.parse(chunks.join(''));
    assert.equal(report.hardware.label, 'owner laptop, 16 GB');
  } finally {
    await ollama.close();
  }
});
