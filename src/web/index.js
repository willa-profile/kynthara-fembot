'use strict';

const { TtlCache } = require('../utils/cache');
const { crawlSite } = require('./crawler');
const { decodeBuffer, parseHtml, stripHtml } = require('./htmlParser');
const { parseFeed } = require('./feedParser');
const { RobotsPolicy } = require('./robots');
const { DEFAULT_USER_AGENT, safeFetch } = require('./safeFetch');
const { buildUserAgent, createJsonClient } = require('../apis/httpJson');
const { WikipediaProvider } = require('../apis/wikipedia');
const { OpenMeteoProvider } = require('../apis/openMeteo');
const { JikanProvider } = require('../apis/jikan');
const { KitsuProvider } = require('../apis/kitsu');
const { FallbackAnimeProvider } = require('../apis/anime');
const { DictionaryProvider } = require('../apis/dictionary');

const ROBOTS_TIMEOUT_MS = 5_000;
const ROBOTS_MAX_BYTES = 512_000;

/**
 * Builds the shared web/API toolkit used by /web, /wiki, /weather, /anime and
 * /define. Every outgoing request goes through the SSRF-safe fetcher, and the
 * crawler additionally consults robots.txt before every page.
 */
function createWebTools({
  settings = {},
  logger = null,
  fetchImpl = safeFetch,
  now = Date.now,
} = {}) {
  // `isolate`: adapters and commands read these payloads, and a cached object
  // handed to two of them is one in-place edit away from changing both.
  const cache = new TtlCache({ ttlMs: 5 * 60 * 1000, maxEntries: 300, now, isolate: true });
  const userAgent = buildUserAgent(settings) || DEFAULT_USER_AGENT;

  const http = createJsonClient({
    userAgent,
    timeoutMs: settings.webFetchTimeoutMs,
    maxBytes: settings.webFetchMaxBytes,
    cache,
    fetchImpl,
    logger,
    now,
  });

  const robots = new RobotsPolicy({
    userAgentToken: userAgent,
    now,
    fetchRobots: async (origin) => {
      const response = await fetchImpl(`${origin}/robots.txt`, {
        timeoutMs: Math.min(ROBOTS_TIMEOUT_MS, settings.webFetchTimeoutMs || ROBOTS_TIMEOUT_MS),
        maxBytes: ROBOTS_MAX_BYTES,
        userAgent,
        headers: { Accept: 'text/plain, */*;q=0.5' },
      });

      return {
        status: Number(response?.status) || 0,
        headers: response?.headers || {},
        text: decodeBuffer(response?.body ?? Buffer.alloc(0), response?.headers?.['content-type']),
      };
    },
  });

  async function crawl(options = {}) {
    return crawlSite({
      ...options,
      userAgent: options.userAgent || userAgent,
      safeFetchImpl: options.safeFetchImpl || fetchImpl,
      robots: options.robots === undefined ? robots : options.robots,
      now,
      logger,
    });
  }

  return {
    cache,
    // True when every request really goes through the SSRF-safe fetcher. The
    // command layer reads this instead of promising a protection it may not have.
    ssrfGuarded: fetchImpl === safeFetch,
    crawlSite: crawl,
    decodeBuffer,
    http,
    parseFeed,
    parseHtml,
    robots,
    safeFetch: fetchImpl,
    stripHtml,
    userAgent,
    providers: {
      wikipedia: new WikipediaProvider({ http }),
      openMeteo: new OpenMeteoProvider({ http }),
      jikan: new JikanProvider({ http }),
      anime: new FallbackAnimeProvider(
        [new JikanProvider({ http }), new KitsuProvider({ http })],
        { logger },
      ),
      dictionary: new DictionaryProvider({ http }),
    },
  };
}

module.exports = {
  createWebTools,
};
