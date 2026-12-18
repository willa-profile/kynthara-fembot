'use strict';

const http = require('node:http');
const https = require('node:https');
const zlib = require('node:zlib');

const { WEB_CODES, WebError } = require('./errors');
const {
  assertAllowedUrl,
  pinnedLookup,
  resolvePublicAddress,
  stripBrackets,
} = require('./ssrfGuard');

const DEFAULT_USER_AGENT = 'FemBot/1.0';
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_BYTES = 2_000_000;
const DEFAULT_MAX_REDIRECTS = 5;
const MAX_DECOMPRESSED_BYTES = 16_000_000;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function defaultRequest(options, callback) {
  const transport = options.protocol === 'https:' ? https : http;
  return transport.request(options, callback);
}

function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

function decodeBody(buffer, encoding, maxOutputLength) {
  const value = String(encoding ?? '').toLowerCase().split(',')[0].trim();
  if (!value || value === 'identity') return buffer;

  const options = { maxOutputLength };
  try {
    if (value === 'gzip' || value === 'x-gzip') return zlib.gunzipSync(buffer, options);
    if (value === 'deflate') {
      try {
        return zlib.inflateSync(buffer, options);
      } catch {
        return zlib.inflateRawSync(buffer, options);
      }
    }
    if (value === 'br') return zlib.brotliDecompressSync(buffer, options);
  } catch (error) {
    throw new WebError(WEB_CODES.PARSE, 'Could not decompress the response body.', { cause: error });
  }

  return buffer;
}

function buildHeaders(userAgent, extra = {}) {
  const headers = {
    'User-Agent': userAgent || DEFAULT_USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.9,text/plain;q=0.8,*/*;q=0.5',
    'Accept-Language': 'ru,en;q=0.8',
    'Accept-Encoding': 'gzip, deflate, br',
  };

  const blocked = new Set([
    'authorization',
    'cookie',
    'host',
    'proxy-authorization',
    'content-length',
    'transfer-encoding',
  ]);

  for (const [key, value] of Object.entries(extra || {})) {
    if (!key || blocked.has(key.toLowerCase())) continue;
    if (value === undefined || value === null) continue;
    headers[key] = String(value);
  }

  // The decompressor above expects exactly this set.
  headers['Accept-Encoding'] = 'gzip, deflate, br';
  return headers;
}

function performRequest({
  url,
  address,
  family,
  timeoutMs,
  maxBytes,
  headers,
  requestImpl,
  signal = null,
}) {
  return new Promise((resolve, reject) => {
    // Cancelled before a socket existed: nothing to tear down, nothing sent.
    if (signal?.aborted) {
      reject(new WebError(WEB_CODES.ABORTED, 'The request was cancelled before it started.'));
      return;
    }

    let settled = false;
    let request = null;
    let response = null;

    const detach = () => {
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      detach();
      fn(value);
    };

    const destroyBoth = () => {
      // Both ends are destroyed: the socket stops the transfer, the response
      // releases the stream even when the request object is already gone.
      try {
        request?.destroy();
      } catch {
        // Ignore teardown errors.
      }
      try {
        response?.destroy?.();
      } catch {
        // Ignore teardown errors.
      }
    };

    const onAbort = () => {
      destroyBoth();
      finish(reject, new WebError(WEB_CODES.ABORTED, 'The request was cancelled.'));
    };

    const timer = setTimeout(() => {
      destroyBoth();
      finish(reject, new WebError(WEB_CODES.TIMEOUT, 'The request timed out.'));
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    const options = {
      protocol: url.protocol,
      hostname: stripBrackets(url.hostname),
      port: url.port ? Number(url.port) : (url.protocol === 'https:' ? 443 : 80),
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      headers,
      lookup: pinnedLookup(address, family),
      // A fresh agent prevents connection reuse across validated hosts.
      agent: false,
    };

    try {
      request = requestImpl(options, (incoming) => {
        response = incoming;
        // A cancel that landed while the request was being written closes the
        // body immediately instead of letting it stream into memory.
        if (signal?.aborted) {
          response?.destroy?.();
          return;
        }
        const status = Number(response.statusCode) || 0;
        const responseHeaders = response.headers || {};
        const location = responseHeaders.location;

        if (REDIRECT_STATUSES.has(status) && location) {
          response.resume();
          finish(resolve, { redirectTo: String(location), status, headers: responseHeaders });
          return;
        }

        const contentLength = Number(responseHeaders['content-length']);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          response.resume();
          finish(reject, new WebError(WEB_CODES.TOO_LARGE, 'The response is too large.'));
          return;
        }

        const chunks = [];
        let total = 0;
        const maxDecompressed = Math.max(
          maxBytes,
          Math.min(maxBytes * 4, MAX_DECOMPRESSED_BYTES),
        );

        response.on('data', (chunk) => {
          if (settled || signal?.aborted) return;
          total += chunk.length;

          if (total > maxBytes) {
            try {
              response.destroy();
            } catch {
              // Ignore teardown errors.
            }
            try {
              request?.destroy();
            } catch {
              // Ignore teardown errors.
            }
            finish(reject, new WebError(WEB_CODES.TOO_LARGE, 'The response is too large.'));
            return;
          }

          chunks.push(chunk);
        });

        response.on('end', () => {
          if (settled || signal?.aborted) return;

          let body = Buffer.concat(chunks);
          try {
            body = decodeBody(body, responseHeaders['content-encoding'], maxDecompressed);
          } catch (error) {
            finish(reject, error);
            return;
          }

          if (body.length > maxDecompressed) {
            finish(reject, new WebError(WEB_CODES.TOO_LARGE, 'The decompressed response is too large.'));
            return;
          }

          finish(resolve, { status, headers: responseHeaders, body });
        });

        response.on('error', (error) => {
          // A destroyed socket reports an error; the cancellation is the cause.
          if (signal?.aborted) {
            finish(reject, new WebError(WEB_CODES.ABORTED, 'The request was cancelled.', { cause: error }));
            return;
          }
          finish(reject, new WebError(WEB_CODES.NETWORK, 'The response stream failed.', { cause: error }));
        });
      });
    } catch (error) {
      finish(reject, new WebError(WEB_CODES.NETWORK, 'Could not start the HTTP request.', { cause: error }));
      return;
    }

    request.on('error', (error) => {
      if (signal?.aborted) {
        finish(reject, new WebError(WEB_CODES.ABORTED, 'The request was cancelled.', { cause: error }));
        return;
      }
      finish(reject, new WebError(WEB_CODES.NETWORK, 'The HTTP request failed.', { cause: error }));
    });

    request.end();
  });
}

/**
 * SSRF-safe GET request.
 *
 * The hostname is resolved once per hop, every answer must be public, and the
 * validated address is pinned through a custom lookup callback. Redirects are
 * re-validated and re-resolved. Only http/https on ports 80/443 are allowed.
 */
async function safeFetch(rawUrl, options = {}) {
  const timeoutMs = clampInt(options.timeoutMs, 100, 120_000, DEFAULT_TIMEOUT_MS);
  const maxBytes = clampInt(options.maxBytes, 1024, 20_000_000, DEFAULT_MAX_BYTES);
  const maxRedirects = clampInt(options.maxRedirects, 0, 10, DEFAULT_MAX_REDIRECTS);
  const resolveHost = options.resolveHost || resolvePublicAddress;
  const requestImpl = options.requestImpl || defaultRequest;
  // Optional per-hop policy, applied *before* the redirect is requested - the
  // image layer uses it to keep every hop on its approved CDN list rather than
  // discovering an unapproved host after fetching it. Throwing from the callback
  // aborts the chain and propagates to the caller.
  const validateHop = typeof options.validateHop === 'function' ? options.validateHop : null;
  const headers = buildHeaders(options.userAgent, options.headers);
  const signal = options.signal || null;

  let current = assertAllowedUrl(rawUrl);
  const history = [];
  const deadline = Date.now() + timeoutMs;
  let redirects = 0;

  while (true) {
    // Checked before every hop, not only before the first one: a redirect chain
    // must stop as soon as the caller cancels.
    if (signal?.aborted) {
      throw new WebError(WEB_CODES.ABORTED, 'The request was cancelled.');
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new WebError(WEB_CODES.TIMEOUT, 'The request timed out.');
    }

    let resolved;
    try {
      resolved = await resolveHost(current.hostname);
    } catch (error) {
      if (error instanceof WebError) throw error;
      throw new WebError(WEB_CODES.DNS, 'Could not resolve the hostname.', { cause: error });
    }

    history.push(current.toString());

    const result = await performRequest({
      url: current,
      address: resolved.address,
      family: resolved.family,
      timeoutMs: remaining,
      maxBytes,
      headers,
      requestImpl,
      signal,
    });

    if (result.redirectTo) {
      if (redirects >= maxRedirects) {
        throw new WebError(WEB_CODES.TOO_MANY_REDIRECTS, 'Too many redirects.');
      }

      redirects += 1;
      let next;
      try {
        next = new URL(result.redirectTo, current);
      } catch {
        throw new WebError(WEB_CODES.INVALID_URL, 'The redirect target is not a valid URL.');
      }
      current = assertAllowedUrl(next.toString());
      if (validateHop) validateHop(current.toString());
      continue;
    }

    return {
      ...result,
      url: current.toString(),
      redirects,
      history,
    };
  }
}

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml']);
const JSON_TYPES = new Set(['application/json', 'application/ld+json']);
const TEXT_TYPES = new Set(['text/plain', 'text/markdown']);
const FEED_TYPES = new Set([
  'application/rss+xml',
  'application/atom+xml',
  'application/feed+json',
  'application/xml',
  'text/xml',
  'text/rss+xml',
  'text/atom+xml',
]);

function contentTypeOf(headers = {}) {
  const raw = headers['content-type'] ?? headers['Content-Type'] ?? '';
  return String(raw).split(';')[0].trim().toLowerCase();
}

function isHtmlType(type) {
  return HTML_TYPES.has(String(type || '').toLowerCase());
}

function isJsonType(type) {
  const value = String(type || '').toLowerCase();
  return JSON_TYPES.has(value) || value.endsWith('+json');
}

function isTextType(type) {
  const value = String(type || '').toLowerCase();
  return TEXT_TYPES.has(value) || value.startsWith('text/');
}

function isFeedType(type) {
  const value = String(type || '').toLowerCase();
  return FEED_TYPES.has(value) || value.endsWith('+xml');
}

function isXmlType(type) {
  return isFeedType(type);
}

module.exports = {
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  FEED_TYPES,
  HTML_TYPES,
  JSON_TYPES,
  TEXT_TYPES,
  buildHeaders,
  contentTypeOf,
  decodeBody,
  isFeedType,
  isHtmlType,
  isJsonType,
  isTextType,
  isXmlType,
  safeFetch,
};
