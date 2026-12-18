#!/usr/bin/env node
'use strict';

/**
 * Independent verification of a release snapshot.
 *
 * `prepare-public-snapshot.sh` exports a tree and then calls this file. The split
 * exists because shell quoting is a poor place for the actual checks: patterns
 * inside `grep -E "..."` strings are one escaping mistake away from checking
 * something else, and an inline JavaScript probe inside an `echo` is a bug that
 * runs nothing at all while looking like it does. Here the checks are ordinary
 * code, the shell only sequences them.
 *
 * What is checked, in order:
 *   1. the private denylist is available and valid — otherwise nothing can be
 *      verified and the exit code is 2, never 0;
 *   2. no local state is present: `.env` and friends (sample files excepted),
 *      databases, logs, archives, keys, `data/`, `node_modules/`, `.git/`;
 *   3. every file, text and binary, is free of denylisted identifiers;
 *   4. every file is free of token shapes (the project's own rules);
 *   5. Gitleaks, pinned and independent, agrees — unless explicitly skipped.
 *
 * Output is file and line only. Neither a denylisted identifier nor a detected
 * credential is ever printed, so a failing report is safe to paste into a chat.
 *
 * Exit codes: 0 clean, 1 sensitive material found, 2 the check could not run.
 */

const fs = require('node:fs');
const path = require('node:path');

const { scanText, selftest } = require('./check-secrets');
const { DEFAULT_FILENAME, loadDenylist, scanTextForEntries } = require('./lib/denylist');
const gitleaks = require('./lib/gitleaks');

const MAX_FILE_BYTES = 8 * 1024 * 1024;

// Directory names that are only ever local state, wherever they appear.
const FORBIDDEN_SEGMENTS = new Set(['.git', 'data', 'node_modules', '.next', '.cache']);
const FORBIDDEN_NAMES = new Set(['.env', 'env.txt', 'secrets.json', DEFAULT_FILENAME, `${DEFAULT_FILENAME}`]);
const FORBIDDEN_SUFFIXES = [
  '.sqlite', '.sqlite3', '.db', '.log', '.zip', '.tar', '.tar.gz', '.tgz',
  '.pem', '.key', '.p12', '.pfx', '.jks', '.DS_Store', 'Thumbs.db',
];

const USAGE = `Usage: node scripts/verify-snapshot.js --root <dir> [options]

Options:
  --root <dir>           snapshot directory to verify (required)
  --denylist <file>      private denylist (default: <repo>/${DEFAULT_FILENAME})
  --committed            the tree is the new repository, so .git is expected
  --skip-gitleaks        do not require Gitleaks (recorded as a warning)
  --gitleaks-bin <path>  explicit Gitleaks binary, version still pinned
  --json                 machine-readable report

Exit codes: 0 clean, 1 sensitive material found, 2 the verification could not run.`;

function parseArgs(argv) {
  const options = {
    root: null,
    denylist: null,
    skipGitleaks: false,
    committed: false,
    gitleaksBin: null,
    json: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) throw new Error(`${arg} needs a value`);
      index += 1;
      return value;
    };
    if (arg === '--root') options.root = path.resolve(next());
    else if (arg.startsWith('--root=')) options.root = path.resolve(arg.slice(7));
    else if (arg === '--denylist') options.denylist = path.resolve(next());
    else if (arg.startsWith('--denylist=')) options.denylist = path.resolve(arg.slice(11));
    else if (arg === '--skip-gitleaks') options.skipGitleaks = true;
    else if (arg === '--committed') options.committed = true;
    else if (arg === '--gitleaks-bin') options.gitleaksBin = next();
    else if (arg === '--json') options.json = true;
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write(`${USAGE}\n`);
      process.exit(0);
    } else throw new Error(`unknown option ${arg}`);
  }
  if (!options.root) throw new Error('--root is required');
  return options;
}

/**
 * Every file under a directory, with a size cap. Symlinks are not followed:
 * a snapshot that contains a symlink to a private file is not a snapshot.
 */
function listFiles(root, { committed = false } = {}) {
  const files = [];
  const walk = (directory, prefix) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        files.push({ relative, symlink: true });
        continue;
      }
      if (entry.isDirectory()) {
        // Version-control metadata is never snapshot content, and its object
        // files are compressed: scanning them would report noise instead of
        // checking the tree that is actually published. The directory itself is
        // still reported, so a stray `data/` cannot hide behind its children.
        if (FORBIDDEN_SEGMENTS.has(entry.name)) {
          if (!(committed && entry.name === '.git')) files.push({ relative, forbiddenSegment: true });
          continue;
        }
        walk(path.join(directory, entry.name), relative);
        continue;
      }
      if (!entry.isFile()) continue;
      const absolute = path.join(directory, entry.name);
      const stat = fs.statSync(absolute);
      files.push({ relative, absolute, size: stat.size, tooLarge: stat.size > MAX_FILE_BYTES });
    }
  };
  walk(root, '');
  return files.sort((left, right) => left.relative.localeCompare(right.relative));
}

function isSampleEnvFile(relative) {
  return path.posix.basename(relative) === '.env.example';
}

function isForbiddenPath(relative, { committed = false } = {}) {
  const segments = relative.split('/');
  const base = segments[segments.length - 1];
  if (segments.slice(0, -1).some((segment) => FORBIDDEN_SEGMENTS.has(segment)
    && !(committed && segment === '.git'))) return true;
  if (base === '.git' && !committed) return true;
  if (FORBIDDEN_NAMES.has(base)) return true;
  if (/^\.env(?:\.|$)/.test(base) && !isSampleEnvFile(relative)) return true;
  return FORBIDDEN_SUFFIXES.some((suffix) => relative.endsWith(suffix));
}

function decodings(buffer) {
  const text = buffer.toString('utf8');
  const latin1 = buffer.toString('latin1');
  return latin1 === text ? [text] : [text, latin1];
}

function formatFinding(finding) {
  return `          ${finding.file}:${finding.line ?? '?'}  ${finding.rule ?? 'denylist'}${finding.entry ? `  entry=${finding.entry}` : ''}`;
}

function verify(options) {
  const report = {
    root: options.root,
    files: 0,
    forbidden: [],
    oversized: [],
    unreadable: [],
    denylist: { ok: false, entries: 0, findings: [] },
    secrets: { findings: [] },
    gitleaks: { status: 'not-run', findings: [] },
    skipped: [],
    problems: [],
  };
  const lines = [];
  const fail = (label, detail = []) => {
    report.problems.push(label);
    lines.push(`    FAIL  ${label}`);
    for (const item of detail) lines.push(item);
  };
  const ok = (label) => lines.push(`    ok    ${label}`);

  // 1. The denylist, first: without it the strongest check cannot run, and a
  //    release that cannot check its own identifiers is not a release.
  const denylist = loadDenylist(options.denylist);
  if (!denylist.ok) {
    const detail = [`          ${denylist.reason}`];
    if (denylist.hint) detail.push(`          ${denylist.hint}`);
    for (const problem of denylist.problems ?? []) detail.push(`          ${problem}`);
    report.denylist.error = denylist.reason;
    fail('private denylist available', detail);
    return { code: 2, report, lines };
  }
  report.denylist.ok = true;
  report.denylist.entries = denylist.entries.length;
  ok(`private denylist available (${denylist.entries.length} entries)`);

  if (options.denylist && path.resolve(options.denylist).startsWith(`${path.resolve(options.root)}${path.sep}`)) {
    fail('denylist is outside the snapshot', ['          the denylist file is inside the directory being exported']);
    return { code: 2, report, lines };
  }

  // 2. Local state.
  const files = listFiles(options.root, { committed: options.committed });
  report.files = files.length;
  for (const file of files) {
    if (file.symlink) {
      report.forbidden.push({ file: file.relative, reason: 'symlink' });
      continue;
    }
    if (file.forbiddenSegment || isForbiddenPath(file.relative, { committed: options.committed })) {
      report.forbidden.push({ file: `${file.relative}/`, reason: 'local state' });
    }
  }
  if (report.forbidden.length > 0) {
    fail('no local state, databases, logs, archives or keys',
      report.forbidden.map((item) => `          ${item.file}  (${item.reason})`));
  } else {
    ok('no local state, databases, logs, archives or keys');
  }

  // 3 and 4. Content scans over text and binary alike.
  const secretFindings = [];
  const denylistFindings = [];
  const oversized = [];
  const unreadable = [];
  for (const file of files) {
    if (file.symlink || file.forbiddenSegment) continue;
    if (file.tooLarge) {
      oversized.push({ file: file.relative, size: file.size, maxBytes: MAX_FILE_BYTES });
      continue;
    }
    let buffer;
    try {
      buffer = fs.readFileSync(file.absolute);
    } catch (error) {
      unreadable.push({ file: file.relative, error: error?.code ?? error?.message ?? 'read error' });
      continue;
    }
    for (const text of decodings(buffer)) {
      for (const finding of scanTextForEntries(text, denylist.entries, file.relative)) {
        denylistFindings.push({ ...finding, rule: 'denylist' });
      }
      for (const finding of scanText(text, { file: file.relative })) {
        secretFindings.push(finding);
      }
    }
  }
  report.oversized = oversized;
  if (oversized.length > 0) {
    fail(
      `no file exceeds the ${MAX_FILE_BYTES}-byte scan limit`,
      oversized.slice(0, 40).map((item) => `          ${item.file}  (${item.size} bytes > ${item.maxBytes} bytes)`),
    );
  }
  report.unreadable = unreadable;
  if (unreadable.length > 0) {
    fail(
      'every file in the tree could be read and scanned',
      unreadable.slice(0, 40).map((item) => `          ${item.file}  (${item.error})`),
    );
  }

  const uniqueDenylist = dedupeBy(denylistFindings, (item) => `${item.file}:${item.line}:${item.entry}`);
  report.denylist.findings = uniqueDenylist;
  if (uniqueDenylist.length > 0) {
    fail('no private identifier in the tree', uniqueDenylist.slice(0, 40).map(formatFinding));
  } else {
    ok('no private identifier in the tree');
  }

  const uniqueSecrets = dedupeBy(secretFindings, (item) => `${item.file}:${item.line}:${item.rule}:${item.fingerprint}`);
  report.secrets.findings = uniqueSecrets.map((item) => ({
    rule: item.rule, file: item.file, line: item.line, length: item.length, fingerprint: item.fingerprint,
  }));
  if (uniqueSecrets.length > 0) {
    fail('no token or credential shape in the tree', uniqueSecrets.slice(0, 40).map(formatFinding));
  } else {
    ok('no token or credential shape in the tree');
  }

  const ruleFailures = selftest();
  if (ruleFailures.length > 0) {
    fail('detection rules match their canaries', ruleFailures.map((line) => `          ${line}`));
  } else {
    ok('detection rules match their canaries');
  }

  // 5. Independent scanner.
  if (options.skipGitleaks) {
    report.gitleaks.status = 'skipped';
    report.skipped.push('gitleaks');
    lines.push(`    warn  gitleaks skipped by explicit request (--skip-gitleaks)`);
  } else {
    try {
      const found = gitleaks.scan(options.root, { bin: options.gitleaksBin });
      report.gitleaks.status = 'clean';
      report.gitleaks.findings = found;
      if (found.length > 0) {
        fail(`gitleaks ${gitleaks.GITLEAKS_VERSION} reports nothing`,
          found.slice(0, 40).map((item) => `          ${item.file}:${item.line ?? '?'}  ${item.rule}`));
      } else {
        ok(`gitleaks ${gitleaks.GITLEAKS_VERSION} reports nothing`);
      }
    } catch (error) {
      report.gitleaks.status = 'error';
      report.gitleaks.error = `${error.code ?? 'error'}: ${error.message}`;
      // Fail closed: a release check that could not run is a failed check.
      fail(`gitleaks ${gitleaks.GITLEAKS_VERSION} could run`,
        [`          ${error.message}`,
          '          install the pinned binary or pass --skip-gitleaks to record the omission']);
      return { code: 2, report, lines };
    }
  }

  return { code: report.problems.length > 0 ? 1 : 0, report, lines };
}

function dedupeBy(items, keyOf) {
  const seen = new Set();
  const out = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function main(argv) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`verify-snapshot: ${error.message}\n\n${USAGE}\n`);
    return 2;
  }
  let result;
  try {
    result = verify(options);
  } catch (error) {
    process.stderr.write(`verify-snapshot: verification could not run: ${error.message}\n`);
    return 2;
  }
  if (options.json) {
    process.stdout.write(`${JSON.stringify(result.report, null, 2)}\n`);
  } else {
    for (const line of result.lines) {
      if (line.includes('FAIL') || line.startsWith('          ')) process.stderr.write(`${line}\n`);
      else process.stdout.write(`${line}\n`);
    }
  }
  if (result.code === 1) {
    process.stderr.write('\nerror: the snapshot still contains sensitive material; nothing was committed\n');
  } else if (result.code === 2) {
    process.stderr.write('\nerror: the snapshot could not be verified; nothing was committed\n');
  }
  return result.code;
}

if (require.main === module) {
  process.exitCode = main(process.argv.slice(2));
}

module.exports = { listFiles, isForbiddenPath, isSampleEnvFile, verify };
