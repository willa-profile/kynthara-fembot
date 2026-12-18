'use strict';

const { stripHtml } = require('../web/htmlParser');
const { WebError, WEB_CODES } = require('../web/errors');

const WIKI_LANGS = new Set(['ru', 'en', 'de', 'fr', 'es', 'it', 'ja', 'uk', 'pl']);

function normalizeLang(lang) {
  const value = String(lang ?? '').trim().toLowerCase();
  return WIKI_LANGS.has(value) ? value : 'ru';
}

class WikipediaProvider {
  constructor({ http } = {}) {
    if (!http || typeof http.getJson !== 'function') {
      throw new TypeError('WikipediaProvider requires an HTTP JSON client.');
    }
    this.http = http;
  }

  async lookup(query, lang = 'ru', { signal = null } = {}) {
    const text = String(query ?? '').trim();
    if (text.length < 2) {
      throw new WebError(WEB_CODES.INVALID_INPUT, 'The search query is too short.');
    }

    const language = normalizeLang(lang);
    const searchUrl = `https://${language}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(text)}&srnamespace=0&srlimit=5&format=json&utf8=1`;
    const search = await this.http.getJson(searchUrl, { ttlMs: 5 * 60 * 1000, signal });

    const hits = Array.isArray(search?.query?.search) ? search.query.search : [];
    if (hits.length === 0) return null;

    const title = String(hits[0].title || '').trim();
    if (!title) return null;

    const pageTitle = title.replace(/ /g, '_');
    const summaryUrl = `https://${language}.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(pageTitle)}`;

    let summary = null;
    try {
      summary = await this.http.getJson(summaryUrl, { ttlMs: 10 * 60 * 1000, signal });
    } catch (error) {
      // A cancelled lookup is not a missing summary.
      if (error?.code === WEB_CODES.RATE_LIMITED || error?.code === WEB_CODES.ABORTED) throw error;
      summary = null;
    }

    const extract = String(summary?.extract || '').trim()
      || stripHtml(hits[0].snippet || '');

    if (!extract) return null;

    return {
      title: String(summary?.title || title).trim(),
      description: String(summary?.description || '').trim(),
      extract,
      type: String(summary?.type || 'page'),
      url: summary?.content_urls?.desktop?.page
        || `https://${language}.wikipedia.org/wiki/${encodeURIComponent(pageTitle)}`,
      thumbnail: summary?.thumbnail?.source || null,
      lang: language,
      alternatives: hits.slice(1, 4).map((hit) => String(hit.title || '')).filter(Boolean),
      source: 'Wikipedia',
      license: 'CC BY-SA',
    };
  }
}

/*
 * Evidence retrieval for Web Intelligence.
 *
 * `lookup()` above answers a chat command: one search, one summary, one line.
 * The methods below answer a different question - "what does this article
 * actually say about this query" - and they must stay bounded.
 *
 * Request count, exactly (this used to claim "three requests at most", which was
 * wrong - a section is two calls, not one, and nothing counted them):
 *
 *   search                                   1
 *   intro extract                            1
 *   section headings (prop=sections)         1
 *   section text, one per matched section    0..maxSections (≤2 by the slice)
 *
 * so up to 4 requests with `maxSections: 1`, which is what the retrieval pipeline
 * asks for, and up to 5 in the worst case this class allows. Each call is a
 * single HTTP request of its own; a redirect adds hops bounded by the client's
 * `maxRedirects`. The caller's `budget` (see `src/intelligence/index.js`) counts
 * every one of these calls and refuses the one that would exceed the retrieval
 * ceiling, so the number above is enforced rather than described.
 *
 * Every method accepts an `AbortSignal` and passes it to the client, so a
 * cancelled request stops after the call in flight and starts no new one.
 */

const MAX_EXTRACT_CHARS = 1400;
const MAX_SECTION_CHARS = 900;
const SECTION_TERM_LIMIT = 6;

/** Splits a query into lowercase comparison terms, dropping stop words. */
function queryTerms(text) {
  const stop = new Set(['что', 'как', 'кто', 'это', 'the', 'a', 'an', 'of', 'and', 'or', 'what', 'who', 'was', 'were', 'is', 'are', 'in', 'on', 'about', 'для', 'про', 'об', 'о']);
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]+/gu, ' ')
    .split(/\s+/)
    .filter((word) => word.length >= 3 && !stop.has(word))
    .slice(0, SECTION_TERM_LIMIT);
}

/**
 * Normalises a title for comparison: case, punctuation and spacing, so
 * `Mercury (planet)` and `mercury planet` compare equal. Unicode-aware, because
 * the titles this bot reads are not all ASCII.
 */
function normalizeTitle(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Titles that genuinely compete with the chosen article.
 *
 * The previous rule accepted every candidate with a non-empty title, which made
 * `ambiguous` mean "the search returned more than one row" - always true, and
 * useless to a reader who then sees three alternatives for an exact match.
 *
 * Ambiguity is a claim that the query does not single out one article. Two
 * observable facts establish it, and nothing else is invented:
 *
 *   1. the chosen title is not the query itself (no exact match), and
 *   2. at least one other candidate matches the query terms equally well.
 *
 * A candidate that shares fewer terms is not a competing interpretation, and when
 * no candidate shares a term at all (`best === 0`) there is no evidence of
 * competition either - the list stays empty instead of listing noise.
 *
 * @param {string} query the text the search was made with
 * @param {Array<{title: string, score?: number}>} candidates scored candidates
 * @param {string} [primaryTitle] the title that was chosen
 * @returns {string[]} competing titles, at most three
 */
function ambiguousTitles(query, candidates, primaryTitle = null) {
  const list = Array.isArray(candidates) ? candidates.filter(Boolean) : [];
  if (list.length <= 1) return [];

  const queryText = normalizeTitle(query);
  const terms = queryTerms(query);
  const primary = normalizeTitle(primaryTitle ?? list[0]?.title);
  if (!primary) return [];

  // No exact match on the chosen article: an exact one ends the question.
  if (primary === queryText) return [];

  const scored = list.map((candidate) => {
    const title = String(candidate?.title ?? '');
    const normalized = normalizeTitle(title);
    const given = typeof candidate?.score === 'number' && Number.isFinite(candidate.score)
      ? candidate.score
      : null;
    const score = given === null
      // A missing score is measured, not assumed: count the query terms the
      // title actually contains. An unmeasurable title scores 0, never a guess.
      ? terms.filter((term) => normalized.includes(term)).length
      : given;
    return { title, normalized, score };
  });

  const best = scored.reduce((max, entry) => Math.max(max, entry.score), 0);
  if (best <= 0) return [];
  if (scored.some((entry) => entry.normalized === queryText)) return [];

  const primaryScore = scored.find((entry) => entry.normalized === primary)?.score ?? best;
  return [...new Set(
    scored
      .filter((entry) => entry.normalized !== primary && entry.score === primaryScore)
      .map((entry) => entry.title.trim())
      .filter(Boolean),
  )].slice(0, 3);
}

function collapse(text, limit) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > limit ? `${value.slice(0, Math.max(0, limit - 1)).trimEnd()}…` : value;
}

class WikipediaEvidenceProvider {
  constructor({ http, now = Date.now, ttlMs = 10 * 60 * 1000 } = {}) {
    if (!http || typeof http.getJson !== 'function') {
      throw new TypeError('WikipediaEvidenceProvider requires an HTTP JSON client.');
    }
    this.http = http;
    this.now = typeof now === 'function' ? now : Date.now;
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
  }

  /** Titles only - used by the search chain and for ambiguity detection. */
  async search(query, { lang = 'ru', limit = 5, timeoutMs, signal = null, budget = null } = {}) {
    const text = String(query ?? '').trim();
    if (text.length < 2) return [];
    const language = normalizeLang(lang);
    const url = `https://${language}.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(text)}&srnamespace=0&srlimit=${Math.max(1, Math.min(10, limit))}&format=json&utf8=1`;
    budget?.take?.(url);
    const payload = await this.http.getJson(url, { ttlMs: 5 * 60 * 1000, timeoutMs, signal });
    const hits = Array.isArray(payload?.query?.search) ? payload.query.search : [];
    return hits.map((hit) => ({
      provider: 'wikipedia',
      lang: language,
      title: String(hit.title ?? '').trim(),
      snippet: collapse(stripHtml(hit.snippet ?? ''), 240),
      url: articleUrl(language, hit.title),
    })).filter((hit) => hit.title);
  }

  /**
   * Structured evidence for one query: canonical article, intro extract, and at
   * most one section whose heading matches the query terms. Returns null when
   * the article does not exist, `ambiguous` titles when several compete, and
   * never throws for a missing page - only transport errors propagate.
   */
  async evidence(query, { lang = 'ru', maxSections = 1, timeoutMs, signal = null, budget = null } = {}) {
    const text = String(query ?? '').trim();
    if (text.length < 2) return null;
    const language = normalizeLang(lang);
    const hits = await this.search(text, { lang: language, limit: 5, timeoutMs, signal, budget });
    if (hits.length === 0) return null;
    if (signal?.aborted) return null;

    const terms = queryTerms(text);
    const scored = hits.map((hit) => ({
      ...hit,
      score: terms.filter((term) => hit.title.toLowerCase().includes(term)).length,
    })).sort((a, b) => b.score - a.score);
    const primary = scored[0];

    const extractUrl = `https://${language}.wikipedia.org/w/api.php?action=query&prop=extracts&exintro=1&explaintext=1&redirects=1&format=json&utf8=1&titles=${encodeURIComponent(primary.title)}`;
    budget?.take?.(extractUrl);
    const extractPayload = await this.http.getJson(extractUrl, { ttlMs: this.ttlMs, timeoutMs, signal });
    const pages = extractPayload?.query?.pages ?? {};
    const page = Object.values(pages)[0];
    if (!page || page.missing !== undefined) return null;

    const redirect = Array.isArray(extractPayload?.query?.redirects) ? extractPayload.query.redirects[0] : null;
    const canonicalTitle = String(page.title || primary.title);
    const intro = collapse(page.extract ?? '', MAX_EXTRACT_CHARS);

    const sections = [];
    // A cancelled request does not start the section stage at all.
    if (maxSections > 0 && terms.length > 0 && !signal?.aborted) {
      try {
        const headings = await this.matchingSections(canonicalTitle, language, terms, timeoutMs, { signal, budget });
        for (const heading of headings.slice(0, Math.max(0, maxSections))) {
          if (signal?.aborted) break;
          const text = await this.sectionText(canonicalTitle, language, heading.index, timeoutMs, { signal, budget });
          if (text) sections.push({ title: heading.title, text: collapse(text, MAX_SECTION_CHARS) });
        }
      } catch (error) {
        // A section is a bonus; the intro is already evidence. Cancellation and
        // the request budget are not bonuses: they end the work here.
        if (error?.code === WEB_CODES.ABORTED || error?.code === WEB_CODES.REQUEST_BUDGET) throw error;
      }
    }

    return {
      provider: 'wikipedia',
      lang: language,
      query: text,
      title: canonicalTitle,
      redirectedFrom: redirect?.from ? String(redirect.from) : null,
      url: articleUrl(language, canonicalTitle),
      description: primary.snippet,
      extract: intro,
      sections,
      fetchedAt: new Date(this.now()).toISOString(),
      license: 'CC BY-SA',
      ambiguous: ambiguousTitles(text, scored, primary.title),
    };
  }

  async matchingSections(title, lang, terms, timeoutMs, { signal = null, budget = null } = {}) {
    const url = `https://${lang}.wikipedia.org/w/api.php?action=parse&prop=sections&format=json&utf8=1&page=${encodeURIComponent(title)}`;
    budget?.take?.(url);
    const payload = await this.http.getJson(url, { ttlMs: this.ttlMs, timeoutMs, signal });
    const sections = Array.isArray(payload?.parse?.sections) ? payload.parse.sections : [];
    return sections
      .filter((section) => String(section.line ?? '').trim())
      .map((section) => ({
        index: String(section.index),
        title: stripHtml(section.line ?? '').trim(),
        score: terms.filter((term) => String(section.line ?? '').toLowerCase().includes(term)).length,
      }))
      .filter((section) => section.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 2);
  }

  async sectionText(title, lang, index, timeoutMs, { signal = null, budget = null } = {}) {
    const url = `https://${lang}.wikipedia.org/w/api.php?action=parse&prop=text&format=json&utf8=1&section=${encodeURIComponent(index)}&page=${encodeURIComponent(title)}`;
    budget?.take?.(url);
    const payload = await this.http.getJson(url, { ttlMs: this.ttlMs, timeoutMs, signal });
    const html = payload?.parse?.text?.['*'] ?? '';
    return collapse(stripHtml(html), MAX_SECTION_CHARS);
  }
}

function articleUrl(lang, title) {
  return `https://${lang}.wikipedia.org/wiki/${encodeURIComponent(String(title ?? '').replace(/ /g, '_'))}`;
}

module.exports = {
  WIKI_LANGS,
  WikipediaEvidenceProvider,
  WikipediaProvider,
  ambiguousTitles,
  articleUrl,
  normalizeLang,
  normalizeTitle,
  queryTerms,
};
