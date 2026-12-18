'use strict';

/**
 * What a provider client is allowed to say about a failure.
 *
 * Why this module exists
 * ----------------------
 * A provider error body is not ours. It can quote the request it rejected, the
 * prompt fragment it objected to, a header it received, or a stack from the
 * gateway in front of it. Regex redaction cannot make that text safe, because
 * the thing that leaks is unknown in advance: a finite pattern list only removes
 * the shapes somebody already thought of.
 *
 * So the rule here is structural rather than lexical: the client never keeps the
 * provider's sentence at all. A diagnostics record is rebuilt field by field from
 * an allowlist, and every field has a shape that cannot carry prose:
 *
 *   provider       our identifier for the client (`gemini`, `ollama`, `local`)
 *   transport      which endpoint answered
 *   httpStatus     100-599
 *   providerCode   a stable provider error code, `^[A-Z][A-Z0-9_]{0,47}$`
 *   providerReason a stable provider reason enum, same shape
 *   model          a model id, never a sentence
 *   finishReason   a provider enum (`STOP`, `MAX_TOKENS`, `SAFETY`, …)
 *   blockReason    a provider enum (`SAFETY`, `OTHER`, …)
 *   retryAfterMs   a bounded duration
 *   elapsedMs      a bounded duration
 *   counters       candidate/part/token counts, bounded non-negative integers
 *
 * Anything else — `blockReasonMessage`, `message`, `error`, `detail`, a nested
 * body — is dropped, not shortened. `sanitizeProviderDiagnostics()` is the only
 * way a diagnostics object leaves a client, and it is also applied again where
 * diagnostics are stored (`lastFailure`) and where they are printed, so a future
 * caller that hands over a raw body cannot re-open the hole.
 */

// A stable provider code or enum: uppercase, underscores, no spaces, no prose.
const CODE = /^[A-Z][A-Z0-9_]{0,47}$/u;
// A transport name: `generateContent`, `interactions`, `chat`.
const TRANSPORT = /^[a-z][A-Za-z0-9_-]{0,31}$/u;
// A model identifier. Colons, dots, dashes and slashes are normal; whitespace is not.
const MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/u;
// Provider identifiers this project uses.
const PROVIDERS = new Set(['gemini', 'ollama', 'local', 'cloud']);

const MAX_COUNT = 1_000_000_000;
const MAX_MS = 86_400_000;

/**
 * User-facing text for the categories this project produces.
 *
 * These strings are ours: fixed, reviewable, and independent of whatever the
 * provider said. The provider's own message is never a fallback for a missing
 * entry — an unknown code says so instead.
 */
const STATIC_ERROR_TEXT = Object.freeze({
  GEMINI_NOT_CONFIGURED: 'GEMINI_API_KEY is not set',
  GEMINI_AUTHENTICATION_ERROR: 'the provider rejected the credentials (HTTP 401/403)',
  GEMINI_MODEL_NOT_FOUND: 'the configured model is not available to this key (HTTP 404)',
  GEMINI_QUOTA_EXCEEDED: 'the project quota or billing limit is exhausted',
  GEMINI_RATE_LIMITED: 'the provider is rate limiting requests (HTTP 429)',
  GEMINI_CONTEXT_TOO_LARGE: 'the request exceeds the model context limit',
  GEMINI_PROMPT_BLOCKED: 'the provider refused the request with its own filter',
  GEMINI_RESPONSE_BLOCKED: 'the provider refused the answer under its own policy',
  GEMINI_NO_CANDIDATES: 'the provider returned no candidates',
  GEMINI_EMPTY_CONTENT: 'the provider returned a candidate without visible text',
  GEMINI_THOUGHTS_WITHOUT_TEXT: 'the provider spent the answer on reasoning and returned no visible text',
  GEMINI_MAX_TOKENS: 'the answer hit the output token limit before any text',
  GEMINI_INVALID_RESPONSE_SCHEMA: 'the provider response shape was not recognised',
  GEMINI_TIMEOUT: 'the provider did not answer in time',
  GEMINI_CONNECTION: 'the connection to the provider failed',
  GEMINI_CLIENT_CLOSED: 'the connection was closed by our side (timeout or cancel)',
  GEMINI_CONCURRENCY_LIMIT: 'the local concurrency ceiling was reached; the request was not sent',
  GEMINI_CANCELLED: 'the request was cancelled',
  GEMINI_COOLDOWN: 'the provider is paused after earlier failures',
  GEMINI_HTTP_ERROR: 'the provider returned an HTTP error',
  OLLAMA_TIMEOUT: 'the local model did not answer in time',
  OLLAMA_HTTP: 'the local model server returned an HTTP error',
  OLLAMA_CONNECTION: 'the local model server could not be reached',
  OLLAMA_INVALID_RESPONSE: 'the local model returned a response that could not be read',
  OLLAMA_CANCELLED: 'the request was cancelled before it was sent',
});

// The neutral sentence used when a code has no entry. It says the detail exists
// and is not shown, which is true, instead of inventing a cause.
const UNKNOWN_ERROR_TEXT = 'the provider request failed; its message was not retained';

function safeCode(value) {
  const text = String(value ?? '').trim();
  return CODE.test(text) ? text : null;
}

function safeTransport(value) {
  const text = String(value ?? '').trim();
  return TRANSPORT.test(text) ? text : null;
}

function safeModel(value) {
  const text = String(value ?? '').trim();
  return MODEL.test(text) ? text : null;
}

function safeProvider(value) {
  const text = String(value ?? '').trim().toLowerCase();
  return PROVIDERS.has(text) ? text : null;
}

function safeStatus(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 100 && number <= 599 ? number : null;
}

function safeCount(value) {
  const number = Number(value);
  return Number.isInteger(number) && number >= 0 && number <= MAX_COUNT ? number : null;
}

function safeMs(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? Math.min(Math.round(number), MAX_MS) : null;
}

/** Token accounting, four bounded integers. Anything else is dropped. */
function sanitizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const out = {};
  const keys = [['promptTokens', 'promptTokens'], ['outputTokens', 'outputTokens'], ['thoughtTokens', 'thoughtTokens'], ['totalTokens', 'totalTokens']];
  for (const [from, to] of keys) {
    const value = safeCount(usage[from]);
    if (value !== null) out[to] = value;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * Rebuilds a diagnostics record from the allowlist.
 *
 * @param {object} input whatever a client has gathered
 * @param {object} [options] `{ provider }` to stamp the client that produced it
 * @returns {object|null} a frozen record, or null when nothing survives
 */
function sanitizeProviderDiagnostics(input, { provider = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  const id = safeProvider(provider) ?? safeProvider(input.provider);
  if (id) out.provider = id;

  const transport = safeTransport(input.transport);
  if (transport) out.transport = transport;

  const httpStatus = safeStatus(input.httpStatus);
  if (httpStatus !== null) out.httpStatus = httpStatus;

  const providerCode = safeCode(input.providerCode);
  if (providerCode) out.providerCode = providerCode;

  const providerReason = safeCode(input.providerReason);
  if (providerReason) out.providerReason = providerReason;

  const model = safeModel(input.model);
  if (model) out.model = model;

  const finishReason = safeCode(input.finishReason);
  if (finishReason) out.finishReason = finishReason;

  const blockReason = safeCode(input.blockReason);
  if (blockReason) out.blockReason = blockReason;

  for (const key of ['retryAfterMs', 'elapsedMs']) {
    const value = safeMs(input[key]);
    if (value !== null) out[key] = value;
  }

  for (const key of ['candidates', 'parts', 'thoughtParts', 'textLength', 'attempts']) {
    const value = safeCount(input[key]);
    if (value !== null) out[key] = value;
  }

  const usage = sanitizeUsage(input.usage);
  if (usage) out.usage = usage;

  return Object.keys(out).length ? Object.freeze(out) : null;
}

/**
 * The diagnostics a thrown provider error may carry.
 * Same allowlist; the error's `message` is deliberately not consulted.
 */
function errorDiagnostics(error, { provider = null } = {}) {
  const source = error && typeof error === 'object' ? error.diagnostics : null;
  const sanitized = sanitizeProviderDiagnostics(source, { provider });
  if (sanitized) return sanitized;
  // No usable diagnostics object: rebuild the few facts the error itself carries.
  return sanitizeProviderDiagnostics({
    httpStatus: error?.status,
    elapsedMs: error?.elapsedMs,
    attempts: error?.attempts,
    providerCode: error?.providerCode,
    providerReason: error?.providerReason,
    model: error?.model,
  }, { provider });
}

/**
 * A failure summary with no free text: the record `lastFailure` is allowed to
 * keep. `code` is our category, never the provider's sentence.
 */
function failureSummary(error, { provider = null, at = Date.now(), source = null } = {}) {
  const code = safeCode(error?.code);
  const summary = {
    code,
    at,
    category: safeCode(error?.category) ?? code,
    httpStatus: safeStatus(error?.status),
    diagnostics: errorDiagnostics(error, { provider }),
  };
  if (source) summary.source = safeTransport(source) ?? source;
  return Object.freeze(summary);
}

// A routing token this project defines itself: `local`, `cloud`, `user-limit`,
// `quality-rejection`, `response-received`. Lower case and hyphens, never prose.
const ROUTING_TOKEN = /^[a-z][a-z0-9-]{0,31}$/u;

/** One routing field, or nothing. Prose cannot pass this shape. */
function safeToken(value) {
  if (typeof value !== 'string') return null;
  const token = value.trim();
  if (CODE.test(token) || ROUTING_TOKEN.test(token)) return token;
  return null;
}

/**
 * The routing record that is written to the runtime log.
 *
 * Same idea as `sanitizeProviderDiagnostics`, one level up: the object the reply
 * engine assembles is rebuilt from the fields it is known to contain, and every
 * string has to be one of our own tokens. A provider sentence that reached a
 * nested record would have to look like `local` or `GEMINI_HTTP_ERROR` to survive.
 */
function sanitizeRoutingDiagnostics(diagnostics, { provider = null } = {}) {
  if (!diagnostics || typeof diagnostics !== 'object') return null;
  const out = {};
  for (const key of ['request', 'admission', 'mode', 'outcome', 'relevance']) {
    const token = safeToken(diagnostics[key]);
    if (token) out[key] = token;
  }
  for (const key of ['queueMs', 'readinessMs', 'totalMs', 'latencyMs', 'overlap']) {
    const value = safeMs(diagnostics[key]);
    if (value !== null) out[key] = value;
  }
  for (const key of ['cancelled', 'privateAgent', 'historyScoped']) {
    if (typeof diagnostics[key] === 'boolean') out[key] = diagnostics[key];
  }
  const providerRecord = diagnostics.provider;
  if (providerRecord && typeof providerRecord === 'object') {
    const record = {};
    for (const key of ['provider', 'chosen']) {
      const token = safeToken(providerRecord[key]);
      if (token) record[key] = token;
    }
    for (const key of ['reason', 'skipped', 'failed', 'fellBackTo', 'provider', 'model']) {
      const token = safeToken(providerRecord[key]);
      if (token) record[key === 'provider' ? 'provider' : key] = token;
    }
    for (const key of ['reserved', 'notified', 'historyScoped']) {
      if (typeof providerRecord[key] === 'boolean') record[key] = providerRecord[key];
    }
    if (Object.keys(record).length) out.provider = Object.freeze(record);
  }
  for (const key of ['cloud', 'ollama', 'escalation', 'web', 'aegis']) {
    const value = diagnostics[key];
    if (!value || typeof value !== 'object') continue;
    const record = {};
    for (const [field, entry] of Object.entries(value)) {
      const token = safeToken(entry);
      if (token) record[field] = token;
      else if (typeof entry === 'boolean') record[field] = entry;
      else if (typeof entry === 'number' && Number.isFinite(entry)) record[field] = entry;
    }
    if (Object.keys(record).length) out[key] = Object.freeze(record);
  }
  // A tool run is summarised by counts: the steps, the calls, whether a limit was
  // hit. The trace and citation lists behind those numbers are not log material.
  const agent = diagnostics.agent;
  if (agent && typeof agent === 'object') {
    const record = {};
    for (const key of ['steps', 'toolCalls']) {
      const value = safeCount(agent[key]);
      if (value !== null) record[key] = value;
    }
    if (typeof agent.limitReached === 'boolean') record.limitReached = agent.limitReached;
    if (Object.keys(record).length) out.agent = Object.freeze(record);
  }
  if (Array.isArray(diagnostics.attempts)) {
    out.attempts = Object.freeze(diagnostics.attempts.map((attempt) => {
      const record = {};
      const attemptProvider = safeProvider(attempt?.provider);
      if (attemptProvider) record.provider = attemptProvider;
      const outcome = safeToken(attempt?.outcome);
      if (outcome) record.outcome = outcome;
      if (typeof attempt?.dispatched === 'boolean') record.dispatched = attempt.dispatched;
      for (const key of ['httpMs', 'timeoutMs', 'retryWaitMs']) {
        const value = safeMs(attempt?.[key]);
        if (value !== null) record[key] = value;
      }
      const status = safeStatus(attempt?.httpStatus);
      if (status !== null) record.httpStatus = status;
      const count = safeCount(attempt?.attempts);
      if (count !== null) record.attempts = count;
      const reason = safeToken(attempt?.abortReason);
      if (reason) record.abortReason = reason;
      for (const key of ['cloud', 'ollama']) {
        const metrics = attempt?.[key];
        if (!metrics || typeof metrics !== 'object') continue;
        const numbers = {};
        for (const [field, entry] of Object.entries(metrics)) {
          const value = safeCount(entry);
          if (value !== null) numbers[field] = value;
        }
        if (Object.keys(numbers).length) record[key] = Object.freeze(numbers);
      }
      return Object.freeze(record);
    }));
  }
  return Object.keys(out).length ? Object.freeze(out) : null;
}

/** The static description for a category. Never the provider's own words. */
function staticErrorText(code) {
  const key = String(code ?? '').trim();
  return STATIC_ERROR_TEXT[key] ?? UNKNOWN_ERROR_TEXT;
}

module.exports = {
  STATIC_ERROR_TEXT,
  UNKNOWN_ERROR_TEXT,
  errorDiagnostics,
  failureSummary,
  safeCode,
  safeCount,
  safeModel,
  safeMs,
  safeProvider,
  safeStatus,
  safeToken,
  sanitizeProviderDiagnostics,
  sanitizeRoutingDiagnostics,
  staticErrorText,
};
