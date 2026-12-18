'use strict';

// Unit tests for the two helpers the release checks are built on:
// `scripts/lib/denylist.js` (private identifiers, kept outside the repository)
// and `scripts/lib/gitleaks.js` (the independent, pinned second scanner).
//
// The Gitleaks binary is not installed in CI, so the integration is driven
// through stub executables. That is deliberate: what is tested here is our
// handling of versions, output and failures, not Gitleaks' own rule set.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const denylist = require('../scripts/lib/denylist');
const gitleaks = require('../scripts/lib/gitleaks');

const SKIP_STUB = process.platform === 'win32' ? 'stub executables need a POSIX shell' : false;

const ACCOUNT = ['acme', 'private', 'org'].join('-');
const REPO = ['secret', 'project', 'x'].join('-');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-lib-'));
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/**
 * A fake Gitleaks: it answers `version` with the pinned version and prints
 * `report` for anything else, unless `body` replaces the whole script.
 */
function stubBinary({ report = '', version = gitleaks.GITLEAKS_VERSION, body = null } = {}) {
  const dir = tempDir();
  const binary = path.join(dir, 'gitleaks');
  const script = body ?? [
    '#!/usr/bin/env bash',
    `if [ "\${1:-}" = "version" ]; then echo "${version}"; exit 0; fi`,
    "cat <<'STUB_REPORT'",
    report,
    'STUB_REPORT',
  ].join('\n');
  write(binary, `${script}\n`);
  fs.chmodSync(binary, 0o755);
  return { dir, binary };
}

// ------------------------------------------------------------------ denylist --

test('the denylist parser ignores comments and blank lines and trims entries', () => {
  const { entries, problems } = denylist.parseDenylist([
    '# private identifiers',
    '',
    `  ${ACCOUNT}  `,
    `\t${REPO}\r`,
    '# trailing comment',
  ].join('\n'));
  assert.deepEqual(problems, []);
  assert.deepEqual(entries.map((entry) => entry.value), [ACCOUNT, REPO]);
  assert.deepEqual(entries.map((entry) => entry.source), [3, 4], 'the source line helps the owner fix the file');
});

test('the denylist parser rejects entries that would match everything or nothing', () => {
  const short = denylist.parseDenylist('ab\n');
  assert.equal(short.entries.length, 0);
  assert.match(short.problems[0], /shorter than 3 characters/);

  const long = denylist.parseDenylist(`${'x'.repeat(denylist.MAX_ENTRY_LENGTH + 1)}\n`);
  assert.equal(long.entries.length, 0);
  assert.match(long.problems[0], /longer than/);

  const control = denylist.parseDenylist(`ok-entry\nbad\u0000entry\n`);
  assert.deepEqual(control.entries.map((entry) => entry.value), ['ok-entry']);
  assert.match(control.problems[0], /control characters/);
});

test('a missing denylist is a failure, not an empty list', () => {
  const result = denylist.loadDenylist(path.join(tempDir(), 'absent'));
  assert.equal(result.ok, false);
  assert.match(result.reason, /cannot be read/);
  assert.ok(result.hint, 'the failure must tell the owner how to fix it');
});

test('an empty denylist is refused: it would verify nothing', () => {
  const dir = tempDir();
  const file = write(path.join(dir, '.privacy-denylist'), '# nothing yet\n\n');
  const result = denylist.loadDenylist(file);
  assert.equal(result.ok, false);
  assert.match(result.reason, /no entries/);
});

test('an invalid denylist reports every problem and no entries', () => {
  const dir = tempDir();
  const file = write(path.join(dir, '.privacy-denylist'), 'ab\nfirst-valid\n');
  const result = denylist.loadDenylist(file);
  assert.equal(result.ok, false);
  assert.equal(result.problems.length, 1);
});

test('a valid denylist loads with fingerprints instead of values', () => {
  const dir = tempDir();
  const file = write(path.join(dir, '.privacy-denylist'), `${ACCOUNT}\n${REPO}\n`);
  const result = denylist.loadDenylist(file);
  assert.equal(result.ok, true);
  assert.equal(result.entries.length, 2);
  assert.match(result.entries[0].fingerprint, /^[0-9a-f]{12}$/);
  assert.notEqual(result.entries[0].fingerprint, result.entries[1].fingerprint);
  // The values stay in memory, because matching needs them; everything that
  // leaves this module (findings, reports) carries the fingerprint only, which
  // is asserted by the scan tests below.
});

test('the scan is case-insensitive and reports file and line only', () => {
  const { entries } = denylist.parseDenylist(`${ACCOUNT}\n${REPO}\n`);
  const text = ['first line', `the ${ACCOUNT.toUpperCase()} account`, `both ${ACCOUNT} and ${REPO}`].join('\n');
  const findings = denylist.scanTextForEntries(text, entries, 'notes.md');
  assert.deepEqual(findings.map((finding) => finding.line), [2, 3, 3]);
  assert.ok(findings.every((finding) => finding.file === 'notes.md'));
  const serialized = JSON.stringify(findings);
  assert.ok(!serialized.includes(ACCOUNT) && !serialized.includes(REPO), 'a finding must never carry the value');
});

test('the scan survives Latin-1 text taken from binary data', () => {
  const { entries } = denylist.parseDenylist(`${ACCOUNT}\n`);
  // Latin-1 decoding of a PNG header plus a comment; the identifier spans no
  // line break, so the line number must still be exact.
  const buffer = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`comment: ${ACCOUNT}\n`),
    Buffer.from([0x00, 0xff]),
  ]);
  const findings = denylist.scanTextForEntries(buffer.toString('latin1'), entries, 'image.png');
  // Two newline bytes live inside the header, so the comment is on line 3: the
  // count has to follow the decoded bytes, not a guess about the format.
  assert.deepEqual(findings.map((finding) => finding.line), [3]);
});

test('an empty entry list finds nothing and does not throw', () => {
  assert.deepEqual(denylist.scanTextForEntries('anything at all', [], 'file'), []);
});

// ------------------------------------------------------------------ gitleaks --

test('a missing binary is reported as missing, so the caller can fail closed', () => {
  assert.throws(
    () => gitleaks.scan(tempDir(), { bin: path.join(tempDir(), 'gitleaks') }),
    (error) => error instanceof gitleaks.GitleaksError
      && error.code === 'gitleaks-missing'
      && error.message.includes(gitleaks.GITLEAKS_VERSION),
  );
});

test('a different Gitleaks version is refused instead of trusted', { skip: SKIP_STUB }, () => {
  const stub = stubBinary({ version: '8.18.0' });
  assert.throws(
    () => gitleaks.detect({ bin: stub.binary }),
    (error) => error.code === 'gitleaks-version' && error.message.includes('8.18.0'),
  );
});

test('the pinned version is accepted with an optional leading v', { skip: SKIP_STUB }, () => {
  const stub = stubBinary({ version: `v${gitleaks.GITLEAKS_VERSION}` });
  assert.deepEqual(gitleaks.detect({ bin: stub.binary }), {
    bin: stub.binary,
    version: gitleaks.GITLEAKS_VERSION,
  });
});

test('a report that is not JSON is an error, not an empty result', { skip: SKIP_STUB }, () => {
  const stub = stubBinary({ report: 'not json' });
  assert.throws(
    () => gitleaks.scan(tempDir(), { bin: stub.binary }),
    (error) => error.code === 'gitleaks-output',
  );
});

test('a JSON report that is not a list is an error too', { skip: SKIP_STUB }, () => {
  const stub = stubBinary({ report: '{"findings":[]}' });
  assert.throws(
    () => gitleaks.scan(tempDir(), { bin: stub.binary }),
    (error) => error.code === 'gitleaks-output',
  );
});

test('an empty report is no findings', { skip: SKIP_STUB }, () => {
  const stub = stubBinary();
  assert.deepEqual(gitleaks.scan(tempDir(), { bin: stub.binary }), []);
});

test('findings keep rule, file and line, and drop the secret', { skip: SKIP_STUB }, () => {
  const secret = 'value-that-must-never-be-printed';
  const report = JSON.stringify([{
    RuleID: 'generic-api-key',
    File: 'src/config.js',
    StartLine: 12,
    Secret: secret,
    Match: `key=${secret}`,
    Entropy: 4.2,
  }]);
  const stub = stubBinary({ report });
  const findings = gitleaks.scan(tempDir(), { bin: stub.binary });
  assert.deepEqual(findings, [{ rule: 'gitleaks:generic-api-key', file: 'src/config.js', line: 12 }]);
  assert.ok(!JSON.stringify(findings).includes(secret));
});

test('the redacting flags are passed to the binary', { skip: SKIP_STUB }, () => {
  // The stub records its arguments; `--redact` is what stops Gitleaks from
  // writing a matched value into its own report.
  const dir = tempDir();
  const log = path.join(dir, 'args.txt');
  const stub = stubBinary({
    body: [
      '#!/usr/bin/env bash',
      `if [ "\${1:-}" = "version" ]; then echo "${gitleaks.GITLEAKS_VERSION}"; exit 0; fi`,
      `printf '%s\\n' "$@" > '${log}'`,
    ].join('\n'),
  });
  gitleaks.scan(dir, { bin: stub.binary });
  const args = fs.readFileSync(log, 'utf8');
  for (const flag of ['dir', '--redact', '--report-format', 'json', '--exit-code', '0']) {
    assert.ok(args.includes(flag), `${flag} must be passed`);
  }
  assert.ok(!args.includes('--no-git'), '--no-git must not be passed to gitleaks dir');
});

test('GITLEAKS_BIN is honoured when no binary is passed explicitly', { skip: SKIP_STUB }, () => {
  const stub = stubBinary();
  const previous = process.env.GITLEAKS_BIN;
  process.env.GITLEAKS_BIN = stub.binary;
  try {
    assert.deepEqual(gitleaks.scan(tempDir()), []);
  } finally {
    if (previous === undefined) delete process.env.GITLEAKS_BIN;
    else process.env.GITLEAKS_BIN = previous;
  }
});
