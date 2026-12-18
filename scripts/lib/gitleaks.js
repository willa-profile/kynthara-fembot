'use strict';

/**
 * Independent secret scanning through Gitleaks.
 *
 * The repository has its own scanner (`check-secrets.js`) because it must cover
 * shapes specific to this project and must run with no extra binary. A second,
 * independent scanner is worth having for the opposite reason: the same blind
 * spot in one implementation is not a blind spot in the other. Gitleaks brings
 * its own rule set, maintained outside this repo.
 *
 * Three properties matter more than the rule set:
 *   1. **Pinned version.** A scanner that updates itself silently can change its
 *      verdict between two releases of the same tree. The expected version is a
 *      constant here, checked against `gitleaks version` on every run.
 *   2. **Redaction.** The report is generated with `--redact`, and this module
 *      keeps only rule id, file and line. A secret found by Gitleaks is never
 *      printed by us either.
 *   3. **Fail closed.** A release check that cannot run is a failed check. The
 *      caller decides whether "not installed" is fatal; `verify-snapshot.js`
 *      treats it as fatal unless the operator explicitly opts out.
 *
 * No network access: the binary has to be installed already. Nothing here
 * downloads or executes anything a user did not put on PATH.
 */

const { execFileSync } = require('node:child_process');

const GITLEAKS_VERSION = '8.28.0';
const TIMEOUT_MS = 120_000;

class GitleaksError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'GitleaksError';
    this.code = code;
  }
}

function candidateBinaries(explicit) {
  if (explicit) return [explicit];
  const candidates = [];
  if (process.env.GITLEAKS_BIN) candidates.push(process.env.GITLEAKS_BIN);
  candidates.push('gitleaks');
  return candidates;
}

/**
 * Locate a binary and confirm it is the pinned version.
 *
 * A version mismatch is a hard error, not a warning: a different Gitleaks can
 * produce a different answer on the same tree, and a release decision must not
 * depend on which binary happened to be installed.
 */
function detect({ bin = null } = {}) {
  const tried = [];
  for (const candidate of candidateBinaries(bin)) {
    let version;
    try {
      version = execFileSync(candidate, ['version'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10_000,
      }).trim();
    } catch {
      tried.push(candidate);
      continue;
    }
    const reported = version.replace(/^v/, '');
    if (reported !== GITLEAKS_VERSION) {
      throw new GitleaksError(
        'gitleaks-version',
        `${candidate} reports version ${reported}, expected ${GITLEAKS_VERSION}`,
      );
    }
    return { bin: candidate, version: reported };
  }
  return { bin: null, version: null, tried };
}

function buildScanArgs(root) {
  return [
    'dir', root,
    '--redact',
    '--report-format', 'json',
    '--report-path', '-',
    '--exit-code', '0',
    '--log-level', 'error',
  ];
}

function safeCliError(error) {
  const stderr = typeof error?.stderr === 'string'
    ? error.stderr
    : Buffer.isBuffer(error?.stderr) ? error.stderr.toString('utf8') : '';
  const firstStderr = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0 && !/\b(?:secret|match)\b\s*[:=]/i.test(line));
  const detail = firstStderr || String(error?.message ?? 'unknown error').split('\n')[0];
  return detail.slice(0, 200);
}

/**
 * Run `gitleaks dir` over a directory and return findings without secrets.
 *
 * `dir` scans the files as they are, with no Git metadata: a snapshot is a plain
 * directory and its Git history is a single commit anyway.
 */
function scan(root, { bin = null } = {}) {
  const detected = detect({ bin });
  if (!detected.bin) {
    throw new GitleaksError(
      'gitleaks-missing',
      `gitleaks ${GITLEAKS_VERSION} is not installed (tried: ${detected.tried.join(', ')})`,
    );
  }
  let stdout;
  try {
    stdout = execFileSync(detected.bin, buildScanArgs(root), {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    throw new GitleaksError('gitleaks-failed', `gitleaks could not complete: ${safeCliError(error)}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(stdout.trim() === '' ? '[]' : stdout);
  } catch {
    throw new GitleaksError('gitleaks-output', 'gitleaks returned a report that is not JSON');
  }
  if (!Array.isArray(parsed)) {
    throw new GitleaksError('gitleaks-output', 'gitleaks returned a report that is not a list');
  }
  return parsed.map((finding) => ({
    // Only these three fields survive: no Secret, no Match, no Entropy of a real
    // value. The report stays safe to print.
    rule: `gitleaks:${String(finding.RuleID ?? 'unknown')}`,
    file: String(finding.File ?? ''),
    line: Number.isFinite(finding.StartLine) ? finding.StartLine : null,
  }));
}

module.exports = { GITLEAKS_VERSION, GitleaksError, buildScanArgs, detect, scan };
