'use strict';

/*
 * PageExtractor - one public page in, bounded readable text out.
 *
 * Everything here goes through the SSRF-safe fetcher from PR #24/#28: the
 * hostname is resolved once per hop, private answers are refused, the validated
 * address is pinned, and every redirect is re-validated. This module adds the
 * content rules on top: what kind of body is acceptable, how large it may be,
 * and which parts of it are the article rather than the chrome.
 *
 * It is deliberately not a browser. A browser is only worth launching for a page
 * whose content does not exist in the HTML at all, and most documentation,
 * advisories and Wikipedia articles do not need one (see docs/WEB-INTELLIGENCE.md).
 */

const { decodeBuffer, parseHtml, stripResidualMarkup } = require('../web/htmlParser');
const { WEB_CODES, WebError } = require('../web/errors');
const { safeFetch } = require('../web/safeFetch');
const { cleanUrl } = require('./searchProviders');

const HTML_TYPES = new Set(['text/html', 'application/xhtml+xml', 'application/xml', 'text/xml']);
const TEXT_TYPES = new Set(['text/plain', 'text/markdown']);
const DEFAULT_MAX_BYTES = 600_000;

/** Content-Type header as a bare mime type. */
function mimeType(headers = {}) {
  const raw = String(headers?.['content-type'] ?? headers?.['Content-Type'] ?? '').toLowerCase();
  return raw.split(';')[0].trim();
}

/**
 * Reads a public page.
 *
 * @returns {Promise<{url: string, canonical: string, title: string, text: string,
 *   headings: Array, lists: Array, publishedTime: string, siteName: string,
 *   contentType: string, bytes: number, truncated: boolean}|null>}
 *   null when the page is not readable content (binary, oversized, empty).
 */
async function extractPage(rawUrl, {
  fetchImpl = safeFetch,
  userAgent = 'FemBot/1.0',
  timeoutMs = 6000,
  maxBytes = DEFAULT_MAX_BYTES,
  maxChars = 4000,
  signal = null,
  now = Date.now,
} = {}) {
  const target = cleanUrl(rawUrl);
  if (!target) return null;
  if (signal?.aborted) return null;

  let response;
  try {
    response = await fetchImpl(target, {
      timeoutMs,
      maxBytes,
      userAgent,
      maxRedirects: 3,
      // The signal travels into the socket, not only between stages: without it
      // a cancelled retrieval kept downloading the page it was reading.
      signal,
      headers: {
        Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.1',
        'Accept-Language': 'ru,en;q=0.8',
      },
    });
  } catch (error) {
    if (error instanceof WebError) throw error;
    if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
      throw new WebError(WEB_CODES.ABORTED, 'The page request was cancelled.', { cause: error });
    }
    throw new WebError(WEB_CODES.NETWORK, 'The page could not be fetched.', { cause: error });
  }

  // The answer arrived, but nobody is waiting for it any more: do not spend CPU
  // decoding a body that will be thrown away.
  if (signal?.aborted) return null;

  const status = Number(response?.status) || 0;
  if (status !== 200) return null;

  const type = mimeType(response.headers);
  const isHtml = HTML_TYPES.has(type) || (!type && looksLikeHtml(response.body));
  const isText = TEXT_TYPES.has(type);
  if (!isHtml && !isText) return null;

  const declaredLength = Number(response?.headers?.['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return null;

  const body = Buffer.isBuffer(response?.body) ? response.body : Buffer.from(String(response?.body ?? ''));
  if (body.length === 0) return null;

  const decoded = decodeBuffer(body.subarray(0, maxBytes), type);
  const finalUrl = cleanUrl(response?.url) || target;

  if (isText) {
    const text = collapseText(stripResidualMarkup(decoded)).slice(0, maxChars);
    if (text.length < 80) return null;
    return {
      url: finalUrl,
      canonical: finalUrl,
      title: finalUrl,
      text,
      headings: [],
      lists: [],
      publishedTime: '',
      siteName: '',
      contentType: type || 'text/plain',
      bytes: body.length,
      truncated: decoded.length > maxChars,
      fetchedAt: new Date(now()).toISOString(),
    };
  }

  const parsed = parseHtml(decoded, { baseUrl: finalUrl, maxTextChars: maxChars, maxLinks: 20, maxHeadings: 12 });
  const text = collapseText(parsed.fullText || parsed.text || '').slice(0, maxChars);
  // Below this there is no article: a cookie banner, a JavaScript shell, or a
  // consent wall. Reporting "unreadable" is honest; inventing is not.
  if (text.length < 80) return null;

  const canonical = cleanUrl(parsed.canonical) || finalUrl;
  return {
    url: finalUrl,
    canonical,
    title: String(parsed.title || parsed.headings?.[0]?.text || '').slice(0, 200),
    text,
    headings: (parsed.headings ?? []).slice(0, 12),
    lists: extractLists(decoded).slice(0, 12),
    publishedTime: String(parsed.publishedTime || parsed.meta?.['article:published_time'] || '').slice(0, 40),
    siteName: String(parsed.siteName || parsed.meta?.['og:site_name'] || '').slice(0, 120),
    contentType: type || 'text/html',
    bytes: body.length,
    truncated: (parsed.fullText?.length ?? 0) > maxChars,
    fetchedAt: new Date(now()).toISOString(),
  };
}

function looksLikeHtml(body) {
  if (!body) return false;
  const head = Buffer.isBuffer(body) ? body.subarray(0, 512).toString('utf8') : String(body).slice(0, 512);
  return /<!doctype html|<html|<body|<p[ >]/i.test(head);
}

function collapseText(value) {
  return String(value ?? '')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Lists carry the shape of a changelog or an advisory: a set of affected
 * versions, a set of steps. Flattened into prose they lose that shape, so the
 * first few items are kept as items.
 */
function extractLists(html) {
  const cheerio = require('cheerio');
  const $ = cheerio.load(String(html ?? ''));
  const lists = [];
  $('ul, ol').each((_, element) => {
    if (lists.length >= 12) return;
    const items = [];
    $(element).find('> li').each((__, li) => {
      if (items.length >= 6) return;
      const text = collapseText($(li).text()).replace(/\n/g, ' ');
      if (text) items.push(text.slice(0, 160));
    });
    if (items.length >= 2) lists.push(items);
  });
  return lists;
}

module.exports = {
  DEFAULT_MAX_BYTES,
  extractPage,
  extractLists,
  mimeType,
};
