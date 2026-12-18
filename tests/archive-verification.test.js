'use strict';

// Both repository checks must work on a plain directory, not only on a checkout.
//
// The first thing a reviewer does with the released archive is unpack it and run
// the documented commands. An extracted archive has no `.git`, so a check that
// shells out to `git ls-files` and stops when git says "not a repository" turns
// the documented verification into a stack trace. These tests run the two checks
// against temporary directories that were never repositories, and prove that the
// directory fallback still scans the files instead of silently scanning nothing.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { canaries } = require('../scripts/check-secrets');

const ROOT = path.resolve(__dirname, '..');
const ENGLISH = path.join(ROOT, 'scripts', 'check-english-only.js');
const SECRETS = path.join(ROOT, 'scripts', 'check-secrets.js');
// A Cyrillic word, assembled from code points so this file stays English-only.
const CYRILLIC = String.fromCodePoint(0x041f, 0x0440, 0x0438, 0x0432, 0x0435, 0x0442);
// The sample values live in the scanner's own canary table: a literal token in a
// test file would itself be a finding when the tree is scanned.
const SAMPLE = canaries().find(([rule]) => rule === 'discord-bot-token')[1];

function plainDirectory(files) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-archive-'));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(directory, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  return directory;
}

function run(script, directory, ...args) {
  return spawnSync(process.execPath, [script, '--root', directory, ...args], {
    cwd: os.tmpdir(),
    encoding: 'utf8',
  });
}

test('the English-only check passes on an unpacked archive with no git index', () => {
  const directory = plainDirectory({
    'README.md': '# FemBot\n\nA local-first Discord bot.\n',
    'src/index.js': "console.log('hello');\n",
  });
  const result = run(ENGLISH, directory, '--strict', '--json');
  assert.equal(result.stderr, '', 'the check must not print git complaints when it recovers');
  const report = JSON.parse(result.stdout);
  assert.equal(report.scanned, 2, 'the directory walk must scan the files, not an empty list');
  assert.deepEqual(report.violations, []);
  assert.equal(result.status, 0);
});

test('the English-only check still finds text in a directory with no git index', () => {
  const directory = plainDirectory({
    'docs/notes.md': `# Note\n\n${CYRILLIC}\n`,
  });
  const result = run(ENGLISH, directory, '--strict', '--json');
  const report = JSON.parse(result.stdout);
  assert.equal(result.status, 1, 'a violation must fail even without a repository');
  assert.equal(report.violations.length, 1);
  assert.equal(report.violations[0].file, 'docs/notes.md');
});

test('the secret scan passes on an unpacked archive with no git index', () => {
  const directory = plainDirectory({
    '.env.example': 'DISCORD_TOKEN=\nGEMINI_API_KEY=\n',
    'package.json': '{"name":"archive","version":"1.0.0"}\n',
  });
  const result = run(SECRETS, directory);
  assert.equal(result.stderr, '', 'the check must not print git complaints when it recovers');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /scanned 2 tracked file\(s\)/);
});

test('the secret scan still reports a finding in a directory with no git index', () => {
  const directory = plainDirectory({ 'config/notes.txt': `token = ${SAMPLE}\n` });
  const result = run(SECRETS, directory);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /discord-bot-token/);
  assert.ok(!result.stdout.includes(SAMPLE), 'the report must never echo the value');
});

test('the directory walk skips installed packages and the runtime data directory', () => {
  const directory = plainDirectory({
    'src/app.js': "module.exports = 'ok';\n",
    'node_modules/some-package/index.js': `const token = '${SAMPLE}';\n`,
    'data/fembot.db': `token=${SAMPLE}\n`,
  });
  const result = run(SECRETS, directory);
  assert.equal(result.status, 0, 'dependencies and runtime data are not part of the archive');
  assert.match(result.stdout, /scanned 1 tracked file\(s\)/);
});
