'use strict';

/**
 * Gemini Developer API client (cloud provider).
 *
 * The client speaks the documented `generateContent` contract directly over
 * HTTPS - `POST {base}/models/{model}:generateContent` - and turns the
 * `GenerateContentResponse` into the same string the local client returns.
 *
 * Why this file looks the way it does.
 *
 * 1. The previous version spoke an "Interactions" payload (`/interactions`,
 *    `steps`, `generation_config`) and read the answer back from `steps`. A
 *    live deployment answered with HTTP 200 in under a second and produced
 *    `GEMINI_INVALID_RESPONSE`, because the response was a normal
 *    `GenerateContentResponse` with `candidates[].content.parts[]` and nothing
 *    read it. The parser now understands the documented shape first, and keeps
 *    the older one only as a transport fallback for API versions that do not
 *    expose `:generateContent`.
 *
 * 2. Diagnostics name the actual reason instead of one generic code: no
 *    candidates, empty parts, thoughts without visible text, a safety block, a
 *    max-token stop or a schema the client does not recognise are different
 *    failures with different owners. The old single `GEMINI_INVALID_RESPONSE`
 *    hid the difference and cost a debugging session.
 *
 * 3. Nothing here decides what may be asked or answered. The client validates
 *    its own transport (size, status, timeout, schema) and nothing else: AEGIS
 *    judges the request before generation and the answer after it, exactly as
 *    it does for the local model. A cloud answer gets no privilege.
 *
 * 4. The API key never enters a URL, a log line, an error message or a thrown
 *    object's message: it travels in one header.
 *
 * 5. The provider's own words never leave this module. A response body can quote
 *    the request it rejected, so no message, no diagnostics record and no thrown
 *    error carries provider text: every diagnostics object is rebuilt from the
 *    allowlist in `./diagnostics`, and every user-facing sentence about a failure
 *    comes from `STATIC_ERROR_TEXT`. Redaction by pattern is not the guarantee
 *    here - `redact()` still runs where a value happens to be an enum, but the
 *    structure is what makes the boundary, because the text that leaks cannot be
 *    predicted by a finite pattern list.
 */

const { sanitizeProviderDiagnostics, staticErrorText } = require('./diagnostics');

const DEFAULT_MODEL = 'gemini-3.8-flash';
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_INPUT_CHARS = 24_000;
const DEFAULT_MAX_OUTPUT_TOKENS = 900;
// Bounded retry policy. A transient 5xx (503 ServiceUnavailable is the common
// one) is worth another attempt; a stream of them is not. The attempt count,
// the total wait and the per-call budget all have a ceiling, so a provider
// outage cannot hold a reply open indefinitely.
const MAX_HTTP_ATTEMPTS = 4;
const RETRYABLE_CATEGORIES = new Set(['RATE_LIMITED', 'HTTP_ERROR', 'CONNECTION']);
const RETRYABLE_STATUS = new Set([429, 500, 502, 503, 504]);
// An unusable key is not retried on every message: after this window the client
// asks the API again, so fixing the key needs no restart.
const AUTH_COOLDOWN_MS = 10 * 60 * 1000;
const RATE_LIMIT_COOLDOWN_MS = 30 * 1000;
// Exponential backoff with jitter: 500 ms, 1 s, 2 s, each with up to a quarter
// of its value added or removed at random.
const RETRY_BASE_DELAY_MS = 500;
const RETRY_FACTOR = 2;
const RETRY_JITTER = 0.25;
const MAX_RETRY_DELAY_MS = 8_000;
const MAX_TOTAL_RETRY_WAIT_MS = 15_000;
// A retry is only worth making when enough of the call budget is left for it to
// be a real attempt rather than an immediate second timeout.
const MIN_ATTEMPT_BUDGET_MS = 2_000;
// Two requests in flight is enough for a personal deployment, and the pause
// between starts keeps our own traffic from arriving as a burst.
const DEFAULT_MAX_CONCURRENT = 2;
const DEFAULT_MIN_INTERVAL_MS = 250;
const DEFAULT_QUEUE_TIMEOUT_MS = 10_000;
const DEFAULT_RETRY_BUDGET_MS = MAX_TOTAL_RETRY_WAIT_MS;
// The API echoes request field values in some error messages; only the shape of
// the failure is useful, never the content.
const MAX_ERROR_DETAIL = 200;

/**
 * Failure categories. The first twelve are the ones the owner asked to see
 * separately; the last six describe the transport itself and are not API
 * answers, so they keep their own names.
 */
const ERROR_CATEGORIES = Object.freeze({
  HTTP_ERROR: 'HTTP_ERROR',
  AUTHENTICATION_ERROR: 'AUTHENTICATION_ERROR',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  RATE_LIMITED: 'RATE_LIMITED',
  PROMPT_BLOCKED: 'PROMPT_BLOCKED',
  RESPONSE_BLOCKED: 'RESPONSE_BLOCKED',
  NO_CANDIDATES: 'NO_CANDIDATES',
  EMPTY_CONTENT: 'EMPTY_CONTENT',
  THOUGHTS_WITHOUT_TEXT: 'THOUGHTS_WITHOUT_TEXT',
  MAX_TOKENS: 'MAX_TOKENS',
  INVALID_RESPONSE_SCHEMA: 'INVALID_RESPONSE_SCHEMA',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  COOLDOWN: 'COOLDOWN',
  TIMEOUT: 'TIMEOUT',
  CANCELLED: 'CANCELLED',
  CONNECTION: 'CONNECTION',
  CONTEXT_TOO_LARGE: 'CONTEXT_TOO_LARGE',
  // HTTP 499 is the provider saying the client closed the connection: it is the
  // echo of our own abort, not a provider failure, and it must not be described
  // as an outage or retried.
  CLIENT_CLOSED: 'CLIENT_CLOSED',
  // The local concurrency ceiling was reached and the queue wait expired. This
  // is our own back-pressure, not an API answer.
  CONCURRENCY_LIMIT: 'CONCURRENCY_LIMIT',
});

// `finishReason` values that mean the provider refused the answer rather than
// ran out of room. Anything else is a normal stop and must not be described as
// a safety block.
const BLOCKING_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'BLOCKLIST',
  'PROHIBITED_CONTENT',
  'SPII',
  'IMAGE_SAFETY',
]);

function categoryOf(code) {
  return String(code ?? '').replace(/^GEMINI_/, '');
}

function errorWith(category, message, extra = {}) {
  const name = ERROR_CATEGORIES[category] ? category : 'HTTP_ERROR';
  const error = new Error(message);
  error.code = `GEMINI_${name}`;
  error.category = name;
  Object.assign(error, extra);
  return error;
}

/** Rewrites an existing error into one of the named categories. */
function recategorise(error, category, message, extra = {}) {
  const next = errorWith(category, message, { ...(error?.diagnostics ? { diagnostics: error.diagnostics } : {}), ...extra });
  if (error?.status && !next.status) next.status = error.status;
  if (error?.retryAfterMs) next.retryAfterMs = error.retryAfterMs;
  return next;
}

/** Removes the key and anything key-shaped from a message that may be logged. */
function redact(value, apiKey = '') {
  let text = String(value ?? '').replace(/\s+/g, ' ').trim();
  const key = String(apiKey ?? '').trim();
  if (key) {
    text = text.split(key).join('[redacted]');
    // A key can also appear partially quoted or from a different source.
    text = text.replace(/[A-Za-z0-9_-]{4}['"]?\s*\+\s*['"][A-Za-z0-9_-]{4}/g, '[redacted]');
  }
  text = text.replace(/AIza[0-9A-Za-z_-]{10,}/g, '[redacted]');
  text = text.replace(/(key=)[^&\s]+/gi, '$1[redacted]');
  text = text.replace(/\bBearer\s+[^\s]+/gi, 'Bearer [redacted]');
  return text.length > MAX_ERROR_DETAIL ? `${text.slice(0, MAX_ERROR_DETAIL - 1)}…` : text;
}

/**
 * HTTP status -> failure category. The provider's own error body decides
 * between "out of quota" and "too many requests per minute": a 429 that says
 * `RESOURCE_EXHAUSTED`/`quota` is a budget wall, a plain 429 is a rate limit.
 */
function classifyStatus(status, provider = null) {
  // 499 is not a provider verdict: nginx-style reverse proxies and the AI Studio
  // edge log it when the client closed the socket before the answer existed.
  if (status === 499) return 'CLIENT_CLOSED';
  if (status === 401 || status === 403) return 'AUTHENTICATION_ERROR';
  if (status === 404) return 'MODEL_NOT_FOUND';
  if (status === 413) return 'CONTEXT_TOO_LARGE';
  if (status === 429) {
    // `RESOURCE_EXHAUSTED` is the status for both a spent budget and a short
    // rate window, so it cannot decide on its own. Only a quota-shaped reason
    // or message is a budget wall; everything else is a rate limit.
    const reason = String(provider?.reason ?? '').toUpperCase();
    const message = String(provider?.message ?? '').toLowerCase();
    if (/QUOTA|DAILY_LIMIT/.test(reason) || /quota|billing|daily limit|exceeded your current quota/.test(message)) {
      return 'QUOTA_EXCEEDED';
    }
    return 'RATE_LIMITED';
  }
  if (status >= 500) return 'HTTP_ERROR';
  return 'HTTP_ERROR';
}

/** Reads `error.status` / `error.details[].reason` out of a provider body. */
function providerErrorInfo(body) {
  const error = body?.error;
  if (!error || typeof error !== 'object') return null;
  const detail = Array.isArray(error.details)
    ? error.details.find((entry) => entry && (entry.reason || entry['@type'])) ?? null
    : null;
  return {
    status: String(error.status ?? ''),
    reason: String(detail?.reason ?? ''),
    message: String(error.message ?? ''),
  };
}

/**
 * Builds the `contents` array of a generateContent request.
 *
 * The first system message becomes `systemInstruction`; every other turn
 * becomes a user or model entry. Consecutive turns of the same role are merged
 * because the API expects alternating speakers, a leading model turn is
 * dropped (it is history without a question) and an empty request is refused
 * rather than sent.
 *
 * `temperature`, `topP`, `topK`, `frequencyPenalty` and `presencePenalty` are
 * never sent: the 3.x flash models ignore or reject them, and forwarding the
 * local model's sampling settings would only look like control. Only the two
 * parameters the API documents for this family travel: `maxOutputTokens` and
 * `thinkingConfig`.
 */
function buildContents(messages) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((message) => message && typeof message.content === 'string' && message.content.trim());

  const systemParts = [];
  const contents = [];
  for (const message of list) {
    const role = String(message.role ?? '').toLowerCase();
    const text = String(message.content);
    if (role === 'system') {
      systemParts.push(text);
      continue;
    }
    const mapped = role === 'assistant' || role === 'model' ? 'model' : 'user';
    const last = contents.at(-1);
    if (last && last.role === mapped) last.parts[0].text += `\n${text}`;
    else contents.push({ role: mapped, parts: [{ text }] });
  }

  while (contents.length > 0 && contents[0].role !== 'user') contents.shift();
  // A trailing model turn is history, not a question: sending it as the last
  // content makes the API answer its own message.
  while (contents.length > 0 && contents.at(-1).role !== 'user') contents.pop();

  return { instruction: systemParts.join('\n\n').trim(), contents };
}

function buildGenerateContentBody({ instruction, contents }, { maxOutputTokens, thinkingLevel }) {
  const generationConfig = { maxOutputTokens: Math.max(16, Number(maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS) };
  if (thinkingLevel) generationConfig.thinkingConfig = { thinkingLevel };
  const body = { contents, generationConfig };
  if (instruction) body.systemInstruction = { parts: [{ text: instruction }] };
  return body;
}

/**
 * Trims history when the payload is too large. The oldest entries go first: the
 * last user turn is what the answer must address, so it is never the thing that
 * gets cut. If the instruction and the final turn are already over the budget,
 * the request is refused instead of being truncated into a question the user
 * did not ask.
 */
function limitContents({ instruction, contents }, maxInputChars) {
  const budget = Number(maxInputChars) || DEFAULT_MAX_INPUT_CHARS;
  const sizeOf = (entries) => (instruction?.length ?? 0) + entries.reduce(
    (sum, entry) => sum + entry.parts.reduce((inner, part) => inner + part.text.length, 0),
    0,
  );
  const kept = [...contents];
  let chars = sizeOf(kept);
  // Drop the oldest turns first: the final user turn is the question the answer
  // must address, so it is the one thing that never gets cut.
  while (chars > budget && kept.length > 1) {
    kept.shift();
    chars = sizeOf(kept);
  }
  // Trimming history can expose a model turn at the front, which the API does
  // not accept as the opening content.
  while (kept.length > 0 && kept[0].role !== 'user') {
    kept.shift();
    chars = sizeOf(kept);
  }
  if (chars > budget) {
    throw errorWith(
      'CONTEXT_TOO_LARGE',
      `Gemini input is ${chars} characters, over the ${budget} character limit`,
      { chars, maxInputChars: budget },
    );
  }
  return { instruction, contents: kept, chars };
}

/** Safe, key-free diagnostics for a response that produced no answer. */
function describeResponse(data, { model = null, httpStatus = 200, startedAt = null, transport = 'generateContent' } = {}) {
  const candidates = Array.isArray(data?.candidates) ? data.candidates : null;
  const first = candidates?.[0] ?? null;
  const parts = Array.isArray(first?.content?.parts) ? first.content.parts : null;
  const visibleText = parts
    ? parts.filter((part) => part && typeof part.text === 'string' && part.thought !== true).map((part) => part.text).join('')
    : '';
  const usage = data?.usageMetadata ?? null;
  // `promptFeedback.blockReasonMessage` is deliberately absent: it is the
  // provider's own sentence, and a test proves it cannot come back through the
  // allowlist in ./diagnostics.
  return sanitizeProviderDiagnostics({
    provider: 'gemini',
    transport,
    httpStatus: httpStatus,
    providerCode: providerErrorInfo(data)?.status ?? null,
    model: model ?? null,
    finishReason: first?.finishReason ?? null,
    blockReason: data?.promptFeedback?.blockReason ?? null,
    candidates: candidates ? candidates.length : null,
    parts: parts ? parts.length : null,
    thoughtParts: parts ? parts.filter((part) => part?.thought === true).length : null,
    textLength: visibleText.length,
    usage: usage
      ? {
        promptTokens: usage.promptTokenCount ?? null,
        outputTokens: usage.candidatesTokenCount ?? null,
        thoughtTokens: usage.thoughtsTokenCount ?? null,
        totalTokens: usage.totalTokenCount ?? null,
      }
      : null,
    elapsedMs: Number.isFinite(startedAt) ? Math.round(performance.now() - startedAt) : null,
  }, { provider: 'gemini' }) ?? { provider: 'gemini', httpStatus: null, model: null };
}

/**
 * Turns a `GenerateContentResponse` into `{text, doneReason, metrics}`, or
 * throws the category that explains why there is no text.
 */
function readGenerateContent(data, context = {}) {
  const diagnostics = describeResponse(data, context);
  const fail = (category, message, extra = {}) => {
    const error = errorWith(category, message, { diagnostics, ...extra });
    error.diagnostics = { ...diagnostics, ...extra };
    return error;
  };

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw fail('INVALID_RESPONSE_SCHEMA', 'Gemini returned a body that is not a response object');
  }
  // The older transport answers with `steps`; a body shaped like that is not a
  // schema error, it is a different API.
  if (Array.isArray(data.steps) && !Array.isArray(data.candidates)) {
    throw fail('INVALID_RESPONSE_SCHEMA', 'Gemini answered with a steps payload, not a GenerateContentResponse');
  }
  if (!Array.isArray(data.candidates)) {
    if (data.promptFeedback?.blockReason) {
      throw fail('PROMPT_BLOCKED', `Gemini blocked the request (${redact(diagnostics.blockReason)})`);
    }
    throw fail('INVALID_RESPONSE_SCHEMA', 'Gemini response has no candidates array');
  }
  if (data.candidates.length === 0) {
    if (data.promptFeedback?.blockReason) {
      throw fail('PROMPT_BLOCKED', `Gemini blocked the request (${redact(diagnostics.blockReason)})`);
    }
    throw fail('NO_CANDIDATES', 'Gemini returned no candidates');
  }

  const candidate = data.candidates[0] ?? {};
  const parts = Array.isArray(candidate.content?.parts) ? candidate.content.parts : [];
  const text = parts
    .filter((part) => part && typeof part.text === 'string' && part.thought !== true)
    .map((part) => part.text)
    .join('')
    .trim();
  const finishReason = String(candidate.finishReason ?? '').toUpperCase();

  if (!text) {
    if (BLOCKING_FINISH_REASONS.has(finishReason)) {
      throw fail('RESPONSE_BLOCKED', `Gemini refused the answer (${finishReason})`, { finishReason });
    }
    if (finishReason === 'MAX_TOKENS') {
      throw fail('MAX_TOKENS', 'Gemini stopped at the output token limit before any visible text', { finishReason });
    }
    if (parts.some((part) => part?.thought === true)) {
      throw fail('THOUGHTS_WITHOUT_TEXT', 'Gemini returned reasoning parts but no visible text', { finishReason });
    }
    if (parts.length === 0) {
      throw fail('EMPTY_CONTENT', 'Gemini returned a candidate with no content parts', { finishReason });
    }
    throw fail('EMPTY_CONTENT', 'Gemini returned parts without visible text', { finishReason });
  }

  const usage = data.usageMetadata ?? {};
  const metrics = {};
  if (Number.isFinite(usage.promptTokenCount)) metrics.prompt_eval_count = usage.promptTokenCount;
  if (Number.isFinite(usage.candidatesTokenCount)) metrics.eval_count = usage.candidatesTokenCount;
  if (Number.isFinite(usage.thoughtsTokenCount)) metrics.thought_count = usage.thoughtsTokenCount;

  return {
    text,
    // MAX_TOKENS with text means the answer was cut: the reply engine already
    // knows how to treat a length-stopped answer.
    doneReason: finishReason === 'MAX_TOKENS' ? 'length' : 'stop',
    metrics,
    finishReason: finishReason || null,
    candidates: data.candidates.length,
    parts: parts.length,
    status: finishReason || 'completed',
    diagnostics: { ...diagnostics, textLength: text.length },
  };
}

/**
 * Legacy transport: an older API version that answers with `steps`. Kept so a
 * deployment whose endpoint has not moved to `:generateContent` still works;
 * it is attempted only after the documented endpoint answers 404.
 */
function toInteractionInput(messages, { maxInputChars = DEFAULT_MAX_INPUT_CHARS } = {}) {
  const list = (Array.isArray(messages) ? messages : [])
    .filter((message) => message && typeof message.content === 'string' && message.content.trim());
  const systemParts = [];
  const steps = [];
  for (const message of list) {
    const role = String(message.role ?? '').toLowerCase();
    const content = String(message.content);
    if (role === 'system') {
      systemParts.push(content);
      continue;
    }
    const type = role === 'assistant' || role === 'model' ? 'model_output' : 'user_input';
    const last = steps.at(-1);
    if (last && last.type === type) last.content[0].text += `\n${content}`;
    else steps.push({ type, content: [{ type: 'text', text: content }] });
  }
  const instruction = systemParts.join('\n\n').trim();
  if (steps.length === 0) throw errorWith('HTTP_ERROR', 'No user turn to send');
  const size = () => instruction.length + steps.reduce((sum, step) => sum + step.content[0].text.length, 0);
  let chars = size();
  while (chars > maxInputChars && steps.length > 1) {
    steps.shift();
    chars = size();
  }
  if (chars > maxInputChars) {
    throw errorWith('CONTEXT_TOO_LARGE', `Gemini input is ${chars} characters, over the ${maxInputChars} character limit`, { chars, maxInputChars });
  }
  return { instruction, steps, chars };
}

function readInteraction(data, context = {}) {
  const status = String(data?.status ?? '').toLowerCase();
  const steps = Array.isArray(data?.steps) ? data.steps : [];
  let text = '';
  for (let index = steps.length - 1; index >= 0; index -= 1) {
    const step = steps[index];
    if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
    const parts = step.content
      .filter((part) => part?.type === 'text' && typeof part.text === 'string' && part.thought !== true)
      .map((part) => part.text);
    if (parts.length > 0) {
      text = parts.join('').trim();
      break;
    }
  }
  const diagnostics = {
    provider: 'gemini',
    transport: 'interactions',
    httpStatus: context.httpStatus ?? 200,
    providerCode: providerErrorInfo(data)?.status ?? null,
    model: context.model ?? null,
    finishReason: null,
    blockReason: data?.prompt_feedback?.block_reason ?? null,
    candidates: null,
    parts: steps.reduce((sum, step) => sum + (Array.isArray(step?.content) ? step.content.length : 0), 0),
    textLength: text.length,
    usage: null,
    elapsedMs: Number.isFinite(context.startedAt) ? Math.round(performance.now() - context.startedAt) : null,
  };

  if (status === 'failed' || status === 'cancelled') {
    // `data.errors[0].message` is the provider's sentence and can quote the
    // request. The stable code and the interaction status are what survives.
    const code = sanitizeProviderDiagnostics(diagnostics, { provider: 'gemini' })?.providerCode ?? null;
    throw errorWith('HTTP_ERROR', `Gemini interaction ${status}${code ? ` (${code})` : ''}: provider message redacted`, {
      status,
      providerCode: code,
      diagnostics: sanitizeProviderDiagnostics(diagnostics, { provider: 'gemini' }),
    });
  }
  if (!text) {
    if (data?.prompt_feedback?.block_reason) {
      throw errorWith('PROMPT_BLOCKED', `Gemini blocked the request (${redact(data.prompt_feedback.block_reason)})`, { diagnostics });
    }
    throw errorWith('EMPTY_CONTENT', 'Gemini returned no text in the legacy steps payload', { diagnostics });
  }

  const usage = data?.usage ?? {};
  const metrics = {};
  if (Number.isFinite(usage.total_input_tokens)) metrics.prompt_eval_count = usage.total_input_tokens;
  if (Number.isFinite(usage.total_output_tokens)) metrics.eval_count = usage.total_output_tokens;
  if (Number.isFinite(usage.total_thought_tokens)) metrics.thought_count = usage.total_thought_tokens;

  return {
    text,
    doneReason: status === 'incomplete' || status === 'requires_continuation' ? 'length' : 'stop',
    metrics,
    finishReason: null,
    candidates: null,
    parts: diagnostics.parts,
    status: status || 'completed',
    diagnostics,
  };
}

class GeminiClient {
  constructor({
    apiKey = '',
    model = DEFAULT_MODEL,
    baseUrl = DEFAULT_BASE_URL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxInputChars = DEFAULT_MAX_INPUT_CHARS,
    maxOutputTokens = DEFAULT_MAX_OUTPUT_TOKENS,
    thinkingLevel = 'low',
    transport = 'generateContent',
    fetchImpl = globalThis.fetch,
    logger = null,
    // Reliability knobs, all bounded and all injectable so the tests can drive
    // them without waiting on real timers or real randomness.
    maxAttempts = MAX_HTTP_ATTEMPTS,
    maxConcurrent = DEFAULT_MAX_CONCURRENT,
    minIntervalMs = DEFAULT_MIN_INTERVAL_MS,
    queueTimeoutMs = DEFAULT_QUEUE_TIMEOUT_MS,
    retryBudgetMs = DEFAULT_RETRY_BUDGET_MS,
    random = Math.random,
    waitImpl = null,
    now = Date.now,
  } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('The Fetch API is not available. Use Node.js 18.17 or newer.');
    }
    this.apiKey = String(apiKey ?? '').trim();
    this.model = String(model || DEFAULT_MODEL).trim();
    this.baseUrl = String(baseUrl || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
    this.timeoutMs = Math.max(2_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.maxInputChars = Math.max(1_000, Number(maxInputChars) || DEFAULT_MAX_INPUT_CHARS);
    this.maxOutputTokens = Math.max(16, Number(maxOutputTokens) || DEFAULT_MAX_OUTPUT_TOKENS);
    this.thinkingLevel = ['minimal', 'low', 'medium', 'high'].includes(String(thinkingLevel))
      ? String(thinkingLevel)
      : 'low';
    // 'generateContent' (documented), 'interactions' (legacy) or 'auto': try the
    // documented endpoint and fall back to the legacy one only on a 404.
    this.transport = ['generateContent', 'interactions', 'auto'].includes(String(transport))
      ? String(transport)
      : 'generateContent';
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    // One attempt is a request; the rest are retries. The ceiling is the point:
    // a provider that answers 503 forever must not keep a reply waiting.
    this.maxAttempts = Math.max(1, Math.min(MAX_HTTP_ATTEMPTS, Number(maxAttempts) || MAX_HTTP_ATTEMPTS));
    this.maxConcurrent = Math.max(1, Math.min(4, Number(maxConcurrent) || DEFAULT_MAX_CONCURRENT));
    this.minIntervalMs = Math.max(0, Math.min(5_000, Number(minIntervalMs) || 0));
    this.queueTimeoutMs = Math.max(500, Math.min(60_000, Number(queueTimeoutMs) || DEFAULT_QUEUE_TIMEOUT_MS));
    this.retryBudgetMs = Math.max(0, Math.min(60_000, Number(retryBudgetMs) || 0));
    this.retryDelayCapMs = MAX_RETRY_DELAY_MS;
    this.random = typeof random === 'function' ? random : Math.random;
    this.waitImpl = typeof waitImpl === 'function' ? waitImpl : null;
    this.now = typeof now === 'function' ? now : Date.now;

    // In-flight accounting for the concurrency ceiling and the pacing pause.
    this.inFlight = 0;
    this.waiters = [];
    this.lastStartAt = null; // no pacing before the first request
    // Aggregate counters only: counts and durations, never a prompt or an answer.
    this.stats = {
      requests: 0,
      attempts: 0,
      retries: 0,
      failures: 0,
      aborted: 0,
      timeouts: 0,
      throttled: 0,
      retryWaitMs: 0,
      pacedMs: 0,
      lastDurationMs: null,
      lastAttempts: null,
      lastRetryWaitMs: null,
    };
    this.lastAbort = null;

    this.disabledUntil = 0;
    this.disabledReason = null;
    this.lastError = null;
    this.lastErrorDiagnostics = null;
    this.lastOkAt = null;
    this.lastStatus = null;
    this.lastTransport = this.transport;
  }

  get configured() {
    return this.apiKey.length > 0;
  }

  /** Never includes the key, the build date or an SDK version. Safe to log. */
  describe() {
    return {
      configured: this.configured,
      model: this.model,
      host: (() => {
        try { return new URL(this.baseUrl).host; } catch { return 'invalid-url'; }
      })(),
      transport: this.lastTransport,
      available: this.configured && Date.now() >= this.disabledUntil,
      disabledReason: this.disabledReason,
      lastError: this.lastError,
      // Reliability state, all of it counts and durations. Nothing here can
      // carry a prompt, an answer or the key: /model and /cloudtest print it.
      maxAttempts: this.maxAttempts,
      maxConcurrent: this.maxConcurrent,
      minIntervalMs: this.minIntervalMs,
      retryBudgetMs: this.retryBudgetMs,
      inFlight: this.inFlight,
      stats: { ...this.stats },
      lastAbort: this.lastAbort ? { ...this.lastAbort } : null,
    };
  }

  /** True when a request may be attempted right now. */
  available(now = Date.now()) {
    return this.configured && now >= this.disabledUntil;
  }

  cooldown(reason, ms) {
    this.disabledReason = reason;
    this.disabledUntil = Date.now() + ms;
  }

  noteSuccess() {
    this.lastOkAt = Date.now();
    this.lastError = null;
    this.lastErrorDiagnostics = null;
    this.disabledReason = null;
    this.disabledUntil = 0;
  }

  noteFailure(error) {
    this.lastError = error?.code ?? 'GEMINI_HTTP_ERROR';
    // Rebuilt through the allowlist again, so an error that arrived from a
    // caller-built object cannot smuggle a provider sentence into client state.
    this.lastErrorDiagnostics = sanitizeProviderDiagnostics(error?.diagnostics, { provider: 'gemini' });
    const category = categoryOf(this.lastError);
    if (category === 'AUTHENTICATION_ERROR') this.cooldown('auth', AUTH_COOLDOWN_MS);
    else if (category === 'RATE_LIMITED' || category === 'QUOTA_EXCEEDED') this.cooldown('rate-limit', RATE_LIMIT_COOLDOWN_MS);
    else if (category === 'MODEL_NOT_FOUND') this.cooldown('model-unavailable', AUTH_COOLDOWN_MS);
    // A 499 is the provider echoing our own abort, and a queue limit is our own
    // back-pressure: neither says anything about the provider's health, so
    // neither pauses it.
  }

  /**
   * Readiness without spending a generation: `GET /models/{model}` costs no
   * tokens and answers the two questions the router asks - is the key accepted,
   * and does this model id exist for this key.
   */
  async check({ signal = null, timeoutMs = Math.min(this.timeoutMs, 10_000) } = {}) {
    if (!this.configured) {
      const error = errorWith('NOT_CONFIGURED', 'GEMINI_API_KEY is not set');
      this.lastError = error.code;
      return { ok: false, error: error.message, code: error.code, model: this.model };
    }
    try {
      const data = await this.request({
        path: `/models/${encodeURIComponent(this.model)}`,
        method: 'GET',
        timeoutMs,
        signal,
        retry: false,
      });
      const id = String(data?.name ?? '').split('/').pop();
      this.lastStatus = 200;
      return { ok: true, model: id || this.model, code: null };
    } catch (error) {
      this.noteFailure(error);
      const code = error?.code ?? 'GEMINI_HTTP_ERROR';
      return {
        ok: false,
        // A fixed sentence for the category. The provider's own message is not
        // a fallback: it is the one field that can carry request content.
        error: staticErrorText(code),
        code,
        details: sanitizeProviderDiagnostics(error?.diagnostics, { provider: 'gemini' }),
        model: this.model,
      };
    }
  }

  /** The one method the reply engine calls; signature matches OllamaClient.chat. */
  async chat(messages, {
    model = this.model,
    timeoutMs = this.timeoutMs,
    options = {},
    signal = null,
    returnDetails = false,
  } = {}) {
    if (!this.configured) throw errorWith('NOT_CONFIGURED', 'GEMINI_API_KEY is not set');
    if (!this.available()) {
      throw errorWith('COOLDOWN', `Gemini is paused after ${this.disabledReason ?? 'a failure'}`);
    }

    const startedAt = performance.now();
    const maxOutputTokens = Math.max(16, Number(options.num_predict) || this.maxOutputTokens);
    const targetModel = String(model || this.model);

    let result;
    const requested = this.transport === 'interactions' ? 'interactions' : 'generateContent';
    try {
      result = await this.generateContent(messages, {
        model: targetModel, maxOutputTokens, timeoutMs, signal, startedAt,
      });
    } catch (error) {
      // Only the 'auto' transport may fall back: an explicit 'generateContent'
      // deployment that answers 404 is telling us the model or method is wrong,
      // and silently posting to another endpoint would hide that.
      const fallbackAllowed = requested === 'generateContent'
        && this.transport === 'auto'
        && categoryOf(error?.code) === 'MODEL_NOT_FOUND';
      if (!fallbackAllowed) throw error;
      // The endpoint itself is missing in this API version: keep the older
      // transport working instead of failing a configured provider.
      result = await this.interactions(messages, { model: targetModel, maxOutputTokens, timeoutMs, signal, startedAt });
    }

    this.noteSuccess();
    this.lastStatus = 200;
    this.lastTransport = result.diagnostics?.transport ?? requested;
    if (this.logger) {
      // Size and timing only: never the question, the answer or the key.
      this.logger.debug?.(`Gemini ${JSON.stringify({
        transport: this.lastTransport,
        inTokens: result.metrics.prompt_eval_count ?? null,
        outTokens: result.metrics.eval_count ?? null,
        finishReason: result.finishReason ?? null,
        chars: result.text.length,
      })}`);
    }
    if (!returnDetails) return result.text;
    return result;
  }

  async generateContent(messages, { model, maxOutputTokens, timeoutMs, signal, startedAt }) {
    const base = buildContents(messages);
    const { instruction, contents, chars } = limitContents(base, this.maxInputChars);
    const body = buildGenerateContentBody({ instruction, contents }, {
      maxOutputTokens,
      thinkingLevel: this.thinkingLevel,
    });
    const path = `/models/${encodeURIComponent(model)}:generateContent`;

    let data;
    try {
      data = await this.request({ path, method: 'POST', body, timeoutMs, signal });
    } catch (error) {
      // A flash model that does not accept `thinkingConfig` answers 400
      // INVALID_ARGUMENT. One retry without the optional parameter is better
      // than telling the user the provider refused the whole request.
      const message = String(error?.message ?? '').toLowerCase();
      const status = Number(error?.status);
      // Only a complaint that actually names the thinking parameter earns the
      // retry; a generic 400 is a real problem with the request. The decision
      // reads the stable hint the client derived from the body, not the body.
      const thinkingRejected = (status === 400 || status === 422)
        && (error?.providerHint === 'unsupported-field:thinking' || /thinking|thought/.test(message));
      if (!thinkingRejected) throw error;
      const minimal = buildGenerateContentBody({ instruction, contents }, { maxOutputTokens, thinkingLevel: null });
      this.logger?.warn?.('Gemini rejected thinkingConfig; retrying once without it.');
      data = await this.request({ path, method: 'POST', body: minimal, timeoutMs, signal, retry: false });
    }

    const result = readGenerateContent(data, { model, httpStatus: 200, startedAt, transport: 'generateContent' });
    if (this.logger) this.logger.debug?.(`Gemini request ${JSON.stringify({ chars, contents: contents.length })}`);
    return result;
  }

  /** Legacy path: one POST, `steps` in, `steps` out. Used only after a 404. */
  async interactions(messages, { model, maxOutputTokens, timeoutMs, signal, startedAt }) {
    const { instruction, steps, chars } = toInteractionInput(messages, { maxInputChars: this.maxInputChars });
    const body = {
      model,
      input: steps,
      generation_config: { max_output_tokens: maxOutputTokens, thinking_level: this.thinkingLevel },
      store: false,
    };
    if (instruction) body.system_instruction = instruction;
    this.logger?.warn?.('Gemini :generateContent is unavailable; using the legacy interactions endpoint.');
    const data = await this.request({ path: '/interactions', method: 'POST', body, timeoutMs, signal });
    const result = readInteraction(data, { model, httpStatus: 200, startedAt });
    if (this.logger) this.logger.debug?.(`Gemini legacy request ${JSON.stringify({ chars, steps: steps.length })}`);
    return result;
  }

  /**
   * One request with at most one retry. The retry covers the failures that are
   * transient by nature (429, 5xx, a dropped connection); a bad key, a wrong
   * model id or an oversized prompt fails at once, because repeating them would
   * only spend the user's time and quota.
   */
  /**
   * One logical request, with bounded retries.
   *
   * `timeoutMs` is the budget for the whole call, not for one attempt. The first
   * attempt may use all of it; a retry has to fit inside what is left. That is
   * what makes the two failure shapes behave honestly:
   *
   *   - a 503 that answers in 200 ms leaves almost the whole budget, so three
   *     more attempts are possible;
   *   - an attempt that spends the whole budget on a timeout leaves nothing, so
   *     it is not retried - repeating it would only extend the wait for an
   *     answer that is not coming.
   *
   * Waits use exponential backoff with jitter and honour `Retry-After` when the
   * provider sends one. The total wait has its own ceiling, so a provider that
   * keeps saying "come back later" cannot pin a reply indefinitely. A caller's
   * abort is never retried: it was a decision, not an accident.
   */
  async request({
    path,
    method = 'POST',
    body = null,
    timeoutMs = this.timeoutMs,
    signal = null,
    retry = true,
  } = {}) {
    const budget = Math.max(MIN_ATTEMPT_BUDGET_MS, Number(timeoutMs) || this.timeoutMs);
    const deadline = this.now() + budget;
    const maxAttempts = retry ? this.maxAttempts : 1;
    const startedAt = this.now();
    let attempt = 0;
    let waitedMs = 0;
    let lastError = null;

    while (attempt < maxAttempts) {
      if (signal?.aborted) {
        // Cancelled before the attempt existed: no request, no retry, no wait.
        const aborted = errorWith('CANCELLED', 'Gemini request cancelled before it was sent', {
          abortReason: 'caller',
          attempts: attempt,
        });
        this.stats.aborted += 1;
        this.lastAbort = { reason: 'caller', elapsedMs: this.now() - startedAt, attempt, path };
        throw aborted;
      }

      const remaining = deadline - this.now();
      if (remaining < MIN_ATTEMPT_BUDGET_MS) break;

      attempt += 1;
      this.stats.attempts += 1;
      try {
        const data = await this.requestOnce({
          path, method, body, timeoutMs: remaining, signal, attempt,
        });
        this.stats.requests += 1;
        this.stats.lastDurationMs = this.now() - startedAt;
        this.stats.lastAttempts = attempt;
        this.stats.lastRetryWaitMs = waitedMs;
        return data;
      } catch (error) {
        lastError = error;
        const category = categoryOf(error?.code);
        // One counter for each outcome, updated here because every failure of an
        // attempt passes through this line exactly once.
        if (category === 'CANCELLED') this.stats.aborted += 1;
        if (category === 'TIMEOUT') this.stats.timeouts += 1;
        const retryable = retry
          && attempt < maxAttempts
          && category !== 'CANCELLED'
          && RETRYABLE_CATEGORIES.has(category)
          && (RETRYABLE_STATUS.has(error?.status) || category === 'CONNECTION');
        if (!retryable) break;

        const delay = this.backoffDelay({ attempt, retryAfterMs: error?.retryAfterMs });
        const remainingAfterWait = deadline - this.now() - delay;
        // Waiting must leave a real attempt behind it, and the retry budget is
        // spent across the whole call, not per attempt.
        if (remainingAfterWait < MIN_ATTEMPT_BUDGET_MS) break;
        if (waitedMs + delay > this.retryBudgetMs) break;

        waitedMs += delay;
        this.stats.retries += 1;
        this.stats.retryWaitMs += delay;
        error.retriedAfterMs = delay;
        this.logger?.debug?.(
          `Gemini retry ${attempt} of ${maxAttempts - 1} in ${delay} ms `
          + `(${category}${Number.isInteger(error?.status) ? ` ${error.status}` : ''}).`,
        );
        await this.wait(delay, signal);
      }
    }

    if (lastError) {
      // The counters travel with the error so the reply engine can record what
      // actually happened without asking the client a second time.
      lastError.attempts = attempt;
      lastError.waitedMs = waitedMs;
      lastError.elapsedMs = this.now() - startedAt;
      this.stats.failures += 1;
      this.noteFailure(lastError);
      throw lastError;
    }

    this.stats.failures += 1;
    throw errorWith('TIMEOUT', 'Gemini request ran out of budget before it could be sent', {
      timeoutMs: budget,
      abortReason: 'budget',
      attempts: attempt,
    });
  }

  /**
   * Delay before the next attempt.
   *
   * `Retry-After` wins when present and is respected as given (up to the cap):
   * shortening a provider's own instruction is how a client turns a polite
   * "later" into a block. Without a hint the delay doubles per attempt and is
   * jittered, so two clients that failed together do not return together.
   */
  backoffDelay({ attempt = 1, retryAfterMs = 0 } = {}) {
    const hint = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : 0;
    if (hint > 0) return Math.max(0, Math.min(this.retryDelayCapMs, Math.round(hint)));

    const exponential = RETRY_BASE_DELAY_MS * (RETRY_FACTOR ** Math.max(0, attempt - 1));
    const capped = Math.min(this.retryDelayCapMs, exponential);
    const spread = capped * RETRY_JITTER;
    const jittered = capped - spread + (this.random() * spread * 2);
    return Math.max(0, Math.min(this.retryDelayCapMs, Math.round(jittered)));
  }

  /**
   * Takes one of the in-flight slots, waiting in a bounded queue when the
   * ceiling is already reached. The wait is bounded on purpose: a request that
   * cannot start soon has to fail visibly instead of turning into a late answer
   * to a question the user has already moved on from.
   */
  acquireSlot(signal, deadline) {
    if (this.inFlight < this.maxConcurrent) {
      this.inFlight += 1;
      return Promise.resolve();
    }

    this.stats.throttled += 1;
    const waitMs = Math.max(250, Math.min(this.queueTimeoutMs, Math.max(250, deadline - this.now())));

    return new Promise((resolve, reject) => {
      let settled = false;
      const waiter = {
        grant: () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        },
      };
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(errorWith('CONCURRENCY_LIMIT', 'Gemini request waited too long for a free slot', {
          maxConcurrent: this.maxConcurrent,
          queueTimeoutMs: waitMs,
        }));
      }, waitMs);
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        this.waiters = this.waiters.filter((item) => item !== waiter);
        reject(errorWith('CANCELLED', 'Gemini request cancelled while queued', { abortReason: 'caller' }));
      };
      signal?.addEventListener?.('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  releaseSlot() {
    this.inFlight = Math.max(0, this.inFlight - 1);
    const next = this.waiters.shift();
    if (next) {
      // The slot passes straight to the waiter, so the ceiling cannot be
      // exceeded by a release/grant race.
      this.inFlight += 1;
      next.grant();
    }
  }

  /** Keeps at least `minIntervalMs` between two request starts. */
  async pace(signal) {
    if (this.minIntervalMs <= 0 || this.lastStartAt === null) return;
    const sinceLast = this.now() - this.lastStartAt;
    const pause = this.minIntervalMs - sinceLast;
    if (pause <= 0) return;
    this.stats.pacedMs += pause;
    await this.wait(pause, signal);
  }

  async requestOnce({ path, method, body, timeoutMs, signal, attempt = 1 }) {
    const attemptStartedAt = this.now();
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener?.('abort', abortFromCaller, { once: true });
    const effectiveTimeoutMs = Math.max(1_000, Number(timeoutMs) || this.timeoutMs);
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

    await this.acquireSlot(signal, attemptStartedAt + effectiveTimeoutMs);

    try {
      // A cancel can arrive while this call was queued or paced: check before
      // the fetch, because an already-aborted signal would otherwise be handed
      // to the transport with the event already dispatched.
      if (signal?.aborted) {
        throw errorWith('CANCELLED', 'Gemini request cancelled before the connection was opened', {
          abortReason: 'caller', attempt, timeoutMs: effectiveTimeoutMs, dispatched: false,
        });
      }
      await this.pace(signal);
      if (signal?.aborted) {
        throw errorWith('CANCELLED', 'Gemini request cancelled before the connection was opened', {
          abortReason: 'caller', attempt, timeoutMs: effectiveTimeoutMs, dispatched: false,
        });
      }
      this.lastStartAt = this.now();

      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: {
          'content-type': 'application/json',
          // The key stays in a header: it cannot leak through a logged URL.
          'x-goog-api-key': this.apiKey,
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const data = await response.json().catch((error) => {
        if (controller.signal.aborted || error?.name === 'AbortError') throw error;
        if (!response.ok) return null; // Keep the status even for an HTML error page.
        throw errorWith('INVALID_RESPONSE_SCHEMA', 'Gemini response body could not be parsed', {
          dispatched: true,
          diagnostics: sanitizeProviderDiagnostics({ provider: 'gemini', httpStatus: response.status, model: this.model }),
        });
      });

      if (!response.ok) {
        const provider = providerErrorInfo(data);
        const category = classifyStatus(response.status, provider);
        const message = provider?.message ?? response.statusText ?? '';
        // A stable internal hint derived from the provider body while it is in
        // hand. The text itself is not kept: downstream logic reads the hint, so
        // the retry decision does not depend on a sentence we refuse to store.
        const providerHint = /thinking|thought/i.test(String(provider?.message ?? ''))
          ? 'unsupported-field:thinking'
          : null;
        const diagnostics = {
          httpStatus: response.status,
          providerCode: provider?.status || null,
          providerReason: provider?.reason || null,
          model: this.model,
          finishReason: null,
          blockReason: null,
          candidates: null,
          parts: null,
          textLength: 0,
          usage: null,
          elapsedMs: null,
        };
        const retryAfterMs = this.retryAfter(response);
        if (retryAfterMs > 0) diagnostics.retryAfterMs = retryAfterMs;
        // `message` above is used for classification only. It is never stored,
        // never logged and never put into the delivered error: a provider body
        // can quote the request, and a pattern list cannot make that safe.
        throw errorWith(
          category,
          `Gemini HTTP ${response.status}: provider message redacted (GEMINI_${category})`,
          {
            status: response.status,
            providerCode: diagnostics.providerCode ?? null,
            providerReason: diagnostics.providerReason ?? null,
            providerHint,
            dispatched: true,
            retryAfterMs,
            attempts: attempt,
            elapsedMs: this.now() - attemptStartedAt,
            diagnostics: sanitizeProviderDiagnostics(diagnostics, { provider: 'gemini' }),
          },
        );
      }

      if (!data || typeof data !== 'object') {
        throw errorWith('INVALID_RESPONSE_SCHEMA', 'Gemini returned an empty body', {
          dispatched: true,
          diagnostics: sanitizeProviderDiagnostics({ provider: 'gemini', httpStatus: response.status, model: this.model, textLength: 0 }),
        });
      }
      return data;
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') {
        const elapsedMs = this.now() - attemptStartedAt;
        if (signal?.aborted) {
          // The caller decided to stop. Record the reason and the elapsed time,
          // never the text, and do not retry: a decision is not an accident.
          this.lastAbort = { reason: 'caller', elapsedMs, attempt, timeoutMs: effectiveTimeoutMs, path };
          throw errorWith('CANCELLED', 'Gemini request cancelled by the caller', {
            abortReason: 'caller', elapsedMs, attempt, timeoutMs: effectiveTimeoutMs, dispatched: true,
          });
        }
        // Our own timer fired: the connection closes and the provider logs it as
        // 499. That is our timeout, and it is named as one.
        this.lastAbort = { reason: 'timeout', elapsedMs, attempt, timeoutMs: effectiveTimeoutMs, path };
        throw errorWith(
          'TIMEOUT',
          `Gemini request timed out after ${Math.round(elapsedMs)} ms of a ${effectiveTimeoutMs} ms attempt budget`,
          { timeoutMs: effectiveTimeoutMs, abortReason: 'timeout', elapsedMs, attempt, dispatched: true },
        );
      }
      if (typeof error?.code === 'string' && error.code.startsWith('GEMINI_')) throw error;
      // The transport's own message can carry a URL or a request fragment; the
      // category says what happened and the elapsed time says how long it took.
      throw errorWith('CONNECTION', 'Gemini connection failed (transport error, detail not retained)', {
        attempt,
        elapsedMs: this.now() - attemptStartedAt,
        dispatched: true,
      });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', abortFromCaller);
      this.releaseSlot();
    }
  }

  wait(ms, signal) {
    // Tests replace this so a backoff schedule can be asserted without sleeping.
    if (this.waitImpl) return Promise.resolve(this.waitImpl(ms, signal));
    return new Promise((resolve) => {
      const timer = setTimeout(done, Math.max(0, ms));
      function done() {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', done);
        resolve();
      }
      // Not unref'd: a short retry wait is the only pending work when the loop is
      // otherwise idle, and an unref'd timer there would let the process (and a
      // test runner) finish while the retry is still owed.
      signal?.addEventListener?.('abort', done, { once: true });
    });
  }

  /**
   * `Retry-After` in milliseconds, or 0 when the provider sent none.
   *
   * Both documented forms are accepted: delay-seconds and an HTTP date. The
   * value is capped, because a provider asking for an hour is a reason to give
   * up on this message, not a reason to hold it.
   */
  retryAfter(response) {
    try {
      const header = response?.headers?.get?.('retry-after');
      if (!header) return 0;
      const seconds = Number.parseFloat(header);
      if (Number.isFinite(seconds)) return Math.max(0, Math.min(this.retryDelayCapMs, seconds * 1000));
      const at = Date.parse(header);
      if (Number.isFinite(at)) return Math.max(0, Math.min(this.retryDelayCapMs, at - this.now()));
    } catch {
      // A malformed header is not a reason to fail the request.
    }
    return 0;
  }
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MAX_CONCURRENT,
  DEFAULT_MAX_INPUT_CHARS,
  DEFAULT_MAX_OUTPUT_TOKENS,
  DEFAULT_MIN_INTERVAL_MS,
  DEFAULT_MODEL,
  DEFAULT_QUEUE_TIMEOUT_MS,
  DEFAULT_RETRY_BUDGET_MS,
  DEFAULT_TIMEOUT_MS,
  ERROR_CATEGORIES,
  MAX_HTTP_ATTEMPTS,
  MAX_RETRY_DELAY_MS,
  MAX_TOTAL_RETRY_WAIT_MS,
  MIN_ATTEMPT_BUDGET_MS,
  RETRY_BASE_DELAY_MS,
  RETRY_FACTOR,
  RETRY_JITTER,
  GeminiClient,
  buildContents,
  buildGenerateContentBody,
  categoryOf,
  classifyStatus,
  describeResponse,
  limitContents,
  providerErrorInfo,
  readGenerateContent,
  readInteraction,
  recategorise,
  redact,
  toInteractionInput,
};
