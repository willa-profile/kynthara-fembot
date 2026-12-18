'use strict';

/*
 * SearchProvider - one interface, several implementations.
 *
 * Every provider takes a query and returns ranked links only:
 *   { title, url, snippet, provider, rank }
 *
 * Fetching and reading the pages is the caller's job (PageExtractor), so a
 * provider cannot smuggle content into the answer, and a new provider is a
 * single object, not a new pipeline.
 *
 * Implementations, in the order Web Intelligence tries them:
 *   1. searx     - a self-hosted SearXNG instance (WEB_INTEL_SEARX_URL). No key,
 *                  no account, no rate limit that a public instance imposes on
 *                  strangers. Off unless configured.
 *   2. duckduckgo - the public HTML endpoint. No key, no account. It is parsed
 *                  from HTML, which is why it is not the only method.
 *   3. wikipedia - MediaWiki search. Always available, encyclopedic only.
 *
 * No provider here requires an API key, a card, or a cloud account.
 */

const cheerio = require('cheerio');

/** Removes tracking parameters that carry no meaning for a citation. */
const TRACKING_PARAMS = /^(?:utm_[a-z]+|fbclid|gclid|yclid|mc_cid|mc_eid|igshid|ref_src|ref_url|spm|_hsenc|_hsmi|vero_id)$/i;

function cleanUrl(raw, base) {
  try {
    const url = new URL(String(raw ?? ''), base);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    for (const key of [...url.searchParams.keys()]) {
      if (TRACKING_PARAMS.test(key)) url.searchParams.delete(key);
    }
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

/** DuckDuckGo wraps outbound links in /l/?uddg=<target>. */
function unwrapDuckDuckGo(href) {
  try {
    const url = new URL(String(href ?? ''), 'https://duckduckgo.com');
    const target = url.searchParams.get('uddg');
    if (target) return target;
    return url.toString();
  } catch {
    return null;
  }
}

function collapse(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, Math.max(0, limit - 1)).trimEnd()}…` : value;
}

/**
 * Public DuckDuckGo HTML endpoint.
 *
 * The endpoint is a search page intended for browsers, not an API: it can start
 * answering with a challenge page, and then the parser simply finds no results.
 * That is treated as an empty result set, never as an error to retry against.
 */
function createDuckDuckGoProvider({
  fetchImpl,
  userAgent = 'FemBot/1.0',
  timeoutMs = 6000,
  maxBytes = 750_000,
  endpoint = 'https://html.duckduckgo.com/html/',
} = {}) {
  if (typeof fetchImpl !== 'function') throw new TypeError('DuckDuckGoProvider requires fetchImpl.');

  return {
    id: 'duckduckgo',
    requiresKey: false,
    async search(query, { limit = 4, signal = null, fetchImpl: perCallFetch = null } = {}) {
      const text = String(query ?? '').trim();
      if (!text) return [];
      const url = `${endpoint}?q=${encodeURIComponent(text)}&kl=${'wt-wt'}`;
      // A caller may hand over a wrapped transport for this one retrieval (the
      // request budget lives there); the configured one is the default.
      const fetchOnce = perCallFetch || fetchImpl;
      const response = await fetchOnce(url, {
        timeoutMs,
        maxBytes,
        signal,
        userAgent,
        headers: {
          Accept: 'text/html,application/xhtml+xml',
          'Accept-Language': 'ru,en;q=0.8',
        },
      });
      const status = Number(response?.status) || 0;
      if (status !== 200) return [];
      const body = Buffer.isBuffer(response?.body)
        ? response.body.toString('utf8')
        : String(response?.body ?? '');
      if (!body.trim()) return [];

      const $ = cheerio.load(body);
      const results = [];
      const seen = new Set();
      $('.result, .web-result').each((_, element) => {
        if (results.length >= limit) return;
        const node = $(element);
        const anchor = node.find('.result__a').first();
        const href = unwrapDuckDuckGo(anchor.attr('href'));
        const link = cleanUrl(href);
        if (!link || seen.has(link)) return;
        seen.add(link);
        results.push({
          provider: 'duckduckgo',
          title: collapse(anchor.text(), 160) || link,
          url: link,
          snippet: collapse(node.find('.result__snippet').first().text(), 320),
          rank: results.length,
        });
      });
      return results;
    },
  };
}

/**
 * Self-hosted SearXNG (`/search?format=json`). Optional: configured by URL only.
 * Public instances are not used by default because most of them rate-limit or
 * block automated clients, and a shared instance should be an explicit choice.
 */
function createSearxProvider({
  baseUrl,
  fetchImpl,
  userAgent = 'FemBot/1.0',
  timeoutMs = 6000,
} = {}) {
  const origin = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!origin) throw new TypeError('SearxProvider requires baseUrl.');
  if (typeof fetchImpl !== 'function') throw new TypeError('SearxProvider requires fetchImpl.');

  return {
    id: 'searx',
    requiresKey: false,
    async search(query, { limit = 4, lang = 'ru', signal = null, fetchImpl: perCallFetch = null } = {}) {
      const text = String(query ?? '').trim();
      if (!text) return [];
      const url = `${origin}/search?q=${encodeURIComponent(text)}&format=json&language=${encodeURIComponent(lang)}&safesearch=1`;
      const fetchOnce = perCallFetch || fetchImpl;
      const response = await fetchOnce(url, {
        timeoutMs,
        maxBytes: 500_000,
        signal,
        userAgent,
        headers: { Accept: 'application/json' },
      });
      if ((Number(response?.status) || 0) !== 200) return [];
      const body = Buffer.isBuffer(response?.body)
        ? response.body.toString('utf8')
        : String(response?.body ?? '');
      let payload = null;
      try {
        payload = JSON.parse(body);
      } catch {
        return [];
      }
      const items = Array.isArray(payload?.results) ? payload.results : [];
      const results = [];
      const seen = new Set();
      for (const item of items) {
        if (results.length >= limit) break;
        const link = cleanUrl(item?.url);
        if (!link || seen.has(link)) continue;
        seen.add(link);
        results.push({
          provider: 'searx',
          title: collapse(item?.title, 160) || link,
          url: link,
          snippet: collapse(item?.content, 320),
          rank: results.length,
        });
      }
      return results;
    },
  };
}

/** Wikipedia search as a fallback provider: links only, same as the others. */
function createWikipediaSearchProvider({ wikipedia } = {}) {
  if (!wikipedia || typeof wikipedia.search !== 'function') {
    throw new TypeError('WikipediaSearchProvider requires a Wikipedia evidence provider.');
  }
  return {
    id: 'wikipedia',
    requiresKey: false,
    async search(query, { limit = 4, lang = 'ru', signal = null, budget = null } = {}) {
      const hits = await wikipedia.search(query, { lang, limit, signal, budget });
      return hits.map((hit, index) => ({
        provider: 'wikipedia',
        title: hit.title,
        url: hit.url,
        snippet: hit.snippet,
        rank: index,
        encyclopedic: true,
      }));
    },
  };
}

/**
 * Runs providers in order and stops at the first non-empty answer.
 *
 * One provider failing (timeout, network error, challenge page) must not take
 * the whole retrieval down: the next one is tried, and the failure is reported
 * instead of being hidden.
 */
async function searchChain(providers, query, options = {}) {
  const { limit = 4, lang = 'ru', signal = null, logger = null } = options;
  const failures = [];
  for (const provider of providers) {
    if (!provider) continue;
    if (signal?.aborted) return { results: [], failures, provider: null, aborted: true };
    try {
      const results = await provider.search(query, { ...options, limit, lang });
      if (signal?.aborted) return { results: [], failures, provider: null, aborted: true };
      if (Array.isArray(results) && results.length > 0) {
        return { results: results.slice(0, limit), failures, provider: provider.id };
      }
    } catch (error) {
      // A cancelled request and an exhausted budget are not "this provider is
      // broken": neither is recorded as a provider failure, and neither is
      // retried against the next provider.
      if (error?.code === 'WEB_ABORTED') return { results: [], failures, provider: null, aborted: true };
      if (error?.code === 'WEB_REQUEST_BUDGET') throw error;
      failures.push({ provider: provider.id, reason: String(error?.code ?? error?.message ?? error).slice(0, 120) });
      logger?.debug?.(`Search provider ${provider.id} failed: ${String(error?.message ?? error).slice(0, 200)}`);
    }
  }
  return { results: [], failures, provider: null };
}

module.exports = {
  TRACKING_PARAMS,
  cleanUrl,
  createDuckDuckGoProvider,
  createSearxProvider,
  createWikipediaSearchProvider,
  searchChain,
  unwrapDuckDuckGo,
};
