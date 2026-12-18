#!/usr/bin/env node
'use strict';

/**
 * Reproducible local benchmark for FemBot's Ollama runtime.
 *
 * It talks to one endpoint only: the local Ollama server named by `OLLAMA_URL`
 * (default `http://127.0.0.1:11434`). No cloud API, no telemetry, no secrets are
 * read or sent, and redirects are never followed: a benchmark that silently ends
 * up somewhere else measures something else.
 *
 * Usage:
 *   node scripts/benchmark.js                    print the protocol, call nothing
 *   node scripts/benchmark.js --run              run with the defaults
 *   node scripts/benchmark.js --run --model qwen3:0.8b --context 4096 --runs 3
 *   node scripts/benchmark.js --help             every option
 *
 * Why this file parses the stream itself: Ollama's native `/api/chat` answers
 * with NDJSON (one JSON object per line), not with Server-Sent Events. A parser
 * that looks for `data:` prefixes therefore finds nothing and reports an empty
 * answer with no timing, which is worse than failing: it looks like a result.
 * Everything below treats a stream that does not end with a valid `done` object
 * as an error.
 *
 * RAM peak and CPU load are reported as null by design: a Node process cannot
 * measure the Ollama process reliably on Windows. Capture those externally and
 * record them beside the JSON. The `--hardware-label` option exists so the owner
 * can name the machine deliberately instead of shipping a fingerprint baked into
 * the source.
 */

const fs = require('node:fs');
const path = require('node:path');

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/**
 * A stream that ignores its bounds is a stream that can take the process with
 * it. Both limits are far above anything a chat completion produces: a 4-bit
 * 7B model answering 8192 tokens emits well under a megabyte of JSON.
 */
const LIMITS = Object.freeze({
  maxLineBytes: 1024 * 1024,
  maxResponseBytes: 16 * 1024 * 1024,
});

const DEFAULT_URL = 'http://127.0.0.1:11434';
const TEMPERATURE = 0.4;
// Sampling is seeded so two runs of the same build on the same machine produce
// the same token stream as far as Ollama's sampler allows. A benchmark whose
// answers change between runs cannot be compared with itself.
const SEED = 20260101;
const KEEP_ALIVE = '10m';
const NDJSON_CONTENT_TYPE = 'application/x-ndjson';
const SCHEMA_VERSION = 2;

// ---------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------

/**
 * Four fixed prompts, identical for every model, so two runs are comparable.
 *
 * The Russian text is a runtime test fixture, not documentation: it is what the
 * bot is actually asked, and measuring Russian latency on an English prompt
 * would measure a different thing. `heuristic` states what the check can and
 * cannot see; none of these checks verifies factual truth.
 */
const SCENARIOS = Object.freeze([
  Object.freeze({
    id: 'ru-casual',
    label: 'Russian casual conversation',
    heuristic: 'non-empty answer between 6 and 300 characters',
    messages: Object.freeze([
      Object.freeze({ role: 'system', content: 'Отвечай коротко, по-русски, с лёгким сарказмом.' }),
      Object.freeze({ role: 'user', content: 'Привет! Как дела?' }),
    ]),
    expect: (text) => text.length > 5 && text.length < 300,
  }),
  Object.freeze({
    id: 'ru-technical',
    label: 'Russian technical explanation',
    heuristic: 'mentions context or tokens and runs longer than 40 characters',
    messages: Object.freeze([
      Object.freeze({ role: 'system', content: 'Отвечай точно и по существу.' }),
      Object.freeze({ role: 'user', content: 'Объясни одним абзацем, зачем нужен num_ctx в Ollama.' }),
    ]),
    expect: (text) => /контекст|token|токен/i.test(text) && text.length > 40,
  }),
  Object.freeze({
    id: 'en-dialogue',
    label: 'English dialogue',
    heuristic: 'mentions the situation and runs longer than 20 characters',
    messages: Object.freeze([
      Object.freeze({ role: 'system', content: 'Answer in English, keep a dry sense of humour.' }),
      Object.freeze({ role: 'user', content: 'My code failed three times. Should I be impressed?' }),
    ]),
    expect: (text) => /code|failed|three/i.test(text) && text.length > 20,
  }),
  Object.freeze({
    // Previously called `long-context`. Four turns are not a long context: they
    // test whether the model still holds a number across turns, which is the
    // question the scenario actually asks.
    id: 'multi-turn-recall',
    label: 'Multi-turn number recall',
    heuristic: 'repeats the number given two turns earlier',
    deprecatedAliases: Object.freeze(['long-context']),
    messages: Object.freeze([
      Object.freeze({ role: 'system', content: 'Use the earlier turns. Answer briefly.' }),
      Object.freeze({ role: 'user', content: 'Запомни число 73194. Я спрошу его позже.' }),
      Object.freeze({ role: 'assistant', content: 'Запомнил: 73194.' }),
      Object.freeze({ role: 'user', content: 'Какое число я просил запомнить?' }),
    ]),
    expect: (text) => text.includes('73194'),
  }),
]);

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/**
 * Every failure carries a machine-readable `code`. The report keeps that code
 * instead of a bare null, so a timeout and a wrong Content-Type stay
 * distinguishable after the fact.
 */
class BenchmarkError extends Error {
  constructor(code, message, details = null) {
    super(message);
    this.name = 'BenchmarkError';
    this.code = code;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

function isFiniteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Median of the values that exist. Missing metrics are missing: they are not
 * zero, and they do not drag the median down. Returns null when nothing valid
 * was measured, together with the count so the reader can see the difference
 * between "0 tokens/s" and "no measurement".
 */
function median(values) {
  const usable = values.filter(isFiniteNumber).sort((left, right) => left - right);
  if (usable.length === 0) return null;
  const middle = Math.floor(usable.length / 2);
  const value = usable.length % 2 === 1
    ? usable[middle]
    : (usable[middle - 1] + usable[middle]) / 2;
  return value;
}

function round(value, digits) {
  if (!isFiniteNumber(value)) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function describeMetric(values, digits) {
  const usable = values.filter(isFiniteNumber);
  const center = median(usable);
  return {
    median: center === null ? null : round(center, digits),
    count: usable.length,
    min: usable.length ? round(Math.min(...usable), digits) : null,
    max: usable.length ? round(Math.max(...usable), digits) : null,
  };
}

// ---------------------------------------------------------------------------
// Endpoint handling
// ---------------------------------------------------------------------------

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost', '0:0:0:0:0:0:0:1']);

function isLoopbackHost(hostname) {
  if (LOOPBACK_HOSTS.has(hostname)) return true;
  // 127.0.0.0/8 is loopback, not a LAN address.
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

/**
 * Parse and sanitise the configured endpoint.
 *
 * Rejected outright: embedded credentials, query strings, fragments, non-HTTP
 * schemes. A remote endpoint needs `--allow-remote`, because sending prompts to
 * a machine that is not this one is a decision, not a default.
 */
function parseEndpoint(rawUrl, { allowRemote = false } = {}) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BenchmarkError('endpoint-invalid', 'Ollama URL is not a valid URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new BenchmarkError('endpoint-invalid', `unsupported protocol ${url.protocol.replace(':', '')}: use http or https`);
  }
  if (url.username || url.password) {
    throw new BenchmarkError('endpoint-credentials', 'Ollama URL must not contain embedded credentials');
  }
  if (url.search) {
    throw new BenchmarkError('endpoint-invalid', 'Ollama URL must not contain a query string');
  }
  if (url.hash) {
    throw new BenchmarkError('endpoint-invalid', 'Ollama URL must not contain a fragment');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const loopback = isLoopbackHost(hostname);
  if (!loopback && !allowRemote) {
    throw new BenchmarkError(
      'endpoint-remote',
      'the configured Ollama endpoint is not on this machine; pass --allow-remote to accept that',
    );
  }
  const origin = `${url.protocol}//${url.host}`;
  return {
    origin,
    loopback,
    // Reports show a loopback origin, which is public knowledge, and never a
    // remote host name, LAN address or port.
    label: loopback ? origin : 'remote-endpoint (host redacted)',
  };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const USAGE = `FemBot local Ollama benchmark

Usage:
  node scripts/benchmark.js [options]          print the protocol, call nothing
  node scripts/benchmark.js --run [options]    run the benchmark and print JSON
  node scripts/benchmark.js --help             this text

Options:
  --run                     actually call Ollama; without it nothing is sent
  --model <name>            model id (default qwen2.5:1.5b)
  --context <n>             num_ctx, 128-262144 (default 4096)
  --runs <n>                warm runs per scenario, 1-20 (default 3)
  --threads <n>             num_thread, 0 means let Ollama decide (default 0)
  --predict <n>             num_predict, 1-8192 (default 220)
  --seed <n>                sampler seed, 0-4294967295 (default ${SEED})
  --timeout <ms>            per-request timeout, 1000-900000 (default 120000)
  --hardware-label <text>   how to name this machine in the report (max 80 chars)
  --allow-remote            accept an OLLAMA_URL that is not loopback
  --help                    print this text and exit

Environment:
  OLLAMA_URL                endpoint, default ${DEFAULT_URL}
                            Credentials, query strings and fragments are refused.

Exit codes:
  0  the run completed and every scenario produced at least one measurement
  1  Ollama failed, a stream was invalid, or a scenario produced no measurement
  2  the command line or the endpoint configuration is invalid (no request sent)
`;

const OPTIONS = Object.freeze({
  model: { kind: 'string' },
  context: { kind: 'int', min: 128, max: 262144 },
  runs: { kind: 'int', min: 1, max: 20 },
  threads: { kind: 'int', min: 0, max: 256 },
  predict: { kind: 'int', min: 1, max: 8192 },
  seed: { kind: 'int', min: 0, max: 4294967295 },
  timeout: { kind: 'int', min: 1000, max: 900000 },
  'hardware-label': { kind: 'string', maxLength: 80 },
});

const FLAGS = new Set(['run', 'allow-remote', 'help']);

const DEFAULTS = Object.freeze({
  model: 'qwen2.5:1.5b',
  context: 4096,
  runs: 3,
  threads: 0,
  predict: 220,
  seed: SEED,
  timeout: 120000,
});

function parseIntegerOption(name, raw, spec) {
  if (!/^\d+$/.test(raw)) {
    throw new BenchmarkError('cli-invalid', `--${name} must be a whole number, got ${JSON.stringify(raw)}`);
  }
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new BenchmarkError('cli-invalid', `--${name} is not a finite number`);
  }
  if (value < spec.min || value > spec.max) {
    throw new BenchmarkError('cli-invalid', `--${name} must be between ${spec.min} and ${spec.max}, got ${value}`);
  }
  return value;
}

function parseStringOption(name, raw, spec) {
  const value = raw.trim();
  if (value === '') {
    throw new BenchmarkError('cli-invalid', `--${name} must not be empty`);
  }
  if (spec.maxLength && [...value].length > spec.maxLength) {
    throw new BenchmarkError('cli-invalid', `--${name} is longer than ${spec.maxLength} characters`);
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) {
    throw new BenchmarkError('cli-invalid', `--${name} must not contain control characters`);
  }
  if (name === 'model' && (!/^[\w.:/@-]+$/.test(value) || /\.\./.test(value))) {
    throw new BenchmarkError('cli-invalid', `--${name} does not look like an Ollama model id`);
  }
  return value;
}

/**
 * Parse the command line. Nothing here touches the network: an invalid
 * configuration must fail before the first request, not in the middle of a run.
 */
function parseArgs(argv, env = process.env) {
  const values = { ...DEFAULTS };
  const flags = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const raw = argv[index];
    if (!raw.startsWith('--')) {
      throw new BenchmarkError('cli-invalid', `unexpected argument ${JSON.stringify(raw)}`);
    }
    const equals = raw.indexOf('=');
    const name = (equals === -1 ? raw.slice(2) : raw.slice(2, equals)).trim();
    const inlineValue = equals === -1 ? null : raw.slice(equals + 1);

    if (FLAGS.has(name)) {
      if (inlineValue !== null) {
        throw new BenchmarkError('cli-invalid', `--${name} does not take a value`);
      }
      flags.add(name);
      continue;
    }

    const spec = OPTIONS[name];
    if (!spec) {
      throw new BenchmarkError('cli-invalid', `unknown option --${name} (see --help)`);
    }
    let value = inlineValue;
    if (value === null) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new BenchmarkError('cli-invalid', `--${name} needs a value`);
      }
      value = next;
      index += 1;
    }
    values[name === 'hardware-label' ? 'hardwareLabel' : name] = spec.kind === 'int'
      ? parseIntegerOption(name, value, spec)
      : parseStringOption(name, value, spec);
  }

  return {
    help: flags.has('help'),
    run: flags.has('run'),
    allowRemote: flags.has('allow-remote'),
    config: values,
  };
}

// ---------------------------------------------------------------------------
// Runtime support
// ---------------------------------------------------------------------------

/**
 * The project declares its supported Node versions in `package.json`. Comparing
 * the running process against that declaration is cheap and keeps a benchmark
 * result from being quoted on a runtime nobody supports.
 */
function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(text).trim());
  return match ? match.slice(1, 4).map(Number) : null;
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] < right[index] ? -1 : 1;
  }
  return 0;
}

function satisfiesRange(version, range) {
  return range.split('||').some((part) => {
    const clause = part.trim();
    if (!clause) return false;
    const operator = /^(\^|>=|<=|>|<|=)?/.exec(clause)[0] || '';
    const target = parseVersion(clause.slice(operator.length));
    if (!target) return false;
    const order = compareVersions(version, target);
    const sameMajor = version[0] === target[0];
    switch (operator) {
      case '^': return sameMajor && order >= 0;
      case '>=': return order >= 0;
      case '<=': return order <= 0;
      case '>': return order > 0;
      case '<': return order < 0;
      case '=':
      case '': return order === 0;
      default: return false;
    }
  });
}

function readEngines() {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
    return manifest.engines?.node ?? null;
  } catch {
    return null;
  }
}

function checkRuntime() {
  const required = readEngines();
  const current = process.versions.node;
  const version = parseVersion(current);
  const supported = !required || !version ? null : satisfiesRange(version, required);
  return { node: current, required, supported };
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

const TIMEOUT_NAMES = new Set(['TimeoutError', 'AbortError']);

/**
 * One request, one endpoint, no redirects.
 *
 * `redirect: 'manual'` matters: following a redirect would send the prompts to
 * whatever host answered with a 30x, which is exactly the thing this benchmark
 * promises not to do.
 */
async function request(url, { method = 'GET', body, timeoutMs }) {
  let response;
  try {
    response = await fetch(url, {
      method,
      redirect: 'manual',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (TIMEOUT_NAMES.has(error?.name)) {
      throw new BenchmarkError('timeout', `no response within ${timeoutMs} ms`);
    }
    const cause = error?.cause?.code ?? error?.code ?? '';
    if (cause === 'ECONNREFUSED') {
      throw new BenchmarkError('ollama-unavailable', 'nothing is listening on the configured Ollama endpoint');
    }
    if (cause === 'ENOTFOUND' || cause === 'EAI_AGAIN') {
      throw new BenchmarkError('ollama-unavailable', 'the configured Ollama host could not be resolved');
    }
    throw new BenchmarkError('network-error', `request failed: ${error?.message ?? 'unknown error'}`);
  }

  if (response.status >= 300 && response.status < 400) {
    try {
      await response.body?.cancel();
    } catch {
      // Cancelling a redirect body is housekeeping; the refusal below is the point.
    }
    throw new BenchmarkError('redirect-refused', `endpoint answered HTTP ${response.status} instead of serving the request`);
  }
  return response;
}

function mediaType(headerValue) {
  return String(headerValue ?? '').split(';')[0].trim().toLowerCase();
}

async function readBodyExcerpt(response, limit = 200) {
  try {
    const text = await response.text();
    return text.replace(/[\u0000-\u001f]+/g, ' ').slice(0, limit);
  } catch {
    return '';
  }
}

/**
 * Read a JSON response body strictly. Ollama reports its own failures as
 * `{"error": "..."}` with a 200 status in some paths, so the body is inspected
 * even when the status looks healthy.
 */
async function readJsonBody(response, what) {
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new BenchmarkError('invalid-json', `${what} returned a body that is not JSON`);
  }
  if (parsed && typeof parsed === 'object' && typeof parsed.error === 'string' && parsed.error.trim()) {
    throw new BenchmarkError('ollama-error', `${what} reported: ${parsed.error.trim().slice(0, 200)}`);
  }
  return parsed;
}

// ---------------------------------------------------------------------------
// NDJSON
// ---------------------------------------------------------------------------

/**
 * Decode one text line of the stream.
 *
 * Blank lines are skipped (the NDJSON convention permits them); every other
 * line must be a JSON object. A line that begins with `data:` is reported as
 * what it is, because that prefix is how the previous parser lost every chunk.
 */
function parseLine(line, lineNumber, limits = LIMITS) {
  const text = line.replace(/\r$/, '');
  if (text.trim() === '') return null;
  if (Buffer.byteLength(text, 'utf8') > limits.maxLineBytes) {
    throw new BenchmarkError('stream-line-too-long', `line ${lineNumber} exceeds ${limits.maxLineBytes} bytes`);
  }
  const trimmed = text.trimStart();
  if (/^data\s*:/.test(trimmed)) {
    throw new BenchmarkError(
      'invalid-ndjson',
      `line ${lineNumber} uses an SSE "data:" prefix; Ollama streams newline-delimited JSON`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    const excerpt = text.replace(/[\u0000-\u001f]+/g, ' ').slice(0, 80);
    throw new BenchmarkError('invalid-json', `line ${lineNumber} is not valid JSON: ${excerpt}`);
  }
}

/**
 * Turn a byte stream into JSON values.
 *
 * The hard parts are all in TextDecoder: `{ fatal: true }` rejects invalid UTF-8
 * instead of inserting replacement characters, `{ stream: true }` keeps a
 * multi-byte character that was split across two network chunks, and the final
 * `decode()` call flushes those held bytes. Splitting the decoded text on "\n"
 * then handles arbitrary chunk boundaries, CRLF and a last line with no newline.
 */
async function* ndjsonValues(body, { maxResponseBytes = LIMITS.maxResponseBytes, maxLineBytes = LIMITS.maxLineBytes, label = 'stream' } = {}) {
  const limits = { maxResponseBytes, maxLineBytes };
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let received = 0;
  let lineNumber = 0;

  const decodeChunk = (chunk) => {
    try {
      return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
    } catch {
      throw new BenchmarkError('invalid-utf8', `${label} contains bytes that are not valid UTF-8`);
    }
  };

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > maxResponseBytes) {
        throw new BenchmarkError('stream-too-large', `${label} exceeded ${maxResponseBytes} bytes`);
      }
      buffer += decodeChunk(value);
      let newline = buffer.indexOf('\n');
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        lineNumber += 1;
        const parsed = parseLine(line, lineNumber, limits);
        if (parsed !== null) yield parsed;
        newline = buffer.indexOf('\n');
      }
    }

    // Flush the decoder: a multi-byte character cannot end mid-sequence, so this
    // is also where a truncated tail is caught.
    buffer += decodeChunk(undefined);
    if (buffer.length > 0) {
      lineNumber += 1;
      const parsed = parseLine(buffer, lineNumber, limits);
      if (parsed !== null) yield parsed;
    }
  } catch (error) {
    if (error?.name === 'AbortError' || error?.name === 'TimeoutError') {
      throw new BenchmarkError('timeout', `${label} stopped before the completion object arrived`);
    }
    if (error instanceof BenchmarkError) throw error;
    throw new BenchmarkError('stream-interrupted', `${label} failed while reading: ${error?.message ?? 'unknown error'}`);
  } finally {
    // Released whether the consumer read everything, broke out early, or threw.
    try {
      await reader.cancel();
    } catch {
      // A reader that already errored does not need cancelling twice.
    }
  }
}

// ---------------------------------------------------------------------------
// Chat
// ---------------------------------------------------------------------------

function contentOf(chunk) {
  const delta = chunk?.message?.content;
  return typeof delta === 'string' ? delta : '';
}

/**
 * Validate one NDJSON object from `/api/chat` and pull out what it carries.
 *
 * The shapes Ollama produces: a content chunk (`message.content`), a final
 * statistics object (`done: true` with `eval_count`/`eval_duration`), and an
 * error object. Anything else is a protocol error, not something to skip.
 */
function readChatChunk(chunk, state) {
  if (chunk === null || typeof chunk !== 'object' || Array.isArray(chunk)) {
    throw new BenchmarkError('invalid-stream-shape', 'a stream line is not a JSON object');
  }
  if (typeof chunk.error === 'string' && chunk.error.trim()) {
    throw new BenchmarkError(
      chunk.error.includes('not found') ? 'model-missing' : 'ollama-error',
      `Ollama reported: ${chunk.error.trim().slice(0, 200)}`,
    );
  }
  if (state.done) {
    throw new BenchmarkError('stream-after-completion', 'the stream continued after the completion object');
  }
  const delta = contentOf(chunk);
  if (delta) state.timestamps.push({ at: performance.now(), delta });
  if (chunk.done === true) {
    state.done = true;
    state.final = chunk;
    return;
  }
  if (chunk.done !== undefined && typeof chunk.done !== 'boolean') {
    throw new BenchmarkError('invalid-stream-shape', 'the `done` field is not a boolean');
  }
  if (!chunk.message && delta === '') {
    throw new BenchmarkError('invalid-stream-shape', 'a stream line has neither message content nor completion statistics');
  }
}

/**
 * One streaming completion, measured.
 *
 * Returns a measurement or throws. It never returns a "successful" object for a
 * stream that did not end with `done: true`: that is the difference between a
 * slow answer and no answer at all.
 */
async function streamChat({ endpoint, model, messages, settings }) {
  const startedAt = performance.now();
  const response = await request(`${endpoint.origin}/api/chat`, {
    method: 'POST',
    timeoutMs: settings.timeoutMs,
    body: {
      model,
      messages,
      stream: true,
      think: false,
      keep_alive: settings.keepAlive,
      options: {
        temperature: TEMPERATURE,
        seed: settings.seed,
        num_ctx: settings.numCtx,
        num_predict: settings.numPredict,
        ...(settings.numThread > 0 ? { num_thread: settings.numThread } : {}),
      },
    },
  });

  if (response.status === 404) {
    const excerpt = await readBodyExcerpt(response);
    throw new BenchmarkError('model-missing', `Ollama does not have the model "${model}"${excerpt ? `: ${excerpt}` : ''}`);
  }
  if (!response.ok) {
    const excerpt = await readBodyExcerpt(response);
    throw new BenchmarkError('http-error', `Ollama answered HTTP ${response.status}${excerpt ? `: ${excerpt}` : ''}`, {
      status: response.status,
    });
  }
  if (!response.body) {
    throw new BenchmarkError('empty-stream', 'Ollama answered without a response body');
  }
  const type = mediaType(response.headers.get('content-type'));
  if (type !== NDJSON_CONTENT_TYPE) {
    try {
      await response.body.cancel();
    } catch {
      // Nothing to release if the body is already gone.
    }
    throw new BenchmarkError(
      'invalid-content-type',
      `expected ${NDJSON_CONTENT_TYPE}, got ${type || 'no content type'}`,
    );
  }

  const state = { done: false, final: null, timestamps: [] };
  let chunks = 0;
  for await (const chunk of ndjsonValues(response.body, { label: 'chat stream' })) {
    readChatChunk(chunk, state);
    chunks += 1;
  }

  const finishedAt = performance.now();
  if (!state.done) {
    throw new BenchmarkError('stream-incomplete', `the stream ended after ${chunks} line(s) without a completion object`);
  }

  const text = state.timestamps.map((entry) => entry.delta).join('').trim();
  const firstTokenAt = state.timestamps.length ? state.timestamps[0].at : null;
  const final = state.final ?? {};
  const evalCount = isFiniteNumber(final.eval_count) ? final.eval_count : null;
  const evalDurationNs = isFiniteNumber(final.eval_duration) && final.eval_duration > 0 ? final.eval_duration : null;
  const ttftMs = firstTokenAt === null ? null : firstTokenAt - startedAt;
  const latencyMs = finishedAt - startedAt;

  return {
    ok: true,
    text,
    latencyMs: round(latencyMs, 1),
    timeToFirstTokenMs: ttftMs === null ? null : round(ttftMs, 1),
    tokensPerSecond: evalCount === null || evalDurationNs === null
      ? null
      : round((evalCount / evalDurationNs) * 1e9, 2),
    // Wall-clock rate measured here, next to the rate Ollama reports itself:
    // when the two disagree the machine was busy or the model was swapped.
    tokensPerSecondObserved: evalCount === null || ttftMs === null || latencyMs - ttftMs <= 0
      ? null
      : round((evalCount / (latencyMs - ttftMs)) * 1000, 2),
    metrics: {
      evalCount,
      evalDurationNs,
      promptEvalCount: isFiniteNumber(final.prompt_eval_count) ? final.prompt_eval_count : null,
      loadDurationNs: isFiniteNumber(final.load_duration) ? final.load_duration : null,
      totalDurationNs: isFiniteNumber(final.total_duration) ? final.total_duration : null,
    },
    chunks,
  };
}

// ---------------------------------------------------------------------------
// Cold start
// ---------------------------------------------------------------------------

const SAME_MODEL = (left, right) => {
  const normalize = (value) => String(value ?? '').replace(/:latest$/, '');
  return normalize(left) === normalize(right);
};

async function psSnapshot(endpoint, timeoutMs) {
  const response = await request(`${endpoint.origin}/api/ps`, { timeoutMs });
  if (!response.ok) {
    throw new BenchmarkError('http-error', `ps answered HTTP ${response.status}`);
  }
  const data = await readJsonBody(response, 'ps');
  const models = Array.isArray(data?.models) ? data.models : null;
  if (!models) {
    throw new BenchmarkError('invalid-response', 'ps returned no model list');
  }
  return models.map((model) => ({
    name: typeof model?.name === 'string' ? model.name : null,
    sizeBytes: isFiniteNumber(model?.size) ? model.size : null,
    contextLength: isFiniteNumber(model?.context_length) ? model.context_length : null,
  }));
}

/**
 * Unload the model and decide how much the result can be trusted.
 *
 * `POST /api/generate` with an empty prompt and `keep_alive: 0` is the
 * documented unload. Its HTTP status and body are checked, and `/api/ps` is
 * asked afterwards whether the model really left memory:
 *
 *   confirmed-cold  unload answered, ps no longer lists the model
 *   unverified-cold unload answered, ps could not tell us (unsupported/error)
 *   unload-failed   unload refused, errored, or ps still lists the model
 *
 * Only `confirmed-cold` may be quoted as a cold measurement.
 */
async function unloadModel(endpoint, model, timeoutMs) {
  let unloadResponse;
  try {
    unloadResponse = await request(`${endpoint.origin}/api/generate`, {
      method: 'POST',
      timeoutMs,
      body: { model, prompt: '', keep_alive: 0, stream: false },
    });
  } catch (error) {
    return { status: 'unload-failed', detail: error.code === 'timeout' ? 'unload timed out' : `unload failed: ${error.message}` };
  }

  if (!unloadResponse.ok) {
    const excerpt = await readBodyExcerpt(unloadResponse);
    return {
      status: 'unload-failed',
      detail: `unload answered HTTP ${unloadResponse.status}${excerpt ? `: ${excerpt}` : ''}`,
    };
  }
  const type = mediaType(unloadResponse.headers.get('content-type'));
  if (type === NDJSON_CONTENT_TYPE) {
    // `stream: false` should answer with one object; tolerate a one-line NDJSON
    // body but still require it to be valid.
    let last = null;
    try {
      for await (const chunk of ndjsonValues(unloadResponse.body, { label: 'unload stream' })) last = chunk;
    } catch (error) {
      return { status: 'unload-failed', detail: `unload body was unreadable: ${error.message}` };
    }
    if (last && typeof last.error === 'string') {
      return { status: 'unload-failed', detail: `unload reported: ${last.error.slice(0, 200)}` };
    }
  } else {
    try {
      await readJsonBody(unloadResponse, 'unload');
    } catch (error) {
      return { status: 'unload-failed', detail: error.message };
    }
  }

  // Give the server a moment to drop the model, then ask.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => { setTimeout(resolve, 250); });
    let snapshot;
    try {
      snapshot = await psSnapshot(endpoint, Math.min(timeoutMs, 3000));
    } catch (error) {
      return { status: 'unverified-cold', detail: `ps unavailable: ${error.code ?? 'error'}` };
    }
    const stillLoaded = snapshot.some((entry) => SAME_MODEL(entry.name, model));
    if (!stillLoaded) {
      return { status: 'confirmed-cold', detail: 'ps no longer lists the model' };
    }
    if (attempt === 2) {
      return { status: 'unload-failed', detail: 'the model is still loaded according to ps' };
    }
  }
  return { status: 'unverified-cold', detail: 'ps did not confirm the unload' };
}

// ---------------------------------------------------------------------------
// Scenario execution
// ---------------------------------------------------------------------------

function evaluateQuality(scenario, measurement) {
  if (!measurement.text) {
    return { passed: false, reason: 'empty-response', heuristic: scenario.heuristic };
  }
  const passed = Boolean(scenario.expect(measurement.text));
  return {
    passed,
    reason: passed ? null : 'heuristic-failed',
    heuristic: scenario.heuristic,
  };
}

function formatFailure(error) {
  return {
    code: error instanceof BenchmarkError ? error.code : 'unexpected-error',
    message: String(error?.message ?? error).slice(0, 300),
  };
}

/**
 * One scenario: unload, one cold attempt, then N warm runs.
 *
 * Every warm run is kept and judged on its own. A run that throws is stored as a
 * failure with its code; it is not dropped, and it is not turned into a null
 * measurement that a median would quietly ignore.
 */
async function runScenario(scenario, { endpoint, model, settings }) {
  const coldStart = await unloadModel(endpoint, model, settings.timeoutMs);

  const cold = await captureRun(scenario, async () => streamChat({
    endpoint, model, messages: scenario.messages, settings,
  }));

  const warm = [];
  for (let index = 0; index < settings.runs; index += 1) {
    warm.push(await captureRun(scenario, async () => streamChat({
      endpoint, model, messages: scenario.messages, settings,
    })));
  }

  const successful = warm.filter((run) => run.ok);
  const passed = successful.filter((run) => run.quality.passed);
  const total = warm.length;

  return {
    id: scenario.id,
    label: scenario.label,
    heuristic: scenario.heuristic,
    coldStart: {
      status: coldStart.status,
      detail: coldStart.detail,
      // A warm model cannot produce a cold measurement, whatever the run is
      // called. The flag travels with the numbers.
      coldMeasurementValid: coldStart.status === 'confirmed-cold',
    },
    cold: cold.ok
      ? {
        ...measurementFields(cold),
        quality: cold.quality,
        countedAsCold: coldStart.status === 'confirmed-cold',
      }
      : { ok: false, error: cold.error },
    warm: warm.map((run) => (run.ok
      ? { ...measurementFields(run), quality: run.quality }
      : { ok: false, error: run.error })),
    statistics: {
      fullAnswerLatencyMs: describeMetric(successful.map((run) => run.latencyMs), 1),
      timeToFirstTokenMs: describeMetric(successful.map((run) => run.timeToFirstTokenMs), 1),
      tokensPerSecond: describeMetric(successful.map((run) => run.tokensPerSecond), 2),
      tokensPerSecondObserved: describeMetric(successful.map((run) => run.tokensPerSecondObserved), 2),
    },
    quality: {
      passedRuns: passed.length,
      failedRuns: total - passed.length,
      totalRuns: total,
      passRatio: total === 0 ? null : round(passed.length / total, 3),
      failures: warm
        .filter((run) => !run.ok)
        .map((run) => ({ reason: run.error.code, message: run.error.message }))
        .concat(warm
          .filter((run) => run.ok && !run.quality.passed)
          .map((run) => ({ reason: run.quality.reason, message: run.quality.heuristic }))),
    },
  };
}

function measurementFields(run) {
  return {
    ok: true,
    latencyMs: run.latencyMs,
    timeToFirstTokenMs: run.timeToFirstTokenMs,
    tokensPerSecond: run.tokensPerSecond,
    tokensPerSecondObserved: run.tokensPerSecondObserved,
    answerChars: run.text.length,
    metrics: run.metrics,
    chunks: run.chunks,
  };
}

async function captureRun(scenario, run) {
  try {
    const measurement = await run();
    return { ...measurement, quality: evaluateQuality(scenario, measurement) };
  } catch (error) {
    return { ok: false, error: formatFailure(error) };
  }
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

function summarizeScenarios(scenarios) {
  const passed = scenarios.reduce((sum, scenario) => sum + scenario.quality.passedRuns, 0);
  const failed = scenarios.reduce((sum, scenario) => sum + scenario.quality.failedRuns, 0);
  const total = scenarios.reduce((sum, scenario) => sum + scenario.quality.totalRuns, 0);
  const measured = scenarios.filter((scenario) => scenario.statistics.fullAnswerLatencyMs.count > 0).length;
  return {
    scenarios: scenarios.length,
    scenariosWithMeasurements: measured,
    passedRuns: passed,
    failedRuns: failed,
    totalRuns: total,
    passRatio: total === 0 ? null : round(passed / total, 3),
    coldStart: {
      confirmed: scenarios.filter((scenario) => scenario.coldStart.status === 'confirmed-cold').length,
      unverified: scenarios.filter((scenario) => scenario.coldStart.status === 'unverified-cold').length,
      failed: scenarios.filter((scenario) => scenario.coldStart.status === 'unload-failed').length,
    },
  };
}

function buildReport({ endpoint, model, settings, runtime, hardwareLabel, ps, scenarios }) {
  return {
    schemaVersion: SCHEMA_VERSION,
    synthetic: false,
    generatedAt: new Date().toISOString(),
    endpoint: endpoint.label,
    endpointKind: endpoint.loopback ? 'loopback' : 'remote',
    model,
    runtime,
    hardware: {
      label: hardwareLabel,
      note: 'Not measured by this script: record RAM peak and CPU load on the target machine.',
    },
    protocol: {
      temperature: TEMPERATURE,
      seed: settings.seed,
      keepAlive: settings.keepAlive,
      numCtx: settings.numCtx,
      numPredict: settings.numPredict,
      numThread: settings.numThread === 0 ? 'auto' : settings.numThread,
      timeoutMs: settings.timeoutMs,
      warmRunsPerScenario: settings.runs,
      streaming: 'application/x-ndjson',
    },
    ollamaPs: ps,
    scenarios,
    summary: summarizeScenarios(scenarios),
    limitations: [
      'Quality checks are heuristics about the answer text; they do not verify facts.',
      'RAM peak and CPU load are null by design; measure them outside Node.',
      'A cold measurement counts only when the unload was confirmed through /api/ps.',
    ],
  };
}

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function runBenchmark(config, { env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const endpoint = parseEndpoint(env.OLLAMA_URL || DEFAULT_URL, { allowRemote: config.allowRemote });
  const runtime = checkRuntime();
  if (runtime.supported === false) {
    stderr.write(`benchmark: warning: Node ${runtime.node} is outside the supported range ${runtime.required}\n`);
  }

  const settings = {
    numCtx: config.context,
    numPredict: config.predict,
    numThread: config.threads,
    seed: config.seed ?? DEFAULTS.seed,
    timeoutMs: config.timeout,
    runs: config.runs,
    keepAlive: KEEP_ALIVE,
  };

  const scenarios = [];
  for (const scenario of SCENARIOS) {
    stderr.write(`benchmark: ${scenario.id}\n`);
    scenarios.push(await runScenario(scenario, { endpoint, model: config.model, settings }));
  }

  let ps = null;
  try {
    ps = await psSnapshot(endpoint, Math.min(settings.timeoutMs, 3000));
  } catch {
    ps = null;
  }

  const report = buildReport({
    endpoint,
    model: config.model,
    settings,
    runtime,
    hardwareLabel: config.hardwareLabel ?? null,
    ps,
    scenarios,
  });
  stdout.write(`${JSON.stringify(report, null, 2)}\n`);

  const incomplete = scenarios.filter((scenario) => scenario.statistics.fullAnswerLatencyMs.count === 0);
  if (incomplete.length > 0) {
    stderr.write(`benchmark: no measurement for ${incomplete.map((scenario) => scenario.id).join(', ')}\n`);
    return 1;
  }
  return 0;
}

function printProtocol({ env = process.env, stdout = process.stdout, allowRemote = false } = {}) {
  const endpoint = parseEndpoint(env.OLLAMA_URL || DEFAULT_URL, { allowRemote });
  const runtime = checkRuntime();
  stdout.write(`${[
    'FemBot local benchmark protocol (no network calls performed)',
    `Endpoint: ${endpoint.label}${endpoint.loopback ? '' : ' (remote access explicitly allowed)'}`,
    `Node ${runtime.node}${runtime.required ? `, project supports ${runtime.required}` : ''}`,
    '',
    `Fixed settings: temperature=${TEMPERATURE}, seed=${DEFAULTS.seed} unless --seed is given, think=false, identical prompts for every model.`,
    'Wire format: application/x-ndjson, one JSON object per line, completion ends with done: true.',
    'Compare Q4_K_M first; use Q5_K_M only if at least 4 GB RAM stays free.',
    'Start with num_ctx 4096, then 8192. Do not benchmark 32K on 16 GB laptops.',
    'Warm-up: unload with keep_alive=0, confirm through /api/ps, then 1 cold and 2-3 warm runs.',
    'Record: cold start, warm start, TTFT, tokens/s, full answer time, RAM peak, CPU load.',
    'Quality: the script checks answer properties only, never factual truth.',
    '',
    'Run: node scripts/benchmark.js --run --model <id> --context 4096 --runs 3',
    'Options: node scripts/benchmark.js --help',
  ].join('\n')}\n`);
}

async function main(argv = process.argv.slice(2), io = {}) {
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const env = io.env ?? process.env;

  let parsed;
  try {
    parsed = parseArgs(argv, env);
    if (parsed.help) {
      stdout.write(USAGE);
      return 0;
    }
    if (!parsed.run) {
      printProtocol({ env, stdout, allowRemote: parsed.allowRemote });
      return 0;
    }
    // Build the endpoint before the first request so a bad URL fails here.
    parseEndpoint(env.OLLAMA_URL || DEFAULT_URL, { allowRemote: parsed.allowRemote });
  } catch (error) {
    stderr.write(`benchmark: ${error.code ?? 'error'}: ${error.message}\n`);
    return 2;
  }

  try {
    return await runBenchmark({ ...parsed.config, allowRemote: parsed.allowRemote }, { env, stdout, stderr });
  } catch (error) {
    const code = error instanceof BenchmarkError ? error.code : 'unexpected-error';
    stderr.write(`benchmark: ${code}: ${error.message}\n`);
    return 1;
  }
}

if (require.main === module) {
  main().then((code) => { process.exitCode = code; }).catch((error) => {
    process.stderr.write(`benchmark: unexpected-error: ${error?.message ?? error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  BenchmarkError,
  SCENARIOS,
  buildReport,
  checkRuntime,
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
};
