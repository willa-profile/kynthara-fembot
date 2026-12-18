'use strict';

const { WebError, WEB_CODES } = require('../web/errors');
const { optionalInteger, optionalNumber } = require('./numbers');
const { BLOCKED_GENRES, hasBlockedGenre, isFlaggedNsfw } = require('./sfw');

const SAFE_RATINGS = [/^G\b/i, /^PG\b/i, /^PG-13\b/i];

/**
 * Jikan's own SFW decision, made from every signal the payload carries.
 *
 * `/anime?sfw=true` already filters on the server, but the answer is not trusted
 * on its own: an entry is shown only when no signal contradicts it. `nsfw` is
 * checked first because it is the provider's explicit statement, and it wins
 * even when the rating field is missing or empty.
 */
function isSfwItem(item) {
  if (!item || typeof item !== 'object') return false;

  if (isFlaggedNsfw(item.nsfw)) return false;

  const rating = String(item.rating || '').trim();
  // An unrecognised rating is a refusal, not a pass: only the three allowlisted
  // prefixes above are accepted.
  if (rating && !SAFE_RATINGS.some((pattern) => pattern.test(rating))) return false;

  if (hasBlockedGenre(item.genres, item.explicit_genres, item.themes)) return false;

  return true;
}

class JikanProvider {
  constructor({ http, timeoutMs = 6000 } = {}) {
    if (!http || typeof http.getJson !== 'function') {
      throw new TypeError('JikanProvider requires an HTTP JSON client.');
    }
    this.http = http;
    this.timeoutMs = timeoutMs;
  }

  async search(query, type = 'anime', { signal = null } = {}) {
    const text = String(query ?? '').trim();
    if (text.length < 2) {
      throw new WebError(WEB_CODES.INVALID_INPUT, 'The search query is too short.');
    }

    const kind = String(type).toLowerCase() === 'manga' ? 'manga' : 'anime';
    const url = `https://api.jikan.moe/v4/${kind}?q=${encodeURIComponent(text)}&limit=10&sfw=true&order_by=score&sort=desc`;
    const data = await this.http.getJson(url, {
      ttlMs: 5 * 60 * 1000,
      retries: 1,
      timeoutMs: this.timeoutMs,
      signal,
    });

    const entries = Array.isArray(data?.data) ? data.data : [];
    return entries
      .filter(isSfwItem)
      .slice(0, 5)
      .map((item) => ({
        // Optional metadata goes through `optionalNumber`/`optionalInteger`:
        // `Number(null)` is 0 and would turn "not stated" into a fact.
        malId: optionalInteger(item.mal_id),
        title: String(item.title || item.title_english || '').trim(),
        titleEnglish: String(item.title_english || '').trim(),
        synopsis: String(item.synopsis || '').trim().slice(0, 600),
        score: optionalNumber(item.score),
        episodes: optionalInteger(item.episodes),
        chapters: optionalInteger(item.chapters),
        volumes: optionalInteger(item.volumes),
        status: String(item.status || '').trim(),
        year: optionalInteger(item.year),
        rating: String(item.rating || '').trim(),
        type: String(item.type || '').trim(),
        url: String(item.url || '').trim(),
        image: item.images?.jpg?.image_url || item.images?.webp?.image_url || null,
        source: 'Jikan / MyAnimeList',
      }));
  }
}

module.exports = {
  JikanProvider,
  // The set is named for what it holds: entries here are refused.
  BLOCKED_GENRES,
  SAFE_RATINGS,
  isSfwItem,
};
