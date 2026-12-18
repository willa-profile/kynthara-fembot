'use strict';

/*
 * Web Intelligence - selective external retrieval, one generation, no extra model.
 *
 * Flow:
 *
 *   message -> QueryRouter -> (Wikipedia | web search) -> PageExtractor
 *           -> SourceValidator -> ResultRanker -> EvidenceContextBuilder
 *           -> the existing ReplyEngine prompt -> Ollama -> AEGIS -> Discord
 *
 * The subsystem never answers a question itself, never calls a model, and never
 * overrides a policy decision. It either contributes a small, delimited block of
 * quoted sources to the one generation that was already going to happen, or it
 * contributes nothing at all.
 *
 * Every network read goes through the SSRF-safe fetcher used by /web and /wiki,
 * so the protections from PR #24/#28 apply unchanged.
 */

const { WikipediaEvidenceProvider } = require('../apis/wikipedia');
const { TtlCache, cloneValue } = require('../utils/cache');
const { WEB_CODES, WebError } = require('../web/errors');
const { buildEvidenceContext } = require('./evidence');
const { extractPage } = require('./pageExtractor');
const { isPrivateQuery, routeQuery, buildQuery } = require('./queryRouter');
const { rankSources } = require('./resultRanker');
const {
  createDuckDuckGoProvider,
  createSearxProvider,
  createWikipediaSearchProvider,
  searchChain,
} = require('./searchProviders');
const { sanitizeTitle, screenText, validateUrl } = require('./sourceValidator');
const { safeFetch } = require('../web/safeFetch');

// How many requests the Wikipedia evidence path can make for one query with
// `maxSections: 1`: search, intro extract, section list, one section text.
const WIKIPEDIA_REQUESTS = 4;

const DEFAULT_LIMITS = Object.freeze({
  maxResults: 4,
  maxPages: 3,
  // Hard ceiling on the logical requests one retrieval may start. The default
  // covers the worst case of the pipeline below and nothing more:
  //   Wikipedia (4) + one request per search provider + maxPages page reads,
  //   because the wiki route can fall through to the web route.
  maxRequests: 10,
  timeoutMs: 12_000,
  pageTimeoutMs: 6_000,
  maxChars: 1800,
  perSourceChars: 700,
  maxSources: 3,
  cacheTtlMs: 10 * 60 * 1000,
  cacheEntries: 200,
});

function normalizeKey(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * Counts the HTTP requests one retrieval starts, and refuses the one that would
 * go over the ceiling.
 *
 * Why a counter at all: the pipeline's bound used to be described ("3 pages")
 * rather than enforced. One query can reach a Wikipedia search, an extract, a
 * section list, a section text, three search providers and three page reads -
 * and a cancelled request made it worse, because the work continued with nobody
 * reading the result. The counter makes the ceiling a fact: each stage asks
 * before it sends, and the stage that would exceed the limit is refused with a
 * typed error instead of quietly adding load.
 *
 * It counts logical requests (one per call), not TCP hops: a redirect inside one
 * call is bounded by that call's own `maxRedirects`.
 */
class RequestBudget {
  constructor(limit) {
    this.limit = Math.max(1, Math.floor(Number(limit) || 1));
    this.used = 0;
  }

  get remaining() {
    return Math.max(0, this.limit - this.used);
  }

  take(label = '') {
    if (this.used >= this.limit) {
      throw new WebError(WEB_CODES.REQUEST_BUDGET, 'The retrieval request budget is exhausted.', {
        details: { limit: this.limit, label: String(label).slice(0, 120) },
      });
    }
    this.used += 1;
    return this.used;
  }
}

class WebIntelligence {
  constructor({
    settings = {},
    tools = null,
    logger = null,
    now = Date.now,
    fetchImpl = null,
    wikipedia = null,
    providers = null,
    limits = {},
  } = {}) {
    this.settings = settings;
    this.logger = logger;
    this.now = typeof now === 'function' ? now : Date.now;
    this.enabled = settings.webIntelEnabled !== false;
    this.mode = String(settings.webIntelMode ?? 'auto').toLowerCase();
    this.limits = {
      ...DEFAULT_LIMITS,
      maxResults: Math.max(1, Math.min(4, Number(settings.webIntelMaxResults) || DEFAULT_LIMITS.maxResults)),
      maxPages: Math.max(0, Math.min(3, Number(settings.webIntelMaxPages ?? DEFAULT_LIMITS.maxPages))),
      timeoutMs: Math.max(2000, Math.min(30_000, Number(settings.webIntelTimeoutMs) || DEFAULT_LIMITS.timeoutMs)),
      maxChars: Math.max(400, Math.min(4000, Number(settings.webIntelMaxChars) || DEFAULT_LIMITS.maxChars)),
      cacheTtlMs: Math.max(60_000, Math.min(3_600_000, Number(settings.webIntelCacheTtlMs) || DEFAULT_LIMITS.cacheTtlMs)),
      ...limits,
    };

    this.fetchImpl = fetchImpl || tools?.safeFetch || safeFetch;
    this.userAgent = tools?.userAgent || 'FemBot/1.0';
    this.http = tools?.http ?? null;

    this.wikipedia = wikipedia ?? (this.http
      ? new WikipediaEvidenceProvider({ http: this.http, now: this.now, ttlMs: this.limits.cacheTtlMs })
      : null);

    const configured = providers ?? this.buildProviders();
    this.providers = configured.filter(Boolean);
    this.searchProviders = this.providers.filter((provider) => provider.id !== 'wikipedia-evidence');

    // `isolate`: a cached retrieval is shared between callers, so every read
    // gets its own copy. Without it, one consumer editing `sources` would change
    // the answer the next identical query receives from the cache.
    this.cache = new TtlCache({
      ttlMs: this.limits.cacheTtlMs,
      maxEntries: DEFAULT_LIMITS.cacheEntries,
      now: this.now,
      isolate: true,
    });
    this.inFlight = new Map();
    this.stats = { queries: 0, cacheHits: 0, wiki: 0, web: 0, failures: 0, injectedPages: 0 };
  }

  buildProviders() {
    const providers = [];
    const searxUrl = String(this.settings.webIntelSearxUrl ?? '').trim();
    if (searxUrl) {
      try {
        providers.push(createSearxProvider({ baseUrl: searxUrl, fetchImpl: this.fetchImpl, userAgent: this.userAgent }));
      } catch (error) {
        this.logger?.warn?.(`WEB_INTEL_SEARX_URL is unusable; SearX stays off (${String(error?.message ?? error).slice(0, 120)}).`);
      }
    }
    providers.push(createDuckDuckGoProvider({ fetchImpl: this.fetchImpl, userAgent: this.userAgent }));
    if (this.wikipedia) providers.push(createWikipediaSearchProvider({ wikipedia: this.wikipedia }));
    return providers;
  }

  /** Routing without retrieval - cheap enough to call on every message. */
  route({ text = '', analysis = null, intent = null, route = null, localSources = 0, continuation = false } = {}) {
    if (!this.enabled) return { mode: 'none', reason: 'disabled', query: '', lang: 'ru', explicit: false };
    return routeQuery({
      text,
      analysis,
      intent,
      route,
      localSources,
      continuation,
      mode: this.mode,
    });
  }

  /**
   * Runs retrieval for one routed query.
   *
   * @returns {Promise<{ok: boolean, mode: string, block: string, citations: Array,
   *   sources: Array, chars: number, cache: string, reason: string, timings: object,
   *   failures: Array}>}
   */
  async retrieve({
    query = '',
    mode = 'web',
    lang = 'ru',
    signal = null,
    privateQuery = false,
    reason = '',
  } = {}) {
    const empty = (extra = {}) => ({
      ok: false,
      mode,
      block: '',
      citations: [],
      sources: [],
      chars: 0,
      cache: 'none',
      reason,
      timings: {},
      failures: [],
      ...extra,
    });

    if (!this.enabled || mode === 'none') return empty({ reason: reason || 'disabled' });
    // Checked before the cache lookup as well: a cancelled turn must not even
    // read an answer it will never deliver.
    if (signal?.aborted) return empty({ reason: 'aborted' });
    const text = String(query ?? '').trim();
    if (text.length < 2) return empty({ reason: 'empty-query' });

    // Defence in depth. `routeQuery` already refuses private material, and this
    // method takes a derived query rather than the message, but it is public:
    // a future caller, a command or a test double can reach it directly. The
    // rule is the same one routing uses, and it is applied before the cache (a
    // private answer must not be stored or served), before in-flight sharing and
    // before any provider is asked. The caller still gets a local answer; what
    // it does not get is the request leaving the machine.
    if (isPrivateQuery(text)) return empty({ reason: 'private-context' });

    const key = `${mode}:${lang}:${normalizeKey(text)}`;
    // Only public, derived queries reach this point (the router refuses private
    // material), so a shared cache cannot leak one person's content to another.
    if (!privateQuery) {
      const cached = this.cache.get(key);
      if (cached) {
        this.stats.cacheHits += 1;
        return { ...cached, cache: 'hit' };
      }
      const running = this.inFlight.get(key);
      // Duplicate suppression, not a second fetch - and a copy, so two waiters
      // on the same promise cannot see each other's edits. Only callers that
      // share the very same cancellation token join the same task: a task is
      // cancelled through its creator's signal, and a second caller must never
      // inherit that cancellation (or cancel the first caller's work).
      if (running && running.signal === signal) return running.task.then((result) => cloneValue(result));
    }

    this.stats.queries += 1;
    const task = this.runRetrieval({ text, mode, lang, signal }).then((result) => {
      if (result.ok && !privateQuery && !signal?.aborted) this.cache.set(key, result, this.limits.cacheTtlMs);
      return result;
    });

    if (!privateQuery) {
      this.inFlight.set(key, { task, signal });
      // Removed whichever way the task settles; a rejected task must not leave
      // an unhandled rejection behind either.
      const cleanup = () => { if (this.inFlight.get(key)?.task === task) this.inFlight.delete(key); };
      task.then(cleanup, cleanup);
    }
    return task;
  }

  async runRetrieval({ text, mode, lang, signal }) {
    const started = this.now();
    const deadline = started + this.limits.timeoutMs;
    const timings = {};
    // One counter per retrieval: every stage that can reach the network takes
    // from it, so the ceiling covers search, extraction and the Wikipedia calls
    // together rather than each stage separately.
    const budget = new RequestBudget(this.limits.maxRequests);
    timings.requests = 0;
    const budgetedFetch = (url, options = {}) => {
      budget.take(url);
      return this.fetchImpl(url, options);
    };
    const aborted = () => ({
      ok: false, mode, block: '', citations: [], sources: [], chars: 0, cache: 'none',
      reason: 'aborted', timings, failures: [], requests: budget.used,
    });

    try {
      if (signal?.aborted) return aborted();

      if (mode === 'wiki') {
        const wikiStarted = this.now();
        const wiki = await this.collectWikipedia({ text, lang, deadline, signal, budget });
        timings.wikipedia = this.now() - wikiStarted;
        if (signal?.aborted) return aborted();
        if (wiki) {
          timings.total = this.now() - started;
          timings.requests = budget.used;
          this.stats.wiki += 1;
          return this.fromSources({ sources: [wiki], text, lang, mode, reason: 'wikipedia', timings, failures: [] });
        }
        // No article: fall through to the general web rather than answering an
        // encyclopedic question with nothing.
      }

      // Between stages: a cancellation here means no search request is sent.
      if (signal?.aborted) return aborted();

      const searchStarted = this.now();
      const chain = await searchChain(this.searchProviders, text, {
        limit: this.limits.maxResults,
        lang,
        signal,
        logger: this.logger,
        fetchImpl: budgetedFetch,
        budget,
      });
      timings.search = this.now() - searchStarted;
      if (signal?.aborted || chain.aborted) return aborted();

      if (chain.results.length === 0) {
        this.stats.failures += 1;
        timings.total = this.now() - started;
        return {
          ok: false, mode, block: '', citations: [], sources: [], chars: 0, cache: 'none',
          reason: chain.failures.length ? 'search-failed' : 'no-results',
          timings, failures: chain.failures,
        };
      }

      const fetched = await this.collectPages({
        results: chain.results,
        deadline,
        signal,
        lang,
        timings,
        budget,
      });

      timings.total = this.now() - started;
      timings.requests = budget.used;
      if (signal?.aborted) return aborted();
      if (fetched.length === 0) {
        this.stats.failures += 1;
        return {
          ok: false, mode, block: '', citations: [], sources: [], chars: 0, cache: 'none',
          reason: 'pages-unreadable', timings, failures: chain.failures,
        };
      }
      this.stats.web += 1;
      return this.fromSources({
        sources: fetched,
        text,
        lang,
        mode,
        reason: chain.provider ? `search:${chain.provider}` : 'search',
        timings,
        failures: chain.failures,
        partial: fetched.length < chain.results.length,
      });
    } catch (error) {
      timings.total = this.now() - started;
      timings.requests = budget.used;
      // A cancelled retrieval is not a failure of the subsystem: it is the
      // caller changing their mind, and it is counted as neither.
      if (error?.code === WEB_CODES.ABORTED || signal?.aborted) {
        return {
          ok: false, mode, block: '', citations: [], sources: [], chars: 0, cache: 'none',
          reason: 'aborted', timings, failures: [],
        };
      }
      this.stats.failures += 1;
      return {
        ok: false, mode, block: '', citations: [], sources: [], chars: 0, cache: 'none',
        reason: String(error?.code ?? error?.message ?? 'retrieval-failed').toLowerCase().slice(0, 120),
        timings, failures: [],
      };
    }
  }

  async collectWikipedia({ text, lang, deadline, signal, budget = null }) {
    if (!this.wikipedia) return null;
    if (signal?.aborted || this.now() >= deadline) return null;
    const remaining = Math.max(1500, Math.min(this.limits.timeoutMs, deadline - this.now()));
    const evidence = await this.wikipedia.evidence(text, {
      lang,
      maxSections: 1,
      timeoutMs: remaining,
      signal,
      budget,
    });
    if (!evidence) return null;
    // A cancelled request stops here: the sections are not screened, and the
    // web fallback is not started.
    if (signal?.aborted) return null;
    const allowed = validateUrl(evidence.url);
    if (!allowed.ok) return null;
    const screened = screenText(evidence.extract ?? '', { maxChars: this.limits.perSourceChars });
    // Sections are page text too: they go through the same screen before they
    // can be quoted, so an edit on Wikipedia cannot inject an instruction.
    const sections = (evidence.sections ?? []).map((section) => {
      const cleaned = screenText(section.text ?? '', { maxChars: this.limits.perSourceChars });
      screened.injections += cleaned.injections;
      screened.flagged.push(...cleaned.flagged);
      return { title: sanitizeTitle(section.title), text: cleaned.text };
    });
    return {
      provider: 'wikipedia',
      lang: evidence.lang,
      title: sanitizeTitle(evidence.title),
      url: allowed.url,
      text: screened.text,
      snippet: evidence.description,
      sections,
      fetchedAt: evidence.fetchedAt,
      publishedTime: '',
      ambiguous: evidence.ambiguous ?? [],
      redirectedFrom: evidence.redirectedFrom ?? null,
      sourceClass: 'encyclopedic',
      rank: 0,
      injections: screened.injections,
    };
  }

  async collectPages({ results, deadline, signal, lang, timings, budget = null }) {
    const maxPages = this.limits.maxPages;
    const candidates = [];
    if (signal?.aborted) return [];
    for (const result of results) {
      if (candidates.length >= maxPages) break;
      const checked = validateUrl(result.url);
      if (!checked.ok) {
        timings.rejectedUrls = (timings.rejectedUrls ?? 0) + 1;
        continue;
      }
      candidates.push({ ...result, url: checked.url });
    }
    if (candidates.length === 0) return [];

    const extractionStarted = this.now();
    // The same counter the search stage used: extraction is the stage that made
    // the old "3 pages" note wrong, because each page is a request of its own.
    const fetchOnce = (url, options = {}) => {
      budget?.take?.(url);
      return this.fetchImpl(url, options);
    };

    const fetches = candidates.map((candidate) => {
      if (signal?.aborted) return Promise.resolve(null);
      const remaining = Math.max(1200, Math.min(this.limits.pageTimeoutMs, deadline - this.now()));
      return extractPage(candidate.url, {
        fetchImpl: fetchOnce,
        userAgent: this.userAgent,
        timeoutMs: remaining,
        maxChars: this.limits.perSourceChars + 300,
        signal,
        now: this.now,
      }).then((page) => (page ? { candidate, page } : null)).catch((error) => {
        // A cancellation or an exhausted budget is not "this page was
        // unreadable": both end the stage instead of degrading to snippets.
        if (error?.code === WEB_CODES.ABORTED || error?.code === WEB_CODES.REQUEST_BUDGET) throw error;
        return null;
      });
    });

    const settled = await Promise.all(fetches);
    timings.extraction = this.now() - extractionStarted;
    if (signal?.aborted) return [];

    const pages = [];
    for (const entry of settled) {
      if (!entry) continue;
      const { candidate, page } = entry;
      const screened = screenText(page.text, { maxChars: this.limits.perSourceChars });
      if (screened.injections > 0) this.stats.injectedPages += 1;
      pages.push({
        provider: candidate.provider === 'wikipedia' ? 'wikipedia' : 'page',
        lang: lang === 'en' ? 'en' : 'ru',
        title: sanitizeTitle(page.title || candidate.title),
        url: page.canonical || candidate.url,
        text: screened.text,
        snippet: candidate.snippet,
        publishedTime: page.publishedTime,
        siteName: page.siteName,
        fetchedAt: page.fetchedAt,
        rank: candidate.rank ?? 0,
        sourceClass: undefined,
        injections: screened.injections,
      });
    }

    // A page that could not be read still contributes its snippet - labelled as
    // a snippet by the ranker's class, never presented as the document itself.
    if (pages.length === 0) {
      for (const candidate of candidates.slice(0, this.limits.maxPages)) {
        const screened = screenText(candidate.snippet ?? '', { maxChars: 320 });
        if (!screened.text) continue;
        pages.push({
          provider: 'page',
          lang: lang === 'en' ? 'en' : 'ru',
          title: sanitizeTitle(candidate.title),
          url: candidate.url,
          text: screened.text,
          snippet: '',
          snippetsOnly: true,
          publishedTime: '',
          fetchedAt: new Date(this.now()).toISOString(),
          rank: candidate.rank ?? 0,
          injections: screened.injections,
        });
      }
    }
    return pages;
  }

  fromSources({ sources, text, lang, mode, reason, timings, failures, partial = false }) {
    const ranked = rankSources(sources, { query: text, now: this.now(), maxSources: this.limits.maxSources });
    const evidence = buildEvidenceContext({
      sources: ranked.sources,
      lang,
      maxChars: this.limits.maxChars,
      perSourceChars: this.limits.perSourceChars,
      disagreement: ranked.disagreement,
    });
    return {
      ok: evidence.block.length > 0,
      mode,
      block: evidence.block,
      citations: evidence.citations,
      sources: ranked.sources.map((source) => ({
        title: source.title,
        url: source.url,
        provider: source.provider,
        lang: source.lang,
        sourceClass: source.sourceClass,
        score: source.score,
        signals: source.signals,
        fetchedAt: source.fetchedAt,
      })),
      chars: evidence.chars,
      cache: 'miss',
      reason,
      timings,
      failures,
      disagreement: ranked.disagreement,
      partial,
    };
  }

  /** For logs, tests and documentation. */
  describe() {
    return {
      enabled: this.enabled,
      mode: this.mode,
      providers: this.searchProviders.map((provider) => provider.id),
      limits: { ...this.limits },
      // The enforced ceiling and what the pipeline can actually spend with the
      // current configuration (Wikipedia + one call per search provider + pages).
      maxRequests: this.limits.maxRequests,
      worstCaseRequests: WIKIPEDIA_REQUESTS + this.searchProviders.length + this.limits.maxPages,
      cacheEntries: this.cache.entries?.size ?? 0,
      stats: { ...this.stats },
    };
  }
}

function createWebIntelligence(options = {}) {
  return new WebIntelligence(options);
}

module.exports = {
  DEFAULT_LIMITS,
  RequestBudget,
  WebIntelligence,
  buildQuery,
  createWebIntelligence,
};
