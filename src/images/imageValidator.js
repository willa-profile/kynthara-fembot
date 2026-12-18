'use strict';

/**
 * Image URL / download validation.
 *
 * This module is deliberately strict: the bot never fetches a URL supplied by
 * a Discord user, only URLs returned by an approved provider, and even those
 * must use HTTPS, an approved CDN host, a safe MIME type, and a size limit.
 */

const { safeFetch } = require('../web/safeFetch');
const { WEB_CODES } = require('../web/errors');

const APPROVED_IMAGE_HOSTS = Object.freeze(new Set([
  'cdn.donmai.us',
  'danbooru.donmai.us',
  // Safe-only fallback used when Danbooru itself is unavailable. It never
  // serves explicit/questionable posts.
  'safebooru.org',
]));

const ALLOWED_MIME_TYPES = Object.freeze(new Set([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
]));

const ALLOWED_EXTENSIONS = Object.freeze(new Set(['jpg', 'jpeg', 'png', 'gif', 'webp']));
/**
 * The extension for a MIME type we already accepted. This - not the URL and not
 * the provider's `file_ext` field - is what names the attachment, so a hostile or
 * sloppy provider cannot put a path separator or an executable suffix into the
 * filename.
 */
const MIME_EXTENSIONS = Object.freeze({
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/gif': 'gif',
  'image/webp': 'webp',
});

const MAX_REDIRECTS = 2;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_USER_AGENT = 'FemBot/1.0 (+local Discord bot; SFW image command)';

class ImageValidationError extends Error {
  constructor(message, code = 'INVALID_IMAGE') {
    super(message);
    this.name = 'ImageValidationError';
    this.code = code;
  }
}

function getHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name);
  const key = Object.keys(headers).find((item) => item.toLowerCase() === name.toLowerCase());
  return key ? headers[key] : null;
}

function validateImageUrl(input) {
  let parsed;
  try {
    parsed = new URL(String(input ?? '').trim());
  } catch {
    throw new ImageValidationError('Image URL is not a valid URL.', 'INVALID_URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new ImageValidationError('Image URL must use HTTPS.', 'INSECURE_URL');
  }

  if (parsed.username || parsed.password) {
    throw new ImageValidationError('Image URL must not contain credentials.', 'URL_CREDENTIALS');
  }

  if (parsed.port && parsed.port !== '443') {
    throw new ImageValidationError('Image URL must use the default HTTPS port.', 'URL_PORT');
  }

  const hostname = parsed.hostname.toLowerCase();
  if (!APPROVED_IMAGE_HOSTS.has(hostname)) {
    throw new ImageValidationError(`Image host "${hostname}" is not approved.`, 'UNAPPROVED_HOST');
  }

  const extension = parsed.pathname.split('.').pop().toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    throw new ImageValidationError('Image URL has an unsupported file extension.', 'UNSUPPORTED_EXTENSION');
  }

  return parsed.toString();
}

function validateMimeType(contentType) {
  const value = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  if (!ALLOWED_MIME_TYPES.has(value)) {
    throw new ImageValidationError(`Unsupported image MIME type: ${value || 'missing'}.`, 'UNSUPPORTED_MIME');
  }
  return value;
}

/**
 * A normalised, allowlisted image extension, or null.
 *
 * Rejects anything that is not a short alphanumeric token: `../../etc/passwd`,
 * `jpg/../php`, `php`, `.jpeg.exe` and empty strings all return null rather than
 * being "cleaned" into something that looks safe.
 */
function safeImageExtension(value) {
  const raw = String(value ?? '').trim().toLowerCase().replace(/^\./, '');
  if (!/^[a-z0-9]{1,5}$/.test(raw)) return null;
  const normalized = raw === 'jpeg' ? 'jpg' : raw;
  return ALLOWED_EXTENSIONS.has(normalized) ? normalized : null;
}

/** The allowlisted extension of a validated image URL, or null. */
function extensionFromImageUrl(url) {
  try {
    const last = new URL(String(url)).pathname.split('.').pop();
    return safeImageExtension(last);
  } catch {
    return null;
  }
}

/** `image/jpeg` -> `jpg`, unknown types -> null. */
function extensionForMimeType(contentType) {
  const value = String(contentType ?? '').split(';')[0].trim().toLowerCase();
  return MIME_EXTENSIONS[value] ?? null;
}

/**
 * The attachment name for a downloaded image: a constant prefix, a sanitised id
 * and the extension implied by the bytes that were actually verified.
 */
function safeImageFilename(post = {}, image = {}) {
  const id = String(post?.id ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'image';
  const extension = extensionForMimeType(image?.contentType) ?? 'jpg';
  return `femboy-${id}.${extension}`;
}

function validateSize(size, maxBytes = DEFAULT_MAX_BYTES) {
  const value = Number(size);
  if (!Number.isFinite(value) || value < 0) {
    throw new ImageValidationError('Invalid image size.', 'INVALID_SIZE');
  }
  if (value > maxBytes) {
    throw new ImageValidationError(`Image is too large (${value} bytes; limit ${maxBytes}).`, 'IMAGE_TOO_LARGE');
  }
  return value;
}

/**
 * Detects the actual image type from magic bytes. A server-provided
 * Content-Type alone is not trusted.
 */
function sniffImageMime(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'image/png';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'image/gif';
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46
    && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

/**
 * Reads a response body while enforcing the byte limit during the download.
 * A missing or dishonest Content-Length cannot bypass the cap.
 */
async function readBodyLimited(response, maxBytes) {
  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;

        const chunk = Buffer.from(value);
        total += chunk.length;
        validateSize(total, maxBytes);
        chunks.push(chunk);
      }
    } catch (error) {
      try {
        await reader.cancel();
      } catch {
        // The original download error is more useful.
      }
      throw error;
    } finally {
      reader.releaseLock?.();
    }

    return Buffer.concat(chunks, total);
  }

  return Buffer.from(await response.arrayBuffer());
}

/**
 * Turns whatever the transport returned into `{ status, headers, body }`.
 *
 * The production transport is `safeFetch`, which returns a Buffer body; the
 * fetch-shaped branch exists for injected transports and is read through the
 * same byte cap, because a response is not trusted just because a test wrote it.
 */
async function normalizeResponse(response, maxBytes) {
  const status = Number(response?.status) || 0;
  const headers = response?.headers ?? {};
  if (Buffer.isBuffer(response?.body)) {
    validateSize(response.body.length, maxBytes);
    return { status, headers, body: response.body };
  }
  if (response?.body && typeof response.body.getReader === 'function') {
    return { status, headers, body: await readBodyLimited(response, maxBytes) };
  }
  if (typeof response?.arrayBuffer === 'function') {
    return { status, headers, body: await readBodyLimited(response, maxBytes) };
  }
  return { status, headers, body: Buffer.alloc(0) };
}

/**
 * Downloads an image from an already-provided provider URL.
 *
 * Two layers, both required:
 *
 *   1. The URL allowlist above (HTTPS, approved CDN host, image extension),
 *      applied to the first URL, to every redirect target *before* it is
 *      requested (through `validateHop`) and to the final URL.
 *   2. `safeFetch`, which resolves the hostname itself, refuses private,
 *      loopback, link-local and metadata addresses, pins the resolved address,
 *      re-validates and re-resolves every redirect, and enforces the timeout and
 *      the byte cap. The previous implementation used a bare `fetch` with a
 *      manual redirect loop: the redirects were checked, but nothing resolved the
 *      hostname, so a compromised CDN answer (or a test double) could point at
 *      127.0.0.1 and the request would be made.
 *
 * `fetchImpl` remains accepted as an alias for an injected transport so existing
 * call sites keep working; `safeFetchImpl` is the documented option.
 */
async function downloadImage(
  inputUrl,
  {
    safeFetchImpl = null,
    fetchImpl = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES,
    maxRedirects = MAX_REDIRECTS,
    userAgent = DEFAULT_USER_AGENT,
  } = {},
) {
  const transport = safeFetchImpl || fetchImpl || safeFetch;
  if (typeof transport !== 'function') {
    throw new ImageValidationError('Fetch API is not available.', 'NO_FETCH');
  }

  const url = validateImageUrl(inputUrl);

  let response;
  try {
    response = await transport(url, {
      timeoutMs,
      maxBytes,
      maxRedirects,
      userAgent,
      headers: { Accept: 'image/jpeg, image/png, image/gif, image/webp' },
      // Checked before each redirect is requested, not after it is fetched.
      validateHop: (next) => { validateImageUrl(next); },
    });
  } catch (error) {
    if (error instanceof ImageValidationError) throw error;
    throw transportError(error, timeoutMs);
  }

  const { status, headers, body } = await normalizeResponse(response, maxBytes);
  if (response?.url) validateImageUrl(response.url);

  if (status >= 300 && status < 400) {
    const location = getHeader(headers, 'location');
    if (!location) {
      throw new ImageValidationError('Image redirect has no Location header.', 'BAD_REDIRECT');
    }
    // Validated for its own sake: an unapproved target is reported as such even
    // when the transport refused to follow it.
    validateImageUrl(new URL(location, url).toString());
    throw new ImageValidationError('The image transport returned a redirect instead of following it.', 'BAD_REDIRECT');
  }

  if (status && (status < 200 || status >= 300)) {
    throw new ImageValidationError(`Image server returned HTTP ${status}.`, 'IMAGE_HTTP_ERROR');
  }

  const declaredType = validateMimeType(getHeader(headers, 'content-type'));
  const contentLength = Number(getHeader(headers, 'content-length') ?? 0);
  if (contentLength > 0) validateSize(contentLength, maxBytes);
  validateSize(body.length, maxBytes);
  if (body.length === 0) {
    throw new ImageValidationError('Image response is empty.', 'EMPTY_IMAGE');
  }

  const detectedType = sniffImageMime(body);
  if (!detectedType) {
    throw new ImageValidationError('Downloaded file is not a supported image.', 'BAD_IMAGE_BYTES');
  }

  if (detectedType !== declaredType) {
    throw new ImageValidationError(
      `Image MIME mismatch: server said ${declaredType}, bytes are ${detectedType}.`,
      'MIME_MISMATCH',
    );
  }

  return {
    buffer: body,
    contentType: detectedType,
    extension: extensionForMimeType(detectedType),
    url,
    size: body.length,
  };
}

/**
 * Maps a web-layer failure onto the image layer's vocabulary.
 *
 * The codes are compared against `WEB_CODES` rather than against string literals:
 * `WEB_CODES.BLOCKED_IP` is `WEB_BLOCKED_IP`, and a hand-written `'BLOCKED_IP'`
 * comparison silently never matches - which is how a blocked address once came
 * back as a generic fetch failure.
 */
function transportError(error, timeoutMs) {
  const code = error?.code;
  if (code === WEB_CODES.TOO_LARGE) return new ImageValidationError('Image is too large for the configured limit.', 'IMAGE_TOO_LARGE');
  if (code === WEB_CODES.TIMEOUT) return new ImageValidationError(`Image request timed out after ${timeoutMs} ms.`, 'IMAGE_TIMEOUT');
  if (code === WEB_CODES.ABORTED) return new ImageValidationError('Image request was cancelled.', 'IMAGE_CANCELLED');
  if (code === WEB_CODES.TOO_MANY_REDIRECTS) return new ImageValidationError('Too many image redirects.', 'TOO_MANY_REDIRECTS');
  if (code === WEB_CODES.BLOCKED_IP || code === WEB_CODES.BLOCKED_HOST) {
    return new ImageValidationError('Image host resolves to a blocked address.', 'BLOCKED_ADDRESS');
  }
  if (code === WEB_CODES.DNS) return new ImageValidationError('Image host could not be resolved.', 'IMAGE_DNS_FAILED');
  if (code === WEB_CODES.INVALID_URL) return new ImageValidationError('Image URL was refused by the fetch guard.', 'INVALID_URL');
  return new ImageValidationError(`Image request failed: ${error?.message ?? error}`, 'IMAGE_FETCH_FAILED');
}

module.exports = {
  ALLOWED_EXTENSIONS,
  ALLOWED_MIME_TYPES,
  APPROVED_IMAGE_HOSTS,
  DEFAULT_MAX_BYTES,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_USER_AGENT,
  ImageValidationError,
  MAX_REDIRECTS,
  MIME_EXTENSIONS,
  downloadImage,
  extensionForMimeType,
  extensionFromImageUrl,
  safeImageExtension,
  safeImageFilename,
  sniffImageMime,
  validateImageUrl,
  validateMimeType,
  validateSize,
};
