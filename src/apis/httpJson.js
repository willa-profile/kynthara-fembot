'use strict';

const { TtlCache } = require('../utils/cache');
const { WEB_CODES, WebError } = require('../web/errors');
const { DEFAULT_USER_AGENT, safeFetch } = require('../web/safeFetch');

function abortedError(message = 'The request was cancelled.') {
  return new WebError(WEB_CODES.ABORTED, message);
}

/**
 * A wait that the caller can cut short.
 *
 * The retry pause after `Retry-After` is up to 60 s. An un-cancellable
 * `setTimeout` there would keep a cancelled conversation alive for a minute and
 * fire one more request at the end of it, so the timer is stopped and the
 * promise is rejected as soon as the signal aborts.
 */
function delay(ms, signal = null) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortedError('The request was cancelled before the retry wait.'));
      return;
    }

    let settled = false;
    function cleanup() {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
    function onAbort() {
      cleanup();
      reject(abortedError('The retry wait was cancelled.'));
    }

    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    // Deliberately not unref'd: this timer is the only thing the caller is
    // waiting for, and an unref'd timer lets a short-lived process exit mid-retry.

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function buildUserAgent(settings = {}) {
  const base = String(settings.externalApiUserAgent ?? '').trim() || DEFAULT_USER_AGENT;
  const contact = String(settings.externalApiContact ?? '').trim();
  const cleanBase = base.replace(/[\r\n]+/g, ' ').slice(0, 200);
  const cleanContact = contact.replace(/[\r\n]+/g, ' ').slice(0, 200);
  return cleanContact ? `${cleanBase} (+${cleanContact})` : cleanBase;
}

function parseRetryAfter(headers = {}, fallbackMs = 2000) {
  const raw = headers['retry-after'] ?? headers['Retry-After'];
  if (raw === undefined || raw === null || raw === '') return fallbackMs;

  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(60_000, seconds * 1000);
  }

  const timestamp = Date.parse(String(raw));
  if (Number.isFinite(timestamp)) {
    return Math.min(60_000, Math.max(0, timestamp - Date.now()));
  }

  return fallbackMs;
}

class JsonClient {
  constructor({
    userAgent = DEFAULT_USER_AGENT,
    timeoutMs = 15_000,
    maxBytes = 2_000_000,
    cache = null,
    fetchImpl = safeFetch,
    logger = null,
    now = Date.now,
  } = {}) {
    this.userAgent = userAgent;
    this.timeoutMs = Math.max(100, Number(timeoutMs) || 15_000);
    this.maxBytes = Math.max(1024, Number(maxBytes) || 2_000_000);
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : Date.now;
    this.cache = cache || new TtlCache({ ttlMs: 5 * 60 * 1000, maxEntries: 200, now: this.now });
  }

  async getResponse(url, { headers = {}, retries = 0, timeoutMs = this.timeoutMs, signal = null } = {}) {
    let attempt = 0;

    if (signal?.aborted) throw abortedError('The request was cancelled before it was sent.');

    while (true) {
      const response = await this.fetchImpl(url, {
        timeoutMs,
        maxBytes: this.maxBytes,
        userAgent: this.userAgent,
        headers: { Accept: 'application/json, text/plain;q=0.8, */*;q=0.5', ...headers },
        signal,
      });

      // A cancelled caller does not get a retry: the answer is no longer needed.
      if (signal?.aborted) throw abortedError();

      if (response.status === 429 && attempt < retries) {
        const waitMs = parseRetryAfter(response.headers);
        attempt += 1;
        if (this.logger && typeof this.logger.debug === 'function') {
          this.logger.debug(`HTTP 429 from ${url}; retrying in ${waitMs} ms.`);
        }
        await delay(waitMs, signal);
        continue;
      }

      return response;
    }
  }

  async getJson(url, { ttlMs = 5 * 60 * 1000, headers = {}, retries = 0, timeoutMs = this.timeoutMs, signal = null } = {}) {
    const key = `json:${url}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    // Checked before the cache lookup too: a cancelled request must not spend
    // work on a key it will never return.
    if (signal?.aborted) throw abortedError('The request was cancelled before it was sent.');

    const response = await this.getResponse(url, { headers, retries, timeoutMs, signal });

    if (response.status === 404) {
      throw new WebError(WEB_CODES.NOT_FOUND, 'The remote API returned 404.', { status: 404 });
    }
    if (response.status === 429) {
      throw new WebError(WEB_CODES.RATE_LIMITED, 'The remote API is rate limited.', {
        status: 429,
        retryAfterMs: parseRetryAfter(response.headers),
      });
    }
    if (response.status < 200 || response.status >= 300) {
      throw new WebError(WEB_CODES.HTTP, 'The remote API returned an error.', {
        status: response.status,
      });
    }

    let data;
    try {
      data = JSON.parse(response.body.toString('utf8'));
    } catch (error) {
      throw new WebError(WEB_CODES.PARSE, 'The remote API returned invalid JSON.', {
        cause: error,
        status: response.status,
      });
    }

    this.cache.set(key, data, ttlMs);
    return data;
  }

  async getText(url, { ttlMs = 5 * 60 * 1000, headers = {}, retries = 0, timeoutMs = this.timeoutMs, signal = null, accept = 'text/plain, application/xml, text/xml, */*;q=0.5' } = {}) {
    const key = `text:${url}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) return cached;

    if (signal?.aborted) throw abortedError('The request was cancelled before it was sent.');

    const response = await this.getResponse(url, { headers: { Accept: accept, ...headers }, retries, timeoutMs, signal });

    if (response.status === 404) {
      throw new WebError(WEB_CODES.NOT_FOUND, 'The remote API returned 404.', { status: 404 });
    }
    if (response.status === 429) {
      throw new WebError(WEB_CODES.RATE_LIMITED, 'The remote API is rate limited.', {
        status: 429,
        retryAfterMs: parseRetryAfter(response.headers),
      });
    }
    if (response.status < 200 || response.status >= 300) {
      throw new WebError(WEB_CODES.HTTP, 'The remote API returned an error.', {
        status: response.status,
      });
    }

    const text = response.body.toString('utf8');
    this.cache.set(key, text, ttlMs);
    return text;
  }
}

function createJsonClient(options = {}) {
  return new JsonClient(options);
}

module.exports = {
  JsonClient,
  abortedError,
  buildUserAgent,
  createJsonClient,
  delay,
  parseRetryAfter,
};
