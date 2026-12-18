'use strict';

/**
 * Deterministic parsing of planet reports.
 *
 * Local 4B models drift from the requested format, so the parser is tolerant:
 * it accepts `FINDINGS:`/the Russian header equivalent, bullet or plain lines, and raw
 * prose. Parsing is purely lexical — it never asks another model to validate a
 * report, so the five-generation budget stays reserved for real work.
 */

const HEADER_PATTERN = /^(?:[-*\u2022\s]*)?(FINDINGS|RISKS|STATUS|НАБЛЮДЕНИЯ|РИСКИ|СТАТУС)\s*[:.\-]?\s*(.*)$/iu;
const STATUS_VALUES = new Set(['OK', 'PARTIAL', 'UNKNOWN']);

const CANONICAL_HEADERS = Object.freeze({
  findings: 'FINDINGS',
  risks: 'RISKS',
  status: 'STATUS',
});

function normalizeStatus(raw) {
  const value = String(raw ?? '').trim().toUpperCase().replace(/[^\p{L}]/gu, '');
  if (!value) return 'PARTIAL';
  if (value.startsWith('OK') || value.startsWith('ОК')) return 'OK';
  if (value.startsWith('PARTIAL') || value.startsWith('ЧАСТИЧ')) return 'PARTIAL';
  if (value.startsWith('UNKNOWN') || value.startsWith('НЕИЗВ') || value.startsWith('UNSURE')) return 'UNKNOWN';
  if (STATUS_VALUES.has(value)) return value;
  return 'PARTIAL';
}

function cleanBullet(line) {
  return String(line ?? '')
    .replace(/^\s*(?:[-*\u2022▸]|\d+[.)])\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parses one planet reply into { findings, risks, status, raw, wellFormed }.
 * `raw` is always preserved (truncated) so a malformed report still carries
 * usable content into the workspace digest.
 */
function parsePlanetReport(text, { maxFindings = 4, maxRisks = 2, maxChars = 2_400 } = {}) {
  const raw = String(text ?? '').trim().slice(0, maxChars);
  const findings = [];
  const risks = [];
  let status = null;
  let section = 'findings';
  let recognizedHeader = false;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const header = trimmed.match(HEADER_PATTERN);
    if (header) {
      recognizedHeader = true;
      const key = header[1].toUpperCase();
      if (key === 'STATUS' || key === 'СТАТУС') {
        status = normalizeStatus(header[2]);
        section = 'status';
        continue;
      }
      section = key === 'RISKS' || key === 'РИСКИ' ? 'risks' : 'findings';
      const inline = cleanBullet(header[2]);
      if (inline) (section === 'risks' ? risks : findings).push(inline);
      continue;
    }
    if (/```/.test(trimmed)) continue;
    const bullet = cleanBullet(trimmed);
    if (!bullet) continue;
    if (section === 'risks') risks.push(bullet);
    else if (section === 'findings') findings.push(bullet);
  }

  const wellFormed = recognizedHeader && findings.length > 0;
  // A report without headers is still useful prose; keep it as a single finding.
  if (!findings.length && !risks.length && raw) findings.push(raw.replace(/\s+/g, ' ').slice(0, 600));

  return {
    findings: findings.slice(0, maxFindings).map((item) => item.slice(0, 400)),
    risks: risks.slice(0, maxRisks).map((item) => item.slice(0, 300)),
    status: status ?? (wellFormed ? 'PARTIAL' : 'PARTIAL'),
    wellFormed,
    raw,
  };
}

/** Compact one-line rendering used inside digests and status output. */
function formatReportLine(role, report) {
  const findings = (report?.findings ?? []).join('; ');
  const status = report?.status ?? 'PARTIAL';
  return `${role}[${status}]: ${findings}`.slice(0, 700);
}

const NEGATION = /(?:^|[\s(,;])(?:не|нет|нельзя|невозможно|отсутств[уо]\p{L}*|not|never|no|cannot|can't|won't|isn't|aren't|doesn't|don't)(?=$|[\s.,;:!?)]|$)/iu;
const NUMERIC_TOKEN = /^\d+(?:\.\d+)?$/;

function normalizeForCompare(text) {
  return String(text ?? '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}.\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const STOP_WORDS = new Set([
  'это', 'как', 'что', 'для', 'или', 'при', 'без', 'над', 'под', 'все', 'весь',
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'have', 'has',
  'нужно', 'можно', 'будет', 'есть', 'также', 'только', 'более', 'менее',
]);

/**
 * Light, deterministic prefix stemmer for content tokens (length >= 6) so
 * Russian/English inflections ("кэширование" / "кэширования", "caches" /
 * "caching") share a subject key without requiring an external NLP library.
 */
function stemToken(token) {
  if (NUMERIC_TOKEN.test(token)) return token;
  if (token.length >= 7) return token.slice(0, 6);
  return token;
}

function contentTokens(text) {
  return normalizeForCompare(text)
    .split(' ')
    .map((t) => t.replace(/^\.+|\.+$/g, ''))
    .filter((token) => (NUMERIC_TOKEN.test(token) || token.length >= 4) && !STOP_WORDS.has(token));
}

function extractNumbers(tokens) {
  return [...new Set(tokens.filter((t) => NUMERIC_TOKEN.test(t)))];
}

/**
 * Deterministic contradiction detection between planet reports.
 *
 * Two findings from different roles contradict when they share a subject
 * (at least two non-numeric content stems) and either:
 *   1. have opposite negation polarity (`reason: 'polarity'`), or
 *   2. report differing numeric values for the same subject (`reason: 'numeric-conflict'`).
 *
 * Candidates are ranked by subject salience (shared-stem Jaccard similarity)
 * so the most relevant contradictions surface first within `maxPairs`.
 */
function detectContradictions(entries = [], { maxPairs = 3 } = {}) {
  const claims = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    for (const finding of entry?.report?.findings ?? []) {
      const rawTokens = contentTokens(finding);
      const wordStems = new Set(rawTokens.filter((t) => /\p{L}/u.test(t)).map(stemToken));
      const numbers = extractNumbers(rawTokens);
      claims.push({
        role: entry.role,
        text: finding,
        stems: wordStems,
        numbers,
        negative: NEGATION.test(finding),
      });
    }
  }
  const candidates = [];
  for (let i = 0; i < claims.length; i += 1) {
    for (let j = i + 1; j < claims.length; j += 1) {
      const a = claims[i];
      const b = claims[j];
      if (a.role === b.role) continue;
      const shared = [...a.stems].filter((stem) => b.stems.has(stem));
      if (shared.length < 2) continue;

      let reason = null;
      if (a.negative !== b.negative) {
        reason = 'polarity';
      } else if (a.numbers.length > 0 && b.numbers.length > 0) {
        const setA = new Set(a.numbers);
        const differs = b.numbers.some((n) => !setA.has(n));
        if (differs) reason = 'numeric-conflict';
      }
      if (!reason) continue;

      const unionSize = a.stems.size + b.stems.size - shared.length;
      const score = Number((shared.length / Math.max(1, unionSize)).toFixed(3));
      candidates.push({
        roles: [a.role, b.role],
        shared: shared.slice(0, 4),
        reason,
        score,
        a: a.text.slice(0, 200),
        b: b.text.slice(0, 200),
      });
    }
  }
  candidates.sort((x, y) => y.score - x.score || y.shared.length - x.shared.length);
  return candidates.slice(0, maxPairs);
}

function describeContradiction(pair) {
  return `${pair.roles[0]} ↔ ${pair.roles[1]} (${pair.shared.join(', ')}): "${pair.a}" / "${pair.b}"`;
}

/**
 * Builds a structured, deduplicated synthesis digest for the Sun.
 *
 * Separates established (OK) findings from uncertain/partial (PARTIAL/UNKNOWN)
 * findings, flags when agreeing planets share the same underlying model (so
 * agreement is not mistaken for independent corroboration), preserves
 * unresolved contradictions, and surfaces failed/unavailable planets.
 */
function buildSynthesisDigest(entries = [], { faults = [], contradictions = [], maxChars = 1_800 } = {}) {
  const dedup = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    const status = entry?.report?.status ?? 'PARTIAL';
    const role = String(entry?.role ?? 'PLANET');
    const model = String(entry?.model ?? '');
    for (const finding of entry?.report?.findings ?? []) {
      const key = normalizeForCompare(finding);
      if (!key) continue;
      if (!dedup.has(key)) {
        dedup.set(key, { text: finding, status, roles: new Set([role]), models: new Set(model ? [model] : []) });
      } else {
        const rec = dedup.get(key);
        rec.roles.add(role);
        if (model) rec.models.add(model);
        if (rec.status !== 'OK' && status === 'OK') rec.status = 'OK';
      }
    }
  }

  const established = [];
  const uncertain = [];
  for (const rec of dedup.values()) {
    const rolesList = [...rec.roles].join('+');
    const sameModelNote = rec.roles.size > 1 && rec.models.size === 1 ? ' [same-model]' : '';
    const line = `- [${rolesList}${sameModelNote}] ${rec.text}`;
    if (rec.status === 'OK') established.push(line);
    else uncertain.push(`- [${rolesList}/${rec.status}${sameModelNote}] ${rec.text}`);
  }

  const sections = [];
  if (established.length) sections.push(`Established findings:\n${established.join('\n')}`);
  if (uncertain.length) sections.push(`Uncertain / partial findings:\n${uncertain.join('\n')}`);
  if (contradictions.length) sections.push(`Unresolved contradictions:\n${contradictions.map((c) => `- ${c}`).join('\n')}`);
  if (faults.length) sections.push(`Unavailable / failed planets:\n${faults.map((f) => `- ${f}`).join('\n')}`);

  const lines = sections.join('\n\n').split('\n');
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length ? 1 : 0);
    if (used + cost > maxChars) break;
    kept.push(line);
    used += cost;
  }
  return kept.join('\n');
}

module.exports = {
  CANONICAL_HEADERS,
  HEADER_PATTERN,
  buildSynthesisDigest,
  contentTokens,
  describeContradiction,
  detectContradictions,
  formatReportLine,
  normalizeStatus,
  parsePlanetReport,
};
