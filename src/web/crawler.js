'use strict';

const { assertAllowedUrl } = require('./ssrfGuard');
const { WebError, WEB_CODES } = require('./errors');
const { decodeBuffer, parseHtml } = require('./htmlParser');
const { contentTypeOf, isHtmlType } = require('./safeFetch');

const MAX_QUEUE = 250;
const SKIP_PATH_PATTERNS = [
  /\/logout\b/i,
  /\/signout\b/i,
  /\/logoff\b/i,
  /\/delete\b/i,
  /\/unsubscribe\b/i,
  /\/checkout\b/i,
  /\/cart\b/i,
];

function normalizeUrl(value) {
  try {
    const url = new URL(value);
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

function isSkippedPath(pathname) {
  return SKIP_PATH_PATTERNS.some((pattern) => pattern.test(String(pathname || '')));
}

function effectivePort(url) {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}

/**
 * A deliberately small, single-concurrency, same-host BFS crawler.
 * It never renders JavaScript, never submits forms, and relies on the
 * SSRF-safe fetch implementation for every request.
 */
async function crawlSite({
  url,
  maxDepth = 1,
  maxPages = 5,
  timeoutMs = 30_000,
  maxBytes = 2_000_000,
  userAgent,
  safeFetchImpl,
  robots = null,
  parseHtmlImpl = parseHtml,
  now = Date.now,
  onProgress = null,
  logger = null,
  minDelayMs = 1000,
} = {}) {
  if (typeof safeFetchImpl !== 'function') {
    throw new TypeError('crawlSite requires a safeFetch implementation.');
  }

  const start = assertAllowedUrl(url);
  start.hash = '';
  const startUrl = start.toString();
  const startHost = start.hostname.toLowerCase();
  const startPort = effectivePort(start);
  const allowedHosts = new Set([startHost]);
  if (startHost.startsWith('www.')) allowedHosts.add(startHost.slice(4));
  else allowedHosts.add(`www.${startHost}`);

  const startedAt = now();
  const deadline = startedAt + Math.max(1000, timeoutMs);
  const queue = [{ url: startUrl, depth: 0 }];
  const seen = new Set([startUrl]);
  const pages = [];
  const skipped = [];
  const errors = [];
  let truncated = false;
  let lastRequestAt = 0;
  // Facts about the crawl, so the command can describe what actually happened
  // instead of repeating a guarantee it hopes is true.
  const robotsState = { enforced: Boolean(robots), checked: 0, denied: 0, errors: 0 };
  let blockedRequests = 0;

  while (queue.length > 0) {
    if (pages.length >= maxPages) {
      truncated = true;
      break;
    }
    if (now() >= deadline) {
      truncated = true;
      break;
    }

    const item = queue.shift();

    if (isSkippedPath(new URL(item.url).pathname)) {
      skipped.push({ url: item.url, reason: 'unsafe-path' });
      continue;
    }

    let policy = { allowed: true, crawlDelayMs: 0 };
    if (robots) {
      robotsState.checked += 1;
      try {
        policy = await robots.check(item.url);
      } catch {
        robotsState.errors += 1;
        policy = { allowed: false, crawlDelayMs: 0, reason: 'robots-error' };
      }
    }

    if (!policy.allowed) {
      robotsState.denied += 1;
      skipped.push({ url: item.url, reason: policy.reason || 'robots' });
      continue;
    }

    const requiredDelay = Math.max(minDelayMs, policy.crawlDelayMs || 0);
    const waitMs = Math.max(0, lastRequestAt + requiredDelay - now());
    if (waitMs > 0) {
      if (waitMs >= deadline - now()) {
        truncated = true;
        break;
      }
      await delay(waitMs);
    }

    let response;
    try {
      response = await safeFetchImpl(item.url, {
        timeoutMs: Math.max(1000, Math.min(15_000, deadline - now())),
        maxBytes,
        userAgent,
        headers: { Accept: 'text/html,application/xhtml+xml' },
      });
    } catch (error) {
      lastRequestAt = now();
      if (error?.code === WEB_CODES.BLOCKED_IP || error?.code === WEB_CODES.BLOCKED_HOST) blockedRequests += 1;
      errors.push({
        url: item.url,
        code: error?.code || WEB_CODES.NETWORK,
        message: String(error?.message ?? error).slice(0, 200),
      });
      continue;
    }

    lastRequestAt = now();

    if (Number(response.status) === 429) {
      const retryAfter = Number(response.headers?.['retry-after']);
      errors.push({
        url: item.url,
        code: WEB_CODES.RATE_LIMITED,
        status: 429,
        retryAfterMs: Number.isFinite(retryAfter) ? retryAfter * 1000 : undefined,
      });
      truncated = true;
      break;
    }

    if (Number(response.status) >= 400) {
      errors.push({ url: item.url, code: WEB_CODES.HTTP, status: Number(response.status) });
      continue;
    }

    const type = contentTypeOf(response.headers);
    if (!isHtmlType(type)) {
      skipped.push({ url: item.url, reason: 'content-type', contentType: type || 'unknown' });
      continue;
    }

    let parsed;
    try {
      const html = decodeBuffer(response.body, response.headers?.['content-type']);
      parsed = parseHtmlImpl(html, {
        baseUrl: response.url || item.url,
        maxTextChars: 500,
        maxLinks: 150,
        maxHeadings: 10,
      });
    } catch (error) {
      errors.push({
        url: item.url,
        code: error?.code || WEB_CODES.PARSE,
        message: String(error?.message ?? error).slice(0, 200),
      });
      continue;
    }

    const page = {
      url: response.url || item.url,
      status: Number(response.status),
      title: parsed.title || '',
      description: parsed.description || '',
      depth: item.depth,
      linksCount: parsed.links.length,
      wordCount: parsed.wordCount,
    };
    pages.push(page);

    if (typeof onProgress === 'function') {
      try {
        await onProgress({ pages: pages.length, queued: queue.length, page });
      } catch {
        // A progress callback must never abort the crawl.
      }
    }

    if (item.depth >= maxDepth) continue;

    for (const link of parsed.links) {
      if (queue.length >= MAX_QUEUE) {
        truncated = true;
        break;
      }

      const normalized = normalizeUrl(link.url);
      if (!normalized || seen.has(normalized)) continue;

      let candidate;
      try {
        candidate = new URL(normalized);
      } catch {
        continue;
      }

      if (!allowedHosts.has(candidate.hostname.toLowerCase())) continue;
      if (effectivePort(candidate) !== startPort) continue;
      if (isSkippedPath(candidate.pathname)) {
        skipped.push({ url: normalized, reason: 'unsafe-path' });
        continue;
      }

      seen.add(normalized);
      queue.push({ url: normalized, depth: item.depth + 1 });
    }
  }

  if (queue.length > 0) truncated = true;

  if (logger && typeof logger.debug === 'function') {
    logger.debug(`Crawl finished: ${pages.length} page(s), ${errors.length} error(s), ${skipped.length} skipped.`);
  }

  return {
    startUrl,
    pages,
    skipped,
    errors,
    truncated,
    elapsedMs: now() - startedAt,
    maxDepth,
    maxPages,
    // Reported, not asserted: the command layer prints these numbers instead of
    // claiming an enforcement it cannot see.
    robots: { ...robotsState },
    blockedRequests,
  };
}

module.exports = {
  MAX_QUEUE,
  crawlSite,
  isSkippedPath,
  normalizeUrl,
};
