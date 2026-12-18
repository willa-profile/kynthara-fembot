'use strict';

/**
 * The private denylist: strings that must never appear in a public snapshot.
 *
 * The list is deliberately **not** in the repository. A scanner that carries the
 * names it is supposed to catch publishes exactly what it is protecting: an
 * earlier version of this tooling hardcoded the private account and repository
 * name in the script, which meant the script itself had to be filtered out of
 * the snapshot to avoid leaking them. Keeping the values in a local, untracked
 * file breaks that circle — the tooling can ship, the names cannot.
 *
 * Format: one entry per line, `#` starts a comment, blank lines are ignored.
 * Entries are matched case-insensitively as literal substrings.
 *
 * Reporting rule: a finding names the file, the line and a short SHA-256
 * fingerprint of the matched entry. The matched text is never printed, so the
 * report can be pasted into a chat or a CI log.
 */

const fs = require('node:fs');
const crypto = require('node:crypto');

const MAX_ENTRY_LENGTH = 200;
const DEFAULT_FILENAME = '.privacy-denylist';

function fingerprint(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/**
 * Parse denylist content. Comments and blank lines are structure, not entries;
 * a trailing comment on an entry line is not supported on purpose, because a
 * `#` inside an account name would then be ambiguous.
 */
function parseDenylist(text) {
  const entries = [];
  const problems = [];
  const lines = String(text).split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index].replace(/\r$/, '');
    const trimmed = raw.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (trimmed.length > MAX_ENTRY_LENGTH) {
      problems.push(`line ${index + 1}: entry is longer than ${MAX_ENTRY_LENGTH} characters`);
      continue;
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
      problems.push(`line ${index + 1}: entry contains control characters`);
      continue;
    }
    if (trimmed.length < 3) {
      problems.push(`line ${index + 1}: entry is shorter than 3 characters and would match everything`);
      continue;
    }
    entries.push({ value: trimmed, source: index + 1, fingerprint: fingerprint(trimmed.toLowerCase()) });
  }
  return { entries, problems };
}

/**
 * Read and validate the denylist file.
 *
 * Every failure is returned, never thrown as a skip: a release check that cannot
 * run must stop the release, not quietly pass. Callers turn `ok: false` into
 * exit code 2.
 */
function loadDenylist(file) {
  if (!file) {
    return { ok: false, reason: 'no denylist configured', hint: `pass --denylist <file> (default ${DEFAULT_FILENAME})` };
  }
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    return {
      ok: false,
      reason: `denylist ${file} cannot be read (${error.code ?? 'error'})`,
      hint: `create it locally; it is untracked and never copied into a snapshot`,
    };
  }
  const { entries, problems } = parseDenylist(text);
  if (problems.length > 0) {
    return { ok: false, reason: `denylist ${file} is invalid`, problems };
  }
  if (entries.length === 0) {
    return {
      ok: false,
      reason: `denylist ${file} contains no entries`,
      hint: 'an empty denylist verifies nothing; list the private account, repository and hostnames',
    };
  }
  return { ok: true, file, entries };
}

/**
 * Literal, case-insensitive substring search over one text.
 *
 * Line-by-line rather than one pass over the whole text: the only thing a report
 * needs is the line number, and a line loop cannot miscount newlines inside
 * binary data decoded as Latin-1.
 */
function scanTextForEntries(text, entries, file) {
  const findings = [];
  if (entries.length === 0) return findings;
  const needles = entries.map((entry) => ({ entry, needle: entry.value.toLowerCase() }));
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].toLowerCase();
    for (const { entry, needle } of needles) {
      if (line.includes(needle)) findings.push({ file, line: index + 1, entry: entry.fingerprint });
    }
  }
  return findings;
}

module.exports = { DEFAULT_FILENAME, MAX_ENTRY_LENGTH, fingerprint, loadDenylist, parseDenylist, scanTextForEntries };
