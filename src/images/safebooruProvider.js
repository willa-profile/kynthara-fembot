'use strict';

/**
 * Safebooru fallback provider.
 *
 * Danbooru is the primary source. When danbooru.donmai.us is down (it serves a
 * "Downbooru" 503 page), the bot can still return a General/Safe illustration
 * from Safebooru, which is a safe-only booru. The same hard safety filters are
 * applied here: safe/general rating only, banned tags rejected, HTTPS CDN host,
 * extension and dimension checks.
 *
 * Provider shape: { name, fetchRandom() }.
 */

const { extensionFromImageUrl, validateImageUrl } = require('./imageValidator');
const {
  ALLOWED_FILE_EXTENSIONS,
  DuplicateCache,
  BANNED_TAGS,
  BANNED_TAG_PATTERN,
  ImageProviderError,
  MAX_IMAGE_DIMENSION,
} = require('./danbooruProvider');

const DEFAULT_API_BASE = 'https://safebooru.org';
const DEFAULT_USER_AGENT = 'FemBot/1.0 (+local Discord bot; SFW /femboypic)';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_LIMIT = 100;
const DEFAULT_MAX_ATTEMPTS = 3;

const SAFE_RATINGS = Object.freeze(new Set(['safe', 'general', 's']));

const SEARCH_TAG_SETS = Object.freeze([
  'otoko_no_ko rating:safe',
  'femboy rating:safe',
  'crossdressing rating:safe',
  'male_focus rating:safe',
]);

function tagList(post) {
  return String(post?.tags ?? '')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function isSafePost(post) {
  if (!post || typeof post !== 'object') return false;

  // Safebooru only serves safe content, but still verify the rating field and
  // reject anything unexpected. Never relax this check.
  if (!SAFE_RATINGS.has(String(post.rating ?? '').toLowerCase())) return false;
  if (String(post.status ?? 'active').toLowerCase() !== 'active') return false;

  const id = Number(post.id);
  if (!Number.isInteger(id) || id <= 0) return false;

  const tags = tagList(post);
  if (tags.some((tag) => BANNED_TAGS.has(tag) || BANNED_TAG_PATTERN.test(tag))) return false;

  const fileUrl = post.file_url || post.sample_url;
  if (!fileUrl) return false;

  try {
    validateImageUrl(fileUrl);
  } catch {
    return false;
  }

  const extension = String(fileUrl.split('.').pop() || '').toLowerCase();
  if (!ALLOWED_FILE_EXTENSIONS.has(extension)) return false;

  const width = Number(post.width ?? 0);
  const height = Number(post.height ?? 0);
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) return false;

  return true;
}

function normalizePost(post, apiBase = DEFAULT_API_BASE) {
  const fileUrl = post.file_url || post.sample_url;
  // From the allowlisted URL, never from a provider-supplied field.
  const extension = extensionFromImageUrl(fileUrl) ?? 'jpg';
  const owner = String(post.owner ?? '').trim();

  return {
    id: String(post.id),
    imageUrl: validateImageUrl(fileUrl),
    postUrl: `${apiBase.replace(/\/+$/, '')}/index.php?page=post&s=view&id=${post.id}`,
    artist: owner || 'неизвестен',
    artistLabel: 'Загрузил(а)',
    sourceName: 'Safebooru',
    rating: 'safe',
    ratingLabel: 'Safe (S) — только SFW',
    tags: tagList(post),
    width: Number(post.width ?? 0) || null,
    height: Number(post.height ?? 0) || null,
    fileExt: extension === 'jpeg' ? 'jpg' : extension,
  };
}

class SafebooruProvider {
  constructor({
    fetchImpl = globalThis.fetch,
    apiBase = DEFAULT_API_BASE,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    limit = DEFAULT_LIMIT,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    userAgent = DEFAULT_USER_AGENT,
    duplicateCache = new DuplicateCache({ maxSize: 100 }),
    rng = Math.random,
  } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('SafebooruProvider requires fetch.');
    if (typeof rng !== 'function') throw new TypeError('SafebooruProvider requires rng to be a function.');

    this.name = 'safebooru';
    this.fetchImpl = fetchImpl;
    this.apiBase = String(apiBase).replace(/\/+$/, '');
    this.timeoutMs = Math.max(1_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.limit = Math.min(100, Math.max(1, Number(limit) || DEFAULT_LIMIT));
    this.maxAttempts = Math.min(SEARCH_TAG_SETS.length, Math.max(1, Number(maxAttempts) || DEFAULT_MAX_ATTEMPTS));
    this.userAgent = userAgent;
    this.seen = duplicateCache;
    this.rng = rng;
  }

  buildSearchUrl(tags) {
    const url = new URL('/index.php', this.apiBase);
    url.searchParams.set('page', 'dapi');
    url.searchParams.set('s', 'post');
    url.searchParams.set('q', 'index');
    url.searchParams.set('json', '1');
    url.searchParams.set('limit', String(this.limit));
    url.searchParams.set('tags', tags);
    return url.toString();
  }

  async fetchPosts(tags) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    let response;
    try {
      response = await this.fetchImpl(this.buildSearchUrl(tags), {
        method: 'GET',
        redirect: 'error',
        headers: {
          'user-agent': this.userAgent,
          accept: 'application/json',
        },
        signal: controller.signal,
      });
    } catch (error) {
      if (error?.name === 'AbortError') {
        throw new ImageProviderError(`Safebooru request timed out after ${this.timeoutMs} ms.`, 'PROVIDER_TIMEOUT');
      }
      throw new ImageProviderError(`Safebooru request failed: ${error?.message ?? error}`, 'PROVIDER_FETCH_FAILED');
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new ImageProviderError(`Safebooru returned HTTP ${response.status}.`, 'PROVIDER_HTTP_ERROR');
    }

    const data = await response.json().catch(() => null);
    if (data === null || (typeof data !== 'object' && !Array.isArray(data))) {
      throw new ImageProviderError('Safebooru returned an unexpected response.', 'PROVIDER_BAD_RESPONSE');
    }

    // The Gelbooru-style API returns [] for no matches and sometimes {} when
    // the request is rejected instead of an HTTP error.
    if (!Array.isArray(data)) return [];

    return data;
  }

  async fetchRandom() {
    let lastError = null;

    for (const tags of SEARCH_TAG_SETS.slice(0, this.maxAttempts)) {
      let posts;
      try {
        posts = await this.fetchPosts(tags);
      } catch (error) {
        lastError = error;
        continue;
      }

      const safe = posts.filter(isSafePost);
      if (safe.length === 0) continue;

      const unseen = safe.filter((post) => !this.seen.has(post.id));
      const pool = unseen.length > 0 ? unseen : safe;
      const chosen = pool[Math.min(pool.length - 1, Math.floor(this.rng() * pool.length))];

      this.seen.add(chosen.id);
      return normalizePost(chosen, this.apiBase);
    }

    if (lastError) throw lastError;
    return null;
  }
}

/**
 * Tries image providers in order and returns the first safe result.
 *
 * It is used to keep /femboypic working when one public booru is down. Every
 * provider still applies its own hard SFW filters; this class never relaxes
 * them or accepts a raw URL from Discord.
 */
class FallbackImageProvider {
  constructor(providers = [], { logger = null } = {}) {
    const list = (Array.isArray(providers) ? providers : [])
      .filter((provider) => provider && typeof provider.fetchRandom === 'function');
    if (list.length === 0) throw new TypeError('FallbackImageProvider requires at least one provider.');

    this.providers = list;
    this.logger = logger;
    this.name = list.map((provider) => provider.name || 'unknown').join('+');
  }

  async fetchRandom() {
    let lastError = null;

    for (const provider of this.providers) {
      try {
        const post = await provider.fetchRandom();
        if (post) return post;
      } catch (error) {
        lastError = error;
        this.logger?.warn?.(`Image provider ${provider.name || 'unknown'} failed: ${error?.message ?? error}`);
      }
    }

    if (lastError) throw lastError;
    return null;
  }
}


module.exports = {
  DEFAULT_API_BASE,
  FallbackImageProvider,
  SAFE_RATINGS,
  SEARCH_TAG_SETS,
  SafebooruProvider,
  isSafePost,
  normalizePost,
  tagList,
};