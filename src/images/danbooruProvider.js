'use strict';

const { extensionFromImageUrl, validateImageUrl } = require('./imageValidator');

const DEFAULT_API_BASE = 'https://danbooru.donmai.us';
const DEFAULT_USER_AGENT = 'FemBot/1.0 (+local Discord bot; SFW /femboypic)';
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_LIMIT = 20;
const DEFAULT_MAX_ATTEMPTS = 2;

// Hard safety floor. Never relax these tags or the rating filter.
const BANNED_TAGS = Object.freeze(new Set([
  'loli',
  'shota',
  'child',
  'children',
  'underage',
  'explicit',
  'sexualized',
  'nsfw',
  'questionable',
  'sex',
  'nude',
  'nudity',
  'topless',
  'bottomless',
  'panties',
  'lingerie',
  'underwear',
  'suggestive',
  'bondage',
  'bdsm',
  'rape',
  'incest',
  'guro',
  'gore',
]));

const BANNED_TAG_PATTERN = /(?:^|_)(?:loli|shota|child|children|underage|explicit|sexualized|nsfw|questionable|sex|nude|nudity|topless|bottomless|panties|lingerie|underwear|suggestive|bondage|bdsm|rape|incest|guro|gore)(?:_|$)/i;

const EXCLUDED_TAGS = '-loli -shota -child -underage -explicit -sexualized -nsfw';

const SEARCH_TAG_SETS = Object.freeze([
  `otoko_no_ko rating:g ${EXCLUDED_TAGS}`,
  `femboy rating:g ${EXCLUDED_TAGS}`,
  `crossdressing rating:g ${EXCLUDED_TAGS}`,
  `male_focus rating:g ${EXCLUDED_TAGS}`,
]);

const ALLOWED_FILE_EXTENSIONS = Object.freeze(new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']));
const MAX_IMAGE_DIMENSION = 12_000;

class ImageProviderError extends Error {
  constructor(message, code = 'IMAGE_PROVIDER_ERROR') {
    super(message);
    this.name = 'ImageProviderError';
    this.code = code;
  }
}

function tagList(post) {
  return [
    post?.tag_string,
    post?.tag_string_general,
    post?.tag_string_character,
    post?.tag_string_copyright,
    post?.tag_string_meta,
    post?.tag_string_artist,
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function isSafePost(post) {
  if (!post || typeof post !== 'object') return false;

  // Mandatory: General rating only. Never relax this check.
  if (String(post.rating ?? '').toLowerCase() !== 'g') return false;

  if (post.is_deleted === true || post.is_banned === true || post.is_flagged === true) return false;

  const id = Number(post.id);
  if (!Number.isInteger(id) || id <= 0) return false;

  const tags = tagList(post);
  if (tags.some((tag) => BANNED_TAGS.has(tag) || BANNED_TAG_PATTERN.test(tag))) return false;

  const fileUrl = post.file_url || post.large_file_url;
  if (!fileUrl) return false;

  try {
    validateImageUrl(fileUrl);
  } catch {
    return false;
  }

  const extension = String(post.file_ext || fileUrl.split('.').pop() || '').toLowerCase();
  if (!ALLOWED_FILE_EXTENSIONS.has(extension)) return false;

  const width = Number(post.image_width ?? 0);
  const height = Number(post.image_height ?? 0);
  if (width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION) return false;

  return true;
}

function firstArtist(post) {
  const raw = String(post?.tag_string_artist ?? '').trim().split(/\s+/).find(Boolean);
  if (!raw || raw === 'null_artist' || raw === 'anonymous') return 'неизвестен';
  return raw.replace(/_/g, ' ');
}

function normalizePost(post, apiBase = DEFAULT_API_BASE) {
  const fileUrl = post.file_url || post.large_file_url;
  // Derived from the URL that passed the allowlist, never from `post.file_ext`:
  // a provider field is data, and data that becomes a filename has to be a
  // member of a known set.
  const extension = extensionFromImageUrl(fileUrl) ?? 'jpg';

  return {
    id: String(post.id),
    imageUrl: validateImageUrl(fileUrl),
    postUrl: `${apiBase.replace(/\/+$/, '')}/posts/${post.id}`,
    artist: firstArtist(post),
    rating: 'g',
    ratingLabel: 'General (G)',
    tags: tagList(post),
    width: Number(post.image_width ?? 0) || null,
    height: Number(post.image_height ?? 0) || null,
    fileExt: extension === 'jpeg' ? 'jpg' : extension,
  };
}

/**
 * Danbooru provider. Pluggable shape: { name, fetchRandom() }.
 * One command performs at most `maxAttempts` API requests.
 */
class DanbooruProvider {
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
    if (typeof fetchImpl !== 'function') throw new TypeError('DanbooruProvider requires fetch.');
    if (typeof rng !== 'function') throw new TypeError('DanbooruProvider requires rng to be a function.');

    this.name = 'danbooru';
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
    const url = new URL('/posts.json', this.apiBase);
    url.searchParams.set('tags', tags);
    url.searchParams.set('limit', String(this.limit));
    url.searchParams.set('random', 'true');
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
        throw new ImageProviderError(`Danbooru request timed out after ${this.timeoutMs} ms.`, 'PROVIDER_TIMEOUT');
      }
      throw new ImageProviderError(`Danbooru request failed: ${error?.message ?? error}`, 'PROVIDER_FETCH_FAILED');
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw new ImageProviderError(`Danbooru returned HTTP ${response.status}.`, 'PROVIDER_HTTP_ERROR');
    }

    const data = await response.json().catch(() => null);
    if (!Array.isArray(data)) {
      throw new ImageProviderError('Danbooru returned an unexpected response.', 'PROVIDER_BAD_RESPONSE');
    }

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
 * Small FIFO duplicate cache. Keeps the most recent image post IDs so repeated
 * /femboypic calls do not keep returning the same picture.
 */
class DuplicateCache {
  constructor({ maxSize = 100 } = {}) {
    this.maxSize = Math.max(1, Math.floor(Number(maxSize) || 100));
    this.order = [];
    this.items = new Set();
  }

  has(id) {
    return this.items.has(String(id));
  }

  add(id) {
    const key = String(id);
    if (this.items.has(key)) return false;

    this.order.push(key);
    this.items.add(key);

    while (this.order.length > this.maxSize) {
      const oldest = this.order.shift();
      this.items.delete(oldest);
    }

    return true;
  }

  clear() {
    this.order = [];
    this.items.clear();
  }
}


module.exports = {
  ALLOWED_FILE_EXTENSIONS,
  BANNED_TAGS,
  BANNED_TAG_PATTERN,
  DEFAULT_API_BASE,
  DEFAULT_LIMIT,
  DEFAULT_USER_AGENT,
  DanbooruProvider,
  DuplicateCache,
  EXCLUDED_TAGS,
  ImageProviderError,
  MAX_IMAGE_DIMENSION,
  SEARCH_TAG_SETS,
  firstArtist,
  isSafePost,
  normalizePost,
  tagList,
};