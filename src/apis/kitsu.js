'use strict';

const { WebError, WEB_CODES } = require('../web/errors');
const { optionalInteger, optionalNumber } = require('./numbers');
const {
  SAFE_AGE_RATINGS,
  UNSAFE_AGE_GUIDE,
  UNSAFE_SLUG,
  hasBlockedGenre,
  isFlaggedNsfw,
} = require('./sfw');

const STATUS_LABELS = new Map([
  ['current', 'Онгоинг'],
  ['finished', 'Завершено'],
  ['tba', 'Анонс'],
  ['unreleased', 'Анонс'],
  ['upcoming', 'Анонс'],
]);

/**
 * Kitsu's SFW decision.
 *
 * `attributes.nsfw` is the provider's own explicit flag and is checked first: an
 * item with `nsfw === true` is refused whatever its rating, slug or guide says,
 * including the common case where `ageRating` is missing or an empty string.
 *
 * The remaining fields are independent signals rather than one gate, because
 * Kitsu is user-edited: a title can carry a safe-looking rating while its slug or
 * age guide names an adult category, and vice versa.
 */
function isSfwKitsu(item) {
  const attributes = item?.attributes;
  if (!attributes || typeof attributes !== 'object') return false;

  if (isFlaggedNsfw(attributes.nsfw)) return false;

  const ageRating = String(attributes.ageRating ?? '').trim().toUpperCase();
  if (ageRating && !SAFE_AGE_RATINGS.has(ageRating)) return false;
  if (UNSAFE_AGE_GUIDE.test(String(attributes.ageRatingGuide ?? ''))) return false;
  if (UNSAFE_SLUG.test(String(attributes.slug ?? ''))) return false;
  // Kitsu returns categories only when they are included in the request; when
  // they are present they are checked like Jikan's genres.
  if (hasBlockedGenre(attributes.categories)) return false;

  return true;
}

function yearOf(date) {
  const match = /^(\d{4})/.exec(String(date || ''));
  return match ? Number(match[1]) : null;
}

/**
 * Free, keyless fallback used when Jikan/MyAnimeList is unreachable.
 * Kitsu exposes a JSON:API endpoint and no registration is required.
 */
class KitsuProvider {
  constructor({ http, timeoutMs = 10_000 } = {}) {
    if (!http || typeof http.getJson !== 'function') {
      throw new TypeError('KitsuProvider requires an HTTP JSON client.');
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
    const url = `https://kitsu.io/api/edge/${kind}`
      + `?filter[text]=${encodeURIComponent(text)}`
      + '&page[limit]=10';

    const data = await this.http.getJson(url, {
      ttlMs: 5 * 60 * 1000,
      timeoutMs: this.timeoutMs,
      headers: { Accept: 'application/vnd.api+json' },
      signal,
    });

    const entries = Array.isArray(data?.data) ? data.data : [];
    return entries
      .filter(isSfwKitsu)
      .slice(0, 5)
      .map((item) => {
        const attributes = item.attributes || {};
        const titles = attributes.titles || {};
        // Kitsu publishes the score as a string out of 100 ("88.86"); a null or
        // an empty field must not become a score of zero.
        const score = optionalNumber(attributes.averageRating);

        return {
          malId: null,
          title: String(attributes.canonicalTitle || titles.en_jp || '').trim(),
          titleEnglish: String(titles.en || '').trim(),
          synopsis: String(attributes.synopsis || '').trim().slice(0, 600),
          score: score === null ? null : Math.round(score) / 10,
          episodes: optionalInteger(attributes.episodeCount),
          chapters: optionalInteger(attributes.chapterCount),
          volumes: optionalInteger(attributes.volumeCount),
          status: STATUS_LABELS.get(String(attributes.status || '').toLowerCase()) || '',
          year: yearOf(attributes.startDate),
          rating: String(attributes.ageRating ?? '').trim(),
          type: kind,
          url: attributes.slug
            ? `https://kitsu.io/${kind}/${attributes.slug}`
            : `https://kitsu.io/${kind}/${item.id}`,
          image: attributes.posterImage?.medium || attributes.posterImage?.small || null,
          source: 'Kitsu',
        };
      })
      .filter((item) => item.title);
  }
}

module.exports = {
  KitsuProvider,
  SAFE_AGE_RATINGS,
  isSfwKitsu,
  yearOf,
};
