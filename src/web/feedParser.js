'use strict';

const { XMLParser } = require('fast-xml-parser');

const { WEB_CODES, WebError } = require('./errors');
const { resolveUrl, stripHtml } = require('./htmlParser');

const MAX_ITEMS = 50;

function toArray(value) {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}

function textOf(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map(textOf).filter(Boolean).join(' ');
  }
  if (typeof value === 'object') {
    if (value['#text'] !== undefined) return String(value['#text']);
    if (value['@_href'] !== undefined) return String(value['@_href']);
    if (value['@_url'] !== undefined) return String(value['@_url']);

    return Object.entries(value)
      .filter(([key]) => !key.startsWith('@_'))
      .map(([, nested]) => textOf(nested))
      .filter(Boolean)
      .join(' ');
  }
  return '';
}

function clean(value, max = 1200) {
  return stripHtml(textOf(value)).slice(0, max).trim();
}

function pickLink(value, baseUrl) {
  const links = toArray(value);
  const candidates = [];

  for (const link of links) {
    if (typeof link === 'string') {
      candidates.push({ href: link, rel: null });
      continue;
    }
    if (link && typeof link === 'object') {
      candidates.push({
        href: link['@_href'],
        rel: link['@_rel'] ? String(link['@_rel']).toLowerCase() : null,
      });
    }
  }

  const preferred = candidates.find((item) => item.href && (!item.rel || item.rel === 'alternate'));
  const fallback = preferred || candidates.find((item) => item.href);
  return fallback ? resolveUrl(fallback.href, baseUrl) : null;
}

function parseRss(channel, baseUrl) {
  const items = toArray(channel?.item)
    .slice(0, MAX_ITEMS)
    .map((item) => ({
      title: clean(item?.title, 300) || 'Без заголовка',
      link: resolveUrl(textOf(item?.link) || textOf(item?.guid) || textOf(item?.['@_rdf:about']), baseUrl),
      date: textOf(item?.pubDate || item?.['dc:date'] || item?.date),
      summary: clean(item?.description || item?.['content:encoded'] || item?.summary),
      author: clean(item?.author || item?.['dc:creator'], 120),
    }))
    .filter((item) => item.link);

  return {
    format: 'rss',
    title: clean(channel?.title, 300) || 'RSS',
    description: clean(channel?.description),
    siteUrl: resolveUrl(textOf(channel?.link), baseUrl),
    items,
  };
}

function parseAtom(feed, baseUrl) {
  const items = toArray(feed?.entry)
    .slice(0, MAX_ITEMS)
    .map((entry) => ({
      title: clean(entry?.title, 300) || 'Без заголовка',
      link: pickLink(entry?.link, baseUrl),
      date: textOf(entry?.published || entry?.updated || entry?.['dc:date']),
      summary: clean(entry?.summary || entry?.content || entry?.['media:description']),
      author: clean(entry?.author?.name || entry?.['dc:creator'], 120),
    }))
    .filter((item) => item.link);

  return {
    format: 'atom',
    title: clean(feed?.title, 300) || 'Atom',
    description: clean(feed?.subtitle || feed?.description),
    siteUrl: pickLink(feed?.link, baseUrl),
    items,
  };
}

function parseRdf(root, baseUrl) {
  const channel = root?.channel || {};
  const items = toArray(root?.item)
    .slice(0, MAX_ITEMS)
    .map((item) => ({
      title: clean(item?.title, 300) || 'Без заголовка',
      link: resolveUrl(textOf(item?.link) || textOf(item?.['@_rdf:about']), baseUrl),
      date: textOf(item?.['dc:date'] || item?.pubDate),
      summary: clean(item?.description || item?.['content:encoded']),
      author: clean(item?.['dc:creator'], 120),
    }))
    .filter((item) => item.link);

  return {
    format: 'rdf',
    title: clean(channel?.title, 300) || 'RSS',
    description: clean(channel?.description),
    siteUrl: resolveUrl(textOf(channel?.link), baseUrl),
    items,
  };
}

function parseJsonFeed(feed, baseUrl) {
  const items = toArray(feed?.items)
    .slice(0, MAX_ITEMS)
    .map((item) => ({
      title: clean(item?.title, 300) || 'Без заголовка',
      link: resolveUrl(item?.url || item?.external_url || item?.id, baseUrl),
      date: textOf(item?.date_published || item?.date_modified),
      summary: clean(item?.summary || item?.content_text || item?.content_html),
      author: clean(item?.author?.name || item?.authors?.[0]?.name, 120),
    }))
    .filter((item) => item.link);

  return {
    format: 'json',
    title: clean(feed?.title, 300) || 'JSON Feed',
    description: clean(feed?.description),
    siteUrl: resolveUrl(feed?.home_page_url || feed?.feed_url, baseUrl),
    items,
  };
}

function parseFeed(input, { baseUrl } = {}) {
  const text = String(input ?? '').trim();
  if (!text) {
    throw new WebError(WEB_CODES.PARSE, 'The feed is empty.');
  }

  if (text.startsWith('{')) {
    let json;
    try {
      json = JSON.parse(text);
    } catch (error) {
      throw new WebError(WEB_CODES.PARSE, 'The JSON feed is not valid JSON.', { cause: error });
    }
    if (json && Array.isArray(json.items)) return parseJsonFeed(json, baseUrl);
    throw new WebError(WEB_CODES.PARSE, 'The JSON document is not a JSON Feed.');
  }

  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: true,
    processEntities: true,
    parseTagValue: false,
  });

  let document;
  try {
    document = parser.parse(text);
  } catch (error) {
    throw new WebError(WEB_CODES.PARSE, 'The feed is not valid XML.', { cause: error });
  }

  if (document?.rss?.channel) return parseRss(document.rss.channel, baseUrl);
  if (document?.feed) return parseAtom(document.feed, baseUrl);
  if (document?.['rdf:RDF']) return parseRdf(document['rdf:RDF'], baseUrl);
  if (document?.channel || document?.item) return parseRss(document, baseUrl);

  throw new WebError(WEB_CODES.PARSE, 'The document is not an RSS, Atom or JSON feed.');
}

module.exports = {
  MAX_ITEMS,
  parseFeed,
  pickLink,
  textOf,
};
