'use strict';

const cheerio = require('cheerio');

const { WEB_CODES, WebError } = require('./errors');

function normalizeText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t\f\v ]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \u00a0]+/g, ' ')
    .trim();
}

function detectCharset(buffer, contentType = '') {
  const fromHeader = /charset\s*=\s*"?([^";\s]+)/i.exec(String(contentType || ''));
  if (fromHeader) return fromHeader[1].toLowerCase();

  const head = Buffer.isBuffer(buffer)
    ? buffer.subarray(0, 4096).toString('latin1')
    : String(buffer ?? '').slice(0, 4096);

  const meta = /<meta[^>]+charset\s*=\s*["']?([^"'\s/>]+)/i.exec(head);
  if (meta) return meta[1].toLowerCase();

  const httpEquiv = /<meta[^>]+http-equiv\s*=\s*["']?content-type["']?[^>]+content\s*=\s*["'][^"']*charset\s*=\s*([^"'\s;]+)/i.exec(head);
  if (httpEquiv) return httpEquiv[1].toLowerCase();

  return 'utf-8';
}

function decodeBuffer(buffer, contentType = '') {
  const charset = detectCharset(buffer, contentType);
  try {
    return new TextDecoder(charset).decode(buffer);
  } catch {
    return new TextDecoder('utf-8').decode(buffer);
  }
}

function resolveUrl(href, baseUrl) {
  if (href === undefined || href === null) return null;
  const raw = String(href).trim();
  if (!raw) return null;

  try {
    const url = new URL(raw, baseUrl || undefined);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.toString();
  } catch {
    return null;
  }
}

// Elements whose text is never readable content. `picture` and `source` are
// included even though they carry no text of their own: an escaping bug in a
// feed turns their markup into visible text, which is where the "<picture> in a
// search result" report came from.
const NON_READABLE = 'script, style, noscript, template, svg, canvas, iframe, source, track, map, head';
const HIDDEN = '[hidden], [aria-hidden="true"], [style*="display:none"], [style*="display: none"], [style*="visibility:hidden"], [style*="visibility: hidden"]';
const BLOCK_BOUNDARY = 'p, div, section, article, li, tr, br, hr, h1, h2, h3, h4, h5, h6, blockquote, pre, figcaption, dt, dd, table, ul, ol, header, footer, nav, aside, main';

// An entity-escaped tag (`&lt;picture&gt;`) becomes literal text after the
// entity is decoded, and that text is not content. Only known HTML tag names
// are removed, so `a < b` and `if (x < y)` survive.
const TAG_NAMES = 'a|abbr|article|aside|audio|b|blockquote|body|br|button|caption|cite|code|col|colgroup|dd|del|details|div|dl|dt|em|figure|figcaption|footer|form|h[1-6]|head|header|hr|html|i|iframe|img|input|ins|kbd|label|li|link|main|mark|meta|nav|noscript|ol|option|p|picture|pre|q|s|section|select|small|source|span|strong|style|sub|summary|sup|svg|table|tbody|td|template|textarea|tfoot|th|thead|title|tr|track|u|ul|video|wbr';
const RESIDUAL_TAG = new RegExp(`</?(?:${TAG_NAMES})(?:\\s[^<>]{0,300})?/?>`, 'giu');

function stripResidualMarkup(text) {
  return String(text ?? '').replace(RESIDUAL_TAG, ' ');
}

/**
 * Visible text of a node with block boundaries preserved as spaces.
 *
 * `.text()` concatenates siblings directly ("HelloWorld"), which turns two
 * paragraphs into one word and makes excerpts unquotable. Every block element
 * gets a trailing space before extraction instead.
 */
function readableText($, $root) {
  if (!$root || $root.length === 0) return '';
  const $readable = $root.clone();
  $readable.find(NON_READABLE).remove();
  $readable.find(HIDDEN).remove();
  // Inline placeholders that would otherwise glue words together.
  $readable.find('img').each((_, element) => {
    const alt = String($(element).attr('alt') ?? '').trim();
    $(element).replaceWith(alt ? ` ${alt} ` : ' ');
  });
  $readable.find(BLOCK_BOUNDARY).each((_, element) => {
    const node = $(element);
    node.append(' ');
  });
  return normalizeText(stripResidualMarkup($readable.text()));
}

function stripHtml(value) {
  const html = String(value ?? '');
  if (!html) return '';
  const $ = cheerio.load(`<div id="uwu-root">${html}</div>`);
  return readableText($, $('#uwu-root'));
}

function collectMeta($) {
  const meta = {};
  $('meta').each((_, element) => {
    const node = $(element);
    const key = node.attr('property') || node.attr('name') || node.attr('http-equiv');
    const content = node.attr('content');
    if (!key || content === undefined) return;

    const normalizedKey = String(key).trim().toLowerCase();
    if (!normalizedKey) return;
    const normalizedValue = normalizeText(content);
    if (!normalizedValue) return;
    if (!(normalizedKey in meta)) meta[normalizedKey] = normalizedValue;
  });
  return meta;
}

function parseHtml(html, {
  baseUrl,
  maxTextChars = 4000,
  maxLinks = 50,
  maxHeadings = 30,
} = {}) {
  const source = String(html ?? '');
  if (!source.trim()) {
    throw new WebError(WEB_CODES.PARSE, 'The page has no HTML content.');
  }

  const $ = cheerio.load(source);
  const meta = collectMeta($);

  const title = normalizeText(
    $('title').first().text()
    || meta['og:title']
    || meta['twitter:title']
    || '',
  );

  const description = normalizeText(
    meta.description
    || meta['og:description']
    || meta['twitter:description']
    || '',
  );

  const canonical = resolveUrl(
    $('link[rel="canonical"]').first().attr('href'),
    baseUrl,
  );

  const headings = [];
  $('h1, h2, h3').each((_, element) => {
    if (headings.length >= maxHeadings) return;
    const text = normalizeText($(element).text());
    if (text) headings.push({ level: element.tagName.toLowerCase(), text });
  });

  const links = [];
  const seenLinks = new Set();
  $('a[href]').each((_, element) => {
    if (links.length >= maxLinks) return;
    const node = $(element);
    const resolved = resolveUrl(node.attr('href'), baseUrl || canonical);
    if (!resolved || seenLinks.has(resolved)) return;
    seenLinks.add(resolved);
    links.push({
      url: resolved,
      text: normalizeText(node.text()).slice(0, 120),
    });
  });

  const ogImage = resolveUrl(meta['og:image'] || meta['twitter:image'], baseUrl);

  // Remove non-readable and hidden elements before extracting visible text.
  $(NON_READABLE).remove();
  $(HIDDEN).remove();

  const candidates = ['article', 'main', '[role="main"]', '#content', '#main'];
  let $root = null;
  for (const selector of candidates) {
    const candidate = $(selector).first();
    if (candidate.length > 0 && normalizeText(candidate.text()).length >= 200) {
      $root = candidate;
      break;
    }
  }
  if (!$root || $root.length === 0) $root = $('body');

  // The chrome of a page is not its content: a government page or a vendor
  // advisory keeps its boilerplate in nav/header/footer, and quoting that is
  // noise in the answer.
  if ($root && $root.length > 0) {
    const $trimmed = $root.clone();
    $trimmed.find('nav, footer, aside, header, form, button, [aria-hidden="true"]').remove();
    const replacement = $('<div></div>');
    replacement.append($trimmed.contents());
    $root = replacement;
  }
  let fullText = '';
  if ($root && $root.length > 0) fullText = readableText($, $root);
  if (!fullText) fullText = readableText($, $('body'));

  const wordCount = fullText ? fullText.split(/\s+/).filter(Boolean).length : 0;
  const text = fullText.slice(0, Math.max(0, maxTextChars));

  return {
    title,
    description,
    canonical,
    meta,
    headings,
    links,
    text,
    fullText,
    wordCount,
    lang: String($('html').attr('lang') || meta['content-language'] || meta['og:locale'] || '').trim(),
    author: normalizeText(meta.author || ''),
    publishedTime: normalizeText(meta['article:published_time'] || ''),
    siteName: normalizeText(meta['og:site_name'] || ''),
    image: ogImage,
  };
}

module.exports = {
  stripResidualMarkup,
  readableText,
  decodeBuffer,
  detectCharset,
  normalizeText,
  parseHtml,
  resolveUrl,
  stripHtml,
};
