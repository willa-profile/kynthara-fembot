'use strict';

/*
 * ResultRanker - bounded, explainable ordering of retrieved sources.
 *
 * There is no invented "credibility score" here. Every point comes from a
 * signal that can be pointed at:
 *
 *   terms       how many query terms the title/snippet actually contains (0-3)
 *   class       primary +3, encyclopedic +2, secondary +1, unknown 0
 *   recency     published <90 days +2, <365 days +1, older or unknown 0
 *   agreement   another independent host covers the same query terms +1
 *   position    a source the provider ranked below third loses 1
 *
 * The class lists below are editorial, not measured: they say "this kind of
 * domain usually publishes the primary document", which is verifiable by opening
 * the link. They are short on purpose so the owner can audit them.
 *
 * Disagreement is preserved, not resolved: if two sources carry different
 * version numbers, or one negates what the other asserts, the evidence context
 * says so and both remain available to the model.
 */

const ENCYCLOPEDIC_HOSTS = [
  'wikipedia.org',
  'britannica.com',
  'plato.stanford.edu',
  'encyclopedia.com',
];

// Primary sources: the organisation that publishes the document is the
// organisation that owns the subject. Every entry below is a curated decision
// with a reason, not a pattern:
//
//   *.gov / *.mil / *.gov.uk / *.gc.ca / *.europa.eu / *.int
//       government and intergovernmental publications;
//   cve.org, nvd.nist.gov, first.org, cert.org, owasp.org
//       the vulnerability and advisory record itself;
//   rfc-editor.org, datatracker.ietf.org, w3.org
//       the specification itself;
//   kernel.org, python.org, nodejs.org, postgresql.org, redis.io, nginx.org,
//   openssl.org, docker.com, kubernetes.io, apache.org, curl.se, isc.org,
//       the project that ships the software, so its changelog and documentation
//       are the primary record of that software;
//   developer.mozilla.org, learn.microsoft.com, docs.github.com, docs.oracle.com
//       first-party platform documentation for a product those vendors own.
//
// Deliberately absent: `github.com` and `gitlab.com`. A repository is somebody's
// self-published content - a README, a wiki, a vendored copy - and it is not
// authoritative because it is hosted on a code host. Repository pages are ranked
// like any other unknown host.
//
// The lists are exact hosts. A subdomain of an approved host is approved
// (`docs.python.org` is python.org), because the domain owner controls it. A
// hostname that merely *starts* with `docs.`, `security.`, `api.` or `support.`
// is not: that was the old rule, and it made `docs.evil-spam.com` primary.
const PRIMARY_HOST_SUFFIXES = ['.gov', '.mil', '.gov.uk', '.gov.au', '.gc.ca', '.europa.eu', '.int'];
const PRIMARY_HOSTS = [
  'cve.org',
  'nvd.nist.gov',
  'rfc-editor.org',
  'datatracker.ietf.org',
  'kernel.org',
  'python.org',
  'nodejs.org',
  'w3.org',
  'owasp.org',
  'first.org',
  'cert.org',
  'developer.mozilla.org',
  'learn.microsoft.com',
  'docs.github.com',
  'docs.oracle.com',
  'kubernetes.io',
  'docker.com',
  'postgresql.org',
  'redis.io',
  'nginx.org',
  'openssl.org',
  'apache.org',
  'curl.se',
  'isc.org',
];

const SECONDARY_HOSTS = [
  'reuters.com',
  'apnews.com',
  'bbc.com',
  'bbc.co.uk',
  'arstechnica.com',
  'theregister.com',
  'theverge.com',
  'wired.com',
  'techcrunch.com',
  'heise.de',
  'bleepingcomputer.com',
  'krebsonsecurity.com',
  'habr.com',
  'tass.ru',
  'interfax.ru',
  'rbc.ru',
  'kommersant.ru',
  'lenta.ru',
  'vedomosti.ru',
];

const NEGATION = /(?:\b(?:не\s+(?:является|был|была|будет|поддерживает|работает)|нельзя|отсутству\w+|устарел\w*|прекращен\w*|больше не)\b|\b(?:is\s+not|are\s+not|no\s+longer|deprecated|removed|discontinued|does\s+not|doesn't)\b)/iu;
const VERSION = /\bv?\d+\.\d+(?:\.\d+)?\b/gu;
const YEAR = /\b(?:19|20)\d{2}\b/g;

/**
 * Hostname of a URL, canonicalised: https/http only, lower-case, no `www.`, no
 * trailing root dot, no userinfo (the URL parser already separates it), and
 * rejected when it is not a plain DNS name. Anything unusual returns '' and is
 * classified as unknown, which is the safe direction.
 */
function canonicalHost(value) {
  let url;
  try {
    url = new URL(String(value ?? ''));
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  let host = url.hostname.toLowerCase();
  // A trailing dot is the absolute form of the same name (`python.org.`).
  while (host.endsWith('.')) host = host.slice(0, -1);
  if (host.startsWith('www.')) host = host.slice(4);
  if (!host || host.length > 253) return '';
  // Punycode stays as the URL parser produced it; anything else with spaces or
  // brackets (raw IPv6) is not a name this list can reason about.
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(host)) return '';
  return host;
}

/** Kept for callers that only need the host string. */
function hostOf(url) {
  return canonicalHost(url);
}

/**
 * Exact host, or a subdomain of it - never a suffix of a larger label. The dot
 * is part of the comparison, so `notpython.org` and `python.org.evil.test` fail
 * while `docs.python.org` passes.
 */
function matchesHost(host, entry) {
  const approved = String(entry ?? '').toLowerCase();
  if (!host || !approved) return false;
  if (approved.startsWith('.')) return host === approved.slice(1) || host.endsWith(approved);
  return host === approved || host.endsWith(`.${approved}`);
}

/** primary | encyclopedic | secondary | unknown */
function classifySource(url) {
  const host = canonicalHost(url);
  if (!host) return 'unknown';
  if (ENCYCLOPEDIC_HOSTS.some((entry) => matchesHost(host, entry))) return 'encyclopedic';
  if (PRIMARY_HOSTS.some((entry) => matchesHost(host, entry))) return 'primary';
  if (PRIMARY_HOST_SUFFIXES.some((suffix) => matchesHost(host, suffix))) return 'primary';
  if (SECONDARY_HOSTS.some((entry) => matchesHost(host, entry))) return 'secondary';
  return 'unknown';
}

function queryTerms(query) {
  const stop = new Set(['что', 'как', 'кто', 'это', 'для', 'про', 'или', 'the', 'and', 'for', 'what', 'who', 'how', 'was', 'were', 'is', 'are', 'of', 'to', 'in', 'on', 'a', 'an']);
  const seen = new Set();
  for (const word of String(query ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s.-]+/gu, ' ').split(/\s+/)) {
    if (word.length < 3 || stop.has(word)) continue;
    seen.add(word);
  }
  return [...seen].slice(0, 8);
}

function termOverlap(source, terms) {
  if (terms.length === 0) return 0;
  const haystack = `${source.title ?? ''} ${source.snippet ?? ''} ${(source.text ?? '').slice(0, 600)}`.toLowerCase();
  const hits = terms.filter((term) => haystack.includes(term)).length;
  return Math.min(3, hits);
}

function agePoints(publishedTime, now) {
  const at = Date.parse(String(publishedTime ?? ''));
  if (!Number.isFinite(at)) return 0;
  const ageDays = (now - at) / 86_400_000;
  if (ageDays < 0) return 0;
  if (ageDays <= 90) return 2;
  if (ageDays <= 365) return 1;
  return 0;
}

const CLASS_POINTS = { primary: 3, encyclopedic: 2, secondary: 1, unknown: 0 };

/**
 * Ranks sources and reports the signals behind the order.
 *
 * @param {Array} sources   {title, url, snippet, text, publishedTime, provider, rank}
 * @returns {Array} the same sources with `score`, `signals`, `sourceClass`,
 *   plus a `disagreement` flag shared across the set.
 */
function rankSources(sources, { query = '', now = Date.now(), maxSources = 3 } = {}) {
  const list = Array.isArray(sources) ? sources.filter((source) => source && source.url) : [];
  const terms = queryTerms(query);

  const hosts = new Set(list.map((source) => hostOf(source.url)).filter(Boolean));
  const withScores = list.map((source) => {
    const host = hostOf(source.url);
    const sourceClass = classifySource(source.url);
    const overlap = termOverlap(source, terms);
    const independentAgreement = [...hosts].some((other) => other !== host
      && list.some((candidate) => hostOf(candidate.url) === other && termOverlap(candidate, terms) >= Math.max(1, Math.min(2, terms.length))));
    const signals = {
      terms: overlap,
      class: sourceClass,
      recency: agePoints(source.publishedTime, now),
      agreement: independentAgreement ? 1 : 0,
      position: Number.isFinite(Number(source.rank)) && Number(source.rank) >= 3 ? -1 : 0,
    };
    const score = signals.terms * 2 + CLASS_POINTS[sourceClass] + signals.recency + signals.agreement + signals.position;
    return { ...source, host, sourceClass, signals, score };
  });

  const disagreement = detectDisagreement(withScores);
  const ranked = withScores
    .map((source) => ({ ...source, disagreement: disagreement.some((entry) => entry.hosts.includes(source.host)) }))
    .sort((a, b) => (b.score - a.score) || (a.host === b.host ? 0 : a.host.localeCompare(b.host)))
    .slice(0, Math.max(1, maxSources));

  return { sources: ranked, disagreement, terms };
}

/**
 * Looks for two kinds of disagreement that can be spotted without reading:
 * different version numbers, and one source negating what another asserts.
 * Anything finer than that needs the model, and the model is told that both
 * sources exist rather than being handed a pre-made winner.
 */
function detectDisagreement(sources) {
  const findings = [];
  if (sources.length < 2) return findings;

  const byVersions = sources.map((source) => ({
    host: source.host,
    versions: new Set(`${source.title ?? ''} ${(source.text ?? '').slice(0, 1200)}`.match(VERSION) ?? []),
  })).filter((entry) => entry.versions.size > 0);

  if (byVersions.length >= 2) {
    const shared = byVersions.reduce((acc, entry) => acc.filter((version) => entry.versions.has(version)), [...byVersions[0].versions]);
    if (shared.length === 0) {
      findings.push({ kind: 'versions', hosts: byVersions.map((entry) => entry.host) });
    }
  }

  const negating = sources.filter((source) => NEGATION.test(`${source.snippet ?? ''} ${(source.text ?? '').slice(0, 800)}`));
  const affirming = sources.filter((source) => !NEGATION.test(`${source.snippet ?? ''} ${(source.text ?? '').slice(0, 800)}`));
  if (negating.length > 0 && affirming.length > 0) {
    findings.push({ kind: 'negation', hosts: [...negating, ...affirming].map((source) => source.host) });
  }

  return findings;
}

/** Publication year for a source without a parsed date: used only as a hint. */
function yearOf(source) {
  const match = `${source.text ?? ''}`.match(YEAR);
  return match ? match[0] : '';
}

module.exports = {
  canonicalHost,
  classifySource,
  detectDisagreement,
  hostOf,
  queryTerms,
  rankSources,
  yearOf,
  ENCYCLOPEDIC_HOSTS,
  PRIMARY_HOSTS,
  SECONDARY_HOSTS,
};
