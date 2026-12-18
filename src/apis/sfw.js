'use strict';

/**
 * The SFW policy shared by the anime adapters.
 *
 * Two providers describe the same thing in different words, so the decision is
 * made from several independent signals instead of one field:
 *
 *   - an explicit provider flag (`nsfw` on Kitsu, `nsfw` on Jikan);
 *   - an age rating, checked against a small allowlist (an unknown rating is a
 *     refusal, not a pass);
 *   - a free-text age guide (`18+`, `mature`, …);
 *   - the slug, because Kitsu publishes titles that the rating field omits;
 *   - the genre/category names below.
 *
 * The genre set is named for what it contains. A set called `SAFE_GENRES` that
 * holds `hentai` is a naming bug waiting to be read as an allowlist.
 *
 * This module holds data only: no network access, no state.
 */

/** Genre/category names that disqualify an entry, lower case. */
const BLOCKED_GENRES = new Set([
  'hentai',
  'ecchi',
  'erotica',
  'adult cast',
]);

/** Age ratings that may be shown. Anything else is refused. */
const SAFE_AGE_RATINGS = new Set(['G', 'PG', 'PG-13']);

/** Free-text age guidance that disqualifies an entry. */
const UNSAFE_AGE_GUIDE = /(18\+|17\+|mature|adult|explicit|rx|r18)/iu;

/** A slug that names an adult category. */
const UNSAFE_SLUG = /(hentai|ecchi|adult)/iu;

/** A rating string that is not on the allowlist. */
function ratingIsBlocked(rating) {
  const value = String(rating ?? '').trim().toUpperCase();
  if (!value) return false;
  return !SAFE_AGE_RATINGS.has(value);
}

/**
 * Collects genre-like names from any of the shapes an adapter may receive:
 * Jikan's `[{ name }]`, Kitsu's `[{ title }]` relationships, or plain strings.
 */
function genreNames(value) {
  if (!Array.isArray(value)) return [];
  const names = [];
  for (const entry of value) {
    const name = typeof entry === 'string'
      ? entry
      : String(entry?.name ?? entry?.title ?? '');
    const trimmed = name.trim();
    if (trimmed) names.push(trimmed);
  }
  return names;
}

/** True when any of the given genre buckets names a blocked genre. */
function hasBlockedGenre(...buckets) {
  for (const bucket of buckets) {
    for (const name of genreNames(bucket)) {
      if (BLOCKED_GENRES.has(name.toLowerCase())) return true;
    }
  }
  return false;
}

/** True when the provider says, in any of the shapes it uses, that this is NSFW. */
function isFlaggedNsfw(value) {
  if (value === true) return true;
  if (typeof value === 'string') return value.trim().toLowerCase() === 'true';
  return false;
}

module.exports = {
  BLOCKED_GENRES,
  SAFE_AGE_RATINGS,
  UNSAFE_AGE_GUIDE,
  UNSAFE_SLUG,
  genreNames,
  hasBlockedGenre,
  isFlaggedNsfw,
  ratingIsBlocked,
};
