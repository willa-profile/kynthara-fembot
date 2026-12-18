'use strict';

/**
 * Curated, verified short quotations. Only public-domain / well-known lines
 * with a known author (and source where possible) belong here.
 *
 * The model is allowed to use these, but never invent new quotations.
 */

const VERIFIED_QUOTES = Object.freeze([
  Object.freeze({
    lang: 'ru',
    text: 'Краткость — сестра таланта.',
    author: 'Антон Чехов',
    source: 'письмо А. П. Чехова',
    topics: ['writing', 'art', 'work', 'писать', 'текст', 'краткость'],
  }),
  Object.freeze({
    lang: 'ru',
    text: 'Терпение и труд всё перетрут.',
    author: 'русская пословица',
    source: 'фольклор',
    topics: ['work', 'study', 'patience', 'работа', 'труд', 'терпение', 'учёба'],
  }),
  Object.freeze({
    lang: 'ru',
    text: 'Учиться, учиться и ещё раз учиться.',
    author: 'Владимир Ленин',
    source: 'речь на III съезде комсомола',
    topics: ['study', 'learning', 'учёба', 'учиться'],
  }),
  Object.freeze({
    lang: 'en',
    text: 'Brevity is the soul of wit.',
    author: 'William Shakespeare',
    source: 'Hamlet',
    topics: ['writing', 'art', 'work', 'писать', 'краткость'],
  }),
  Object.freeze({
    lang: 'en',
    text: 'Knowledge is power.',
    author: 'Francis Bacon',
    source: 'Meditationes Sacrae',
    topics: ['study', 'learning', 'science', 'знание', 'учёба'],
  }),
]);

const STOP_WORDS = new Set([
  'это', 'как', 'что', 'про', 'для', 'или', 'the', 'and', 'about', 'what',
  'how', 'why', 'with', 'for', 'that', 'this', 'мне', 'меня', 'тебе', 'тебя',
]);

function normalize(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function quotedSegments(text) {
  const value = String(text ?? '');
  const segments = [];
  const pattern = /«([^»]{2,300})»|"([^"\n]{2,300})"/g;
  let match;

  while ((match = pattern.exec(value)) !== null) {
    segments.push({
      quote: match[1] ?? match[2],
      start: match.index,
      end: match.index + match[0].length,
    });
  }

  return segments;
}

function hasExternalAttribution(text, start, end) {
  const before = text.slice(Math.max(0, start - 100), start);
  const after = text.slice(end, Math.min(text.length, end + 100));

  // «...» — Author / «...» – Author
  if (/^\s*[—–-]\s*\p{Lu}/u.test(after)) return true;

  // Author: «...» / Author — «...»
  return /\p{Lu}[\p{L}.'-]*(?:\s+\p{Lu}[\p{L}.'-]*)*\s*[:—–-]\s*$/u.test(before);
}

function mentionsAuthor(text, start, end, quote) {
  const context = normalize(
    `${text.slice(Math.max(0, start - 120), start)} ${text.slice(end, Math.min(text.length, end + 120))}`,
  );
  return context.includes(normalize(quote.author));
}

/**
 * Rejects a quoted line that is presented as somebody else's words but is not
 * in the verified list, or that misattributes a verified quotation.
 * Unattributed quoted user words remain allowed.
 *
 * @returns {{ok: boolean, reason?: string, quote?: string}}
 */
function checkQuotationSafety(text) {
  const value = String(text ?? '');

  for (const segment of quotedSegments(value)) {
    const verified = VERIFIED_QUOTES.find((quote) => normalize(quote.text) === normalize(segment.quote));
    const attributed = hasExternalAttribution(value, segment.start, segment.end);

    if (verified) {
      if (attributed && !mentionsAuthor(value, segment.start, segment.end, verified)) {
        return { ok: false, reason: 'misattributed-quotation', quote: segment.quote };
      }
      continue;
    }

    if (attributed) {
      return { ok: false, reason: 'unverified-quotation', quote: segment.quote };
    }
  }

  return { ok: true };
}

function getVerifiedQuotes(lang = 'ru') {
  const normalized = lang === 'en' ? 'en' : 'ru';
  return VERIFIED_QUOTES.filter((quote) => quote.lang === normalized);
}

function formatQuote(quote) {
  if (!quote || !quote.text || !quote.author) return '';
  const source = quote.source ? `, ${quote.source}` : '';
  return `«${quote.text}» — ${quote.author}${source}`;
}

/**
 * Returns a verified quote that matches the topic words, or null.
 * Never used to invent an attribution.
 */
function findRelevantQuote(text, lang = 'ru', { rng = Math.random } = {}) {
  const tokens = new Set(normalize(text).split(' ').filter((word) => word && !STOP_WORDS.has(word)));
  if (tokens.size === 0) return null;

  const candidates = getVerifiedQuotes(lang).filter((quote) => {
    const haystack = `${quote.text} ${quote.author} ${quote.topics.join(' ')}`;
    return quote.topics.some((topic) => tokens.has(topic))
      || normalize(haystack).split(' ').some((word) => tokens.has(word));
  });

  if (candidates.length === 0) return null;
  return candidates[Math.min(candidates.length - 1, Math.floor(rng() * candidates.length))];
}

module.exports = {
  VERIFIED_QUOTES,
  checkQuotationSafety,
  formatQuote,
  findRelevantQuote,
  getVerifiedQuotes,
  hasExternalAttribution,
  normalize,
  quotedSegments,
};
