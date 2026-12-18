'use strict';

/**
 * Secret redaction — the span-level half of secret handling.
 *
 * Why this module exists
 * ---------------------
 * Detection and redaction are different jobs. A finding only has to say "line 7
 * carries a credential"; its excerpt quotes the line, and quoting is where the
 * credential leaves the process: the excerpt is serialised into a tool result,
 * copied into the model conversation and may be repeated in an answer. So the
 * rule table is shared with the repository scanner (`./secretPatterns`) and this
 * module turns a match into a replacement, before any excerpt, tool result or
 * log line is built.
 *
 * Design
 * ------
 *   - **Exact spans.** Each rule may name the capture group that holds the
 *     sensitive value, so `token="…"` keeps its name and its quotes and loses
 *     only the value. Matches are collected with the `d` flag, which reports
 *     group offsets directly instead of recomputing them from substrings.
 *   - **Overlaps merge.** A single line can match two rules for the same value
 *     (`stripe-key` and `credential-assignment`, or a key inside a URL with
 *     basic auth). Spans are unioned, so one value produces one marker and no
 *     fragment of it survives between two markers.
 *   - **Fail closed.** `safeExcerpt()` re-scans its own output. If any span is
 *     still recognised, or the excerpt could not be cut without landing inside a
 *     secret, the caller gets a description of the removed content instead of
 *     source text. A redactor that cannot prove it worked does not guess.
 *   - **Nothing is logged or thrown with a value.** Span records carry rule
 *     names and offsets, never the matched text.
 */

const { SECRET_RULES, looksLikeKeyMaterial } = require('./secretPatterns');

const REDACTED = '[REDACTED]';
// Printed in place of source when a line cannot be quoted at all.
const GENERIC_EXCERPT = '[redacted source line]';
const GENERIC_KEY_BLOCK = '[redacted private key block]';

/**
 * The credential shape the static analyser reports.
 *
 * Detection and redaction share this object: a finding can never quote a value
 * the redactor does not know how to remove, because they are the same
 * expression. The value keeps its quotes, so the excerpt still shows that an
 * assignment happened.
 */
const QUOTED_CREDENTIAL = Object.freeze({
  name: 'quoted-credential',
  // The marker is excluded so redaction is idempotent: running it twice must
  // not turn an already-redacted line into an unquotable one.
  pattern: /(?:password|api[_-]?key|secret|token)\s*[:=]\s*['"](?!\[REDACTED\])([^'"\n]{8,})['"]/gi,
  valueGroup: 1,
  // Any quoted assignment of eight characters or more is worth hiding; the
  // letters-and-digits guard belongs to the generic assignment rule, which has
  // to stay quiet on ordinary identifiers.
  keyMaterial: false,
});

// `check-secrets.js` keeps its own copy of this rule inside RULES; the runtime
// rule is the same shape, so the two are equivalent and the drift test in
// `tests/secret-redaction.test.js` proves it.
const RUNTIME_RULES = Object.freeze([QUOTED_CREDENTIAL]);

const PRIVATE_KEY_HEADER = /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/;
const PRIVATE_KEY_END = /-----END (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/;
// A block without an end marker is treated as at most this long: past it the
// scanner stops guessing, which is why the excerpt falls back to a description.
const MAX_KEY_BLOCK_LINES = 128;

const MAX_DEPTH = 6;
const MAX_ITEMS = 200;

/** Builds a global, index-reporting copy of a rule's pattern. */
function indexed(pattern) {
  const flags = new Set(String(pattern.flags ?? '').replace(/[gy]/g, ''));
  flags.add('g');
  flags.add('d');
  return new RegExp(pattern.source, [...flags].join(''));
}

function spansInLine(line, lineStart, rules, out) {
  for (const entry of rules) {
    const { rule, expression } = entry;
    expression.lastIndex = 0;
    let match;
    while ((match = expression.exec(line)) !== null) {
      if (match[0] === '') {
        expression.lastIndex += 1;
        continue;
      }
      const group = rule.valueGroup ?? 0;
      const start = match.indices?.[group]?.[0];
      const end = match.indices?.[group]?.[1];
      const value = match[group];
      if (Number.isInteger(start) && Number.isInteger(end) && end > start) {
        if (!(rule.keyMaterial && !looksLikeKeyMaterial(value))) {
          out.push({ start: lineStart + start, end: lineStart + end, rule: rule.name });
        }
      }
      if (expression.lastIndex === match.index) expression.lastIndex += 1;
    }
  }
}

/** Overlapping and adjacent spans become one, so no fragment survives between two markers. */
function mergeSpans(spans) {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const span of sorted) {
    const last = merged.at(-1);
    if (last && span.start <= last.end) {
      last.end = Math.max(last.end, span.end);
      if (!last.rules.includes(span.rule)) last.rules.push(span.rule);
      continue;
    }
    merged.push({ start: span.start, end: span.end, rules: [span.rule] });
  }
  return merged;
}

/**
 * Sensitive spans in `text`, as absolute offsets.
 * The returned records name the rule and the offsets; they never carry the
 * matched text, so they are safe to log or hand to a diagnostic.
 */
function findSecretSpans(text, { extraRules = [] } = {}) {
  const source = String(text ?? '');
  if (!source) return [];
  // One compiled expression per rule for the whole text: recompiling them per
  // line would make a long document do thousands of RegExp constructions.
  const rules = [...SECRET_RULES, ...RUNTIME_RULES, ...extraRules]
    .map((rule) => ({ rule, expression: indexed(rule.pattern) }));
  const spans = [];
  let lineStart = 0;
  for (const line of source.split('\n')) {
    spansInLine(line, lineStart, rules, spans);
    lineStart += line.length + 1;
  }
  return mergeSpans(spans);
}

/** True when the text carries anything the rule table recognises as a secret. */
function containsSecret(text) {
  return findSecretSpans(text).length > 0;
}

/**
 * Replaces every recognised value with `[REDACTED]`, keeping the surrounding
 * text. Returns the redacted string plus rule names and a count — never values.
 */
function redactSecrets(text, options = {}) {
  const source = String(text ?? '');
  const spans = findSecretSpans(source, options);
  if (!spans.length) return { text: source, count: 0, rules: [], changed: false };
  let output = '';
  let cursor = 0;
  for (const span of spans) {
    output += source.slice(cursor, span.start) + REDACTED;
    cursor = span.end;
  }
  output += source.slice(cursor);
  const rules = [...new Set(spans.flatMap((span) => span.rules))];
  return { text: output, count: spans.length, rules, changed: output !== source };
}

/**
 * 1-based line numbers that must not be quoted at all.
 *
 * A private key header is caught by the rules, but the body of the block is
 * plain base64 and no pattern can recognise it. Any line inside a block is
 * therefore unquotable, and an excerpt taken from it becomes a description.
 */
function unquotableLines(text) {
  const lines = String(text ?? '').split('\n');
  const blocked = new Set();
  for (let index = 0; index < lines.length; index += 1) {
    if (!PRIVATE_KEY_HEADER.test(lines[index])) continue;
    let end = Math.min(lines.length - 1, index + MAX_KEY_BLOCK_LINES);
    for (let scan = index + 1; scan <= end; scan += 1) {
      if (PRIVATE_KEY_END.test(lines[scan])) {
        end = scan;
        break;
      }
    }
    for (let scan = index; scan <= end; scan += 1) blocked.add(scan + 1);
  }
  return blocked;
}

/** Truncates without landing in the middle of a marker, so the text stays readable. */
function truncateOutsideMarker(text, maxChars) {
  const limit = Math.max(0, Number(maxChars) || 0);
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit);
  // If the window ends inside `[REDACTED]`, end the excerpt before it: half a
  // marker tells the reader nothing and looks like broken output.
  for (let size = REDACTED.length - 1; size >= 2; size -= 1) {
    if (cut.endsWith(REDACTED.slice(0, size))) return cut.slice(0, cut.length - size).trimEnd();
  }
  return cut;
}

/**
 * A single-line excerpt that is safe to serialise.
 *
 * Redaction runs first, truncation second: a truncation boundary must never be
 * the thing that exposes a fragment of a credential. The result is then
 * re-scanned, and anything still recognised — or a line inside a private key
 * block — is replaced by a description of what was removed.
 */
function safeExcerpt(text, { maxChars = 160, fallback = GENERIC_EXCERPT } = {}) {
  const raw = String(text ?? '').trim();
  if (!raw) return '';
  // The header is checked before redaction: replacing the header text alone
  // leaves the block it introduces, and a block is not quotable content.
  if (PRIVATE_KEY_HEADER.test(raw)) return GENERIC_KEY_BLOCK;
  const { text: redacted } = redactSecrets(raw);
  const excerpt = truncateOutsideMarker(redacted, maxChars);
  // Fail closed: the excerpt is checked with the same rules that produced it.
  if (containsSecret(excerpt)) return fallback;
  return excerpt;
}

/**
 * Redacts strings inside a tool result before it is serialised.
 *
 * Tool results are data, but they are data the model will read: a document, a
 * page fragment or a code excerpt can carry a credential, and the result is the
 * last point where the shape of that data is still known. Only string values are
 * touched, keys are left alone, and the walk is bounded so a pathological
 * structure cannot turn redaction into an expensive operation.
 */
function redactValue(value) {
  return walkValue(value, 0, new Map());
}

/**
 * @param value  any tool result
 * @param depth  nesting level
 * @param memo   original node -> redacted node, so shared references and cycles
 *               resolve to the redacted copy instead of the original object
 */
function walkValue(value, depth, memo) {
  if (typeof value === 'string') return redactSecrets(value).text;
  if (value === null || typeof value !== 'object') return value;
  if (memo.has(value)) return memo.get(value);
  // Past the cap a node is replaced, never passed through: returning the
  // original would hand back unredacted strings from exactly the place where the
  // walk gave up.
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(value)) {
    const items = [];
    memo.set(value, items);
    for (const item of value.slice(0, MAX_ITEMS)) items.push(walkValue(item, depth + 1, memo));
    return items;
  }
  const output = {};
  memo.set(value, output);
  let count = 0;
  for (const [key, item] of Object.entries(value)) {
    if (count >= MAX_ITEMS) break;
    output[key] = walkValue(item, depth + 1, memo);
    count += 1;
  }
  return output;
}

module.exports = {
  GENERIC_EXCERPT,
  GENERIC_KEY_BLOCK,
  QUOTED_CREDENTIAL,
  REDACTED,
  RUNTIME_RULES,
  containsSecret,
  findSecretSpans,
  redactSecrets,
  redactValue,
  safeExcerpt,
  truncateOutsideMarker,
  unquotableLines,
};
