'use strict';

// Behavioural tests for scripts/check-secrets.js.
//
// The scanner is part of `npm run check`, so its own failure modes matter as
// much as its findings: a rule that stops matching, a rule that cries wolf on
// documentation, an allowlist that can be reused for different content, and a
// report that echoes the secret it found.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const { RULES, scanText, scanTree, scanHistory, applyAllowlist, selftest, canaries, fingerprint } = require('../scripts/check-secrets');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'check-secrets.js');
const ROOT = path.join(__dirname, '..');

function tempDirectory(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('every detection rule still matches its own synthetic canary', () => {
  assert.deepEqual(selftest(), []);
  for (const [rule, sample] of canaries()) {
    const hits = scanText(sample, { file: 'canary' });
    assert.ok(hits.some((hit) => hit.rule === rule), `rule ${rule} did not match its canary`);
  }
});

test('documentation, placeholders and environment references are not findings', () => {
  const benign = [
    'GEMINI_API_KEY=',
    'DISCORD_TOKEN=',
    'DISCORD_TOKEN="${DISCORD_TOKEN}"',
    'GEMINI_API_KEY=<your key here>',
    'const token = process.env.DISCORD_TOKEN;',
    'if (this.env.TINYFISH_API_KEY) env.TINYFISH_API_KEY = this.env.TINYFISH_API_KEY;',
    'const PLACEHOLDER = "PLACEHOLDER_VALUE_0123456789";',
    'cd C:\\fembot && npm ci',
    'The archive extracts to C:\\Users\\Owner\\Downloads and /home/user/project.',
    'Send reports to maintainer@example.com or fembot@users.noreply.github.com.',
    'Allowed image hosts include cdn.donmai.us and cdn.discordapp.com.',
  ].join('\n');
  assert.deepEqual(scanText(benign, { file: 'docs/example.md' }), []);
});

test('the current tracked tree contains no secret shape and no personal path', () => {
  // This is the check that runs in `npm run check`: the repository itself must
  // stay clean, not only the synthetic samples.
  assert.deepEqual(scanTree(ROOT), [], 'the tracked tree must scan clean');
});

test('a token hidden in non-text bytes is still found', () => {
  const directory = tempDirectory('fembot-scan-binary-');
  try {
    const [rule, sample] = canaries().find(([name]) => name === 'discord-bot-token');
    // PNG-like header with NUL bytes: a text-only scanner calls this binary and
    // skips it, which is exactly how an embedded token travels unnoticed.
    const payload = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]),
      Buffer.from(`\n${sample}\n`, 'utf8'),
      Buffer.from([0x00, 0x00, 0x00, 0x00]),
    ]);
    fs.writeFileSync(path.join(directory, 'preview.png'), payload);
    const hits = scanTree(directory);
    assert.ok(hits.some((hit) => hit.rule === rule), 'binary content was skipped');
    assert.equal(hits.find((hit) => hit.rule === rule).file, 'preview.png');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a deleted secret stays visible in history while the tree is clean', () => {
  const directory = tempDirectory('fembot-scan-history-');
  const run = (...args) => execFileSync('git', ['-C', directory, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const [, sample] = canaries().find(([name]) => name === 'google-api-key');
    run('init', '-q');
    run('config', 'user.email', 'scanner@example.com');
    run('config', 'user.name', 'Scanner Test');
    fs.writeFileSync(path.join(directory, 'config.txt'), `GEMINI=${sample}\n`);
    run('add', '-A');
    run('commit', '-qm', 'add configuration');
    fs.rmSync(path.join(directory, 'config.txt'));
    run('add', '-A');
    run('commit', '-qm', 'remove configuration');

    assert.deepEqual(scanTree(directory), [], 'the working tree no longer has the file');
    const history = scanHistory(directory);
    assert.ok(history.some((hit) => hit.rule === 'google-api-key'), 'history scan missed the deleted secret');
    assert.ok(history.every((hit) => hit.commit && hit.commit.length === 9), 'history findings name the commit');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the report never echoes the value it found', () => {
  const directory = tempDirectory('fembot-scan-redaction-');
  try {
    const [, sample] = canaries().find(([name]) => name === 'google-api-key');
    fs.writeFileSync(path.join(directory, 'leaked.txt'), `key=${sample}\n`);
    let output;
    let failed = false;
    try {
      output = execFileSync(process.execPath, [SCRIPT, `--root=${directory}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      failed = true;
      output = String(error.stdout ?? '');
    }
    assert.equal(failed, true, 'a finding must fail the check');
    assert.ok(!output.includes(sample), 'the matched value must not be printed');
    assert.match(output, /google-api-key/);
    assert.match(output, /leaked\.txt:1/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('an allowlist entry covers one reviewed value and nothing else', () => {
  const [, sample] = canaries().find(([name]) => name === 'slack-token');
  const findings = scanText(`SLACK=${sample}`, { file: 'scripts/example.md' });
  assert.equal(findings.length, 1);
  const entries = { 'scripts/example.md': [{ rule: 'slack-token', fingerprint: findings[0].fingerprint, reason: 'documentation sample' }] };

  const reviewed = applyAllowlist(findings, entries);
  assert.equal(reviewed.remaining.length, 0);
  assert.equal(reviewed.allowed.length, 1);
  assert.equal(reviewed.stale.length, 0);

  // Same file, same rule, different value: the pinned fingerprint no longer
  // matches, so the new content is a finding, not an accepted edit.
  const rotated = scanText(`SLACK=${sample.slice(0, -1)}${sample.endsWith('A') ? 'B' : 'A'}`, { file: 'scripts/example.md' });
  const afterRotation = applyAllowlist(rotated, entries);
  assert.equal(afterRotation.remaining.length, 1, 'a changed value must not inherit the exception');
  assert.equal(afterRotation.stale.length, 1, 'the reviewed entry is now stale and must be reported');

  // An entry for a file that no longer has the pattern is stale as well.
  const empty = applyAllowlist([], entries);
  assert.equal(empty.stale.length, 1);
});

test('fingerprints are stable, so an exception cannot follow a value around', () => {
  assert.equal(fingerprint('abc'), fingerprint('abc'));
  assert.notEqual(fingerprint('abc'), fingerprint('abd'));
  assert.match(fingerprint('abc'), /^[0-9a-f]{12}$/u);
  // Rule names are the vocabulary of the report; a silent rename would make old
  // allowlist entries meaningless.
  const names = RULES.map((rule) => rule.name).sort();
  assert.deepEqual(names, [...new Set(names)], 'rule names must be unique');
  assert.ok(names.includes('discord-bot-token') && names.includes('windows-user-path'));
});

test('the scanner finds nothing to complain about in its own source', () => {
  const source = fs.readFileSync(SCRIPT, 'utf8');
  assert.deepEqual(scanText(source, { file: 'scripts/check-secrets.js' }), [], 'the scanner must not trip on itself');
});

// ------------------------------------------------------- private denylist ----

function runCli(args) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

const PRIVATE_ACCOUNT = ['acme', 'private', 'org'].join('-');

test('an optional denylist finds private identifiers without printing them', () => {
  const directory = tempDirectory('fembot-scan-denylist-');
  const denyFile = path.join(tempDirectory('fembot-denylist-'), '.privacy-denylist');
  try {
    fs.writeFileSync(path.join(directory, 'leak.md'), `see ${PRIVATE_ACCOUNT} for context\n`);
    fs.writeFileSync(denyFile, `${PRIVATE_ACCOUNT}\n`);
    const result = runCli(['--root', directory, '--denylist', denyFile, '--json']);
    assert.equal(result.status, 1);
    const report = JSON.parse(result.stdout);
    const finding = report.findings.find((item) => item.rule === 'private-identifier');
    assert.equal(finding.file, 'leak.md');
    assert.equal(finding.line, 1);
    assert.match(finding.fingerprint, /^[0-9a-f]{12}$/);
    assert.ok(!result.stdout.includes(PRIVATE_ACCOUNT), 'the report must not echo the identifier it found');
    assert.ok(!result.stderr.includes(PRIVATE_ACCOUNT));
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(path.dirname(denyFile), { recursive: true, force: true });
  }
});

test('a requested denylist that cannot be read fails closed', () => {
  const directory = tempDirectory('fembot-scan-nodenylist-');
  try {
    fs.writeFileSync(path.join(directory, 'a.js'), "'use strict';\n");
    const result = runCli(['--root', directory, '--denylist', path.join(directory, 'absent')]);
    assert.equal(result.status, 2, 'silently skipping the check would verify nothing');
    assert.match(result.stderr, /cannot be read/u);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a clean tree passes with a denylist configured', () => {
  const directory = tempDirectory('fembot-scan-cleandenylist-');
  const denyFile = path.join(tempDirectory('fembot-denylist-'), '.privacy-denylist');
  try {
    fs.writeFileSync(path.join(directory, 'a.js'), "'use strict';\n// nothing private here\n");
    fs.writeFileSync(denyFile, `${PRIVATE_ACCOUNT}\n`);
    assert.equal(runCli(['--root', directory, '--denylist', denyFile]).status, 0);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
    fs.rmSync(path.dirname(denyFile), { recursive: true, force: true });
  }
});
