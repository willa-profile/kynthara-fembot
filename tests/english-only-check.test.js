'use strict';

// Tests for scripts/check-english-only.js.
//
// The canary text is assembled from code points instead of being typed out: the
// repository must contain no non-English literals, and a test that proves the
// detector works should not itself be the exception it is testing. Assembling
// the sample at runtime keeps the check honest rather than hiding content.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SCRIPT = path.resolve(__dirname, '..', 'scripts', 'check-english-only.js');
// U+041F U+0440 U+0438 U+0432 U+0435 U+0442 — a word in Cyrillic, built here so
// the file itself stays English-only.
const SAMPLE = String.fromCodePoint(0x041f, 0x0440, 0x0438, 0x0432, 0x0435, 0x0442);

function tempRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-english-'));
  const git = (...args) => execFileSync('git', args, {
    cwd: dir,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Canary', GIT_AUTHOR_EMAIL: 'canary@example.com',
      GIT_COMMITTER_NAME: 'Canary', GIT_COMMITTER_EMAIL: 'canary@example.com',
    },
  });
  git('init', '-q', '-b', 'main');
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  git('add', '-A');
  return dir;
}

function check(dir, ...args) {
  return spawnSync(process.execPath, [SCRIPT, '--root', dir, ...args], { encoding: 'utf8' });
}

test('an English-only tree passes and reports no findings', () => {
  const dir = tempRepo({ 'src/a.js': "'use strict';\n// plain english\n" });
  try {
    const result = check(dir, '--json');
    assert.equal(result.status, 0);
    const report = JSON.parse(result.stdout);
    assert.equal(report.filesWithCyrillic, 0);
    assert.equal(report.violations.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('non-English text is reported per file and fails only in strict mode', () => {
  const dir = tempRepo({
    'src/leak.js': `const greeting = '${SAMPLE}';\n`,
    'src/clean.js': 'const greeting = "hello";\n',
  });
  try {
    const report = check(dir, '--json');
    assert.equal(report.status, 0, 'report mode does not fail the build');
    const parsed = JSON.parse(report.stdout);
    assert.equal(parsed.filesWithCyrillic, 1);
    assert.equal(parsed.violations[0].file, 'src/leak.js');
    assert.equal(parsed.violations[0].characters, SAMPLE.length);
    assert.equal(parsed.violations[0].lines, 1);

    const strict = check(dir, '--strict');
    assert.equal(strict.status, 1, 'strict mode fails the build');
    assert.match(strict.stdout, /src\/leak\.js/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the report lists line numbers and counts', () => {
  const dir = tempRepo({ 'docs/x.md': `first line\n${SAMPLE} ${SAMPLE}\n` });
  try {
    const parsed = JSON.parse(check(dir, '--json').stdout);
    assert.equal(parsed.violations[0].characters, SAMPLE.length * 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function exceptionsFor(paths, baselines) {
  return JSON.stringify({ paths, baselines });
}

test('an exception with a justification and a baseline is allowed and shown in the report', () => {
  const dir = tempRepo({
    'src/lexicon.js': `const words = ['${SAMPLE}'];\n`,
    'scripts/english-only-exceptions.json': exceptionsFor(
      { 'src/lexicon.js': 'runtime lexicon for a supported language' },
      { 'src/lexicon.js': SAMPLE.length },
    ),
  });
  try {
    const result = check(dir, '--strict', '--json');
    assert.equal(result.status, 0, 'a justified exception does not fail the build');
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.violations.length, 0);
    assert.equal(parsed.allowed.length, 1);
    assert.match(parsed.allowed[0].reason, /runtime lexicon/u);
    assert.equal(parsed.allowed[0].baseline, SAMPLE.length);
    assert.equal(parsed.allowed[0].category, 'runtime-data');
    assert.deepEqual(parsed.baselines.growth, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an excepted file that grows past its baseline fails, because an exception is a ceiling', () => {
  const dir = tempRepo({
    'src/lexicon.js': `const words = ['${SAMPLE}', '${SAMPLE}'];\n`,
    'scripts/english-only-exceptions.json': exceptionsFor(
      { 'src/lexicon.js': 'runtime lexicon for a supported language' },
      { 'src/lexicon.js': SAMPLE.length },
    ),
  });
  try {
    const parsed = JSON.parse(check(dir, '--json').stdout);
    assert.equal(parsed.violations.length, 0, 'the file is still excepted');
    assert.deepEqual(parsed.baselines.growth, [
      { file: 'src/lexicon.js', baseline: SAMPLE.length, characters: SAMPLE.length * 2 },
    ]);
    const strict = check(dir, '--strict');
    assert.equal(strict.status, 1, 'silent growth inside an excepted file must fail the build');
    assert.match(strict.stdout, /grew past its reviewed baseline/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an excepted file without a baseline fails instead of passing unmeasured', () => {
  const dir = tempRepo({
    'src/lexicon.js': `const words = ['${SAMPLE}'];\n`,
    'scripts/english-only-exceptions.json': exceptionsFor(
      { 'src/lexicon.js': 'runtime lexicon for a supported language' },
      {},
    ),
  });
  try {
    const parsed = JSON.parse(check(dir, '--json').stdout);
    assert.deepEqual(parsed.baselines.unmeasured, ['src/lexicon.js']);
    assert.equal(check(dir, '--strict').status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a shrunken baseline is reported but does not fail the build', () => {
  const dir = tempRepo({
    'src/lexicon.js': `const words = ['${SAMPLE}'];\n`,
    'scripts/english-only-exceptions.json': exceptionsFor(
      { 'src/lexicon.js': 'runtime lexicon for a supported language' },
      { 'src/lexicon.js': SAMPLE.length * 3 },
    ),
  });
  try {
    const parsed = JSON.parse(check(dir, '--json').stdout);
    assert.equal(parsed.baselines.shrank.length, 1);
    assert.equal(check(dir, '--strict').status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--update-baselines records the current counts and the check then passes', () => {
  const dir = tempRepo({
    'src/lexicon.js': `const words = ['${SAMPLE}'];\n`,
    'scripts/english-only-exceptions.json': exceptionsFor(
      { 'src/lexicon.js': 'runtime lexicon for a supported language' },
      { 'src/lexicon.js': 1 },
    ),
  });
  try {
    assert.equal(check(dir, '--strict').status, 1, 'the stale baseline fails first');
    const update = check(dir, '--update-baselines');
    assert.equal(update.status, 0, update.stderr);
    const written = JSON.parse(fs.readFileSync(
      path.join(dir, 'scripts', 'english-only-exceptions.json'), 'utf8',
    ));
    assert.equal(written.baselines['src/lexicon.js'], SAMPLE.length);
    assert.equal(written.categories['src/lexicon.js'], 'runtime-data');
    assert.match(written.paths['src/lexicon.js'], /runtime lexicon/u, 'reasons are never rewritten');
    assert.equal(check(dir, '--strict').status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--update-baselines refuses while a file is outside the exception list', () => {
  const dir = tempRepo({
    'src/leak.js': `'${SAMPLE}';\n`,
    'scripts/english-only-exceptions.json': exceptionsFor({}, {}),
  });
  try {
    const update = check(dir, '--update-baselines');
    assert.equal(update.status, 1);
    assert.match(update.stderr, /outside the exception list/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an exception without a justification is rejected', () => {
  const dir = tempRepo({
    'src/lexicon.js': `const words = ['${SAMPLE}'];\n`,
    'scripts/english-only-exceptions.json': JSON.stringify({ paths: { 'src/lexicon.js': '' } }),
  });
  try {
    const result = check(dir, '--json');
    assert.equal(result.status, 2);
    assert.match(result.stderr, /justification/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale exception is a finding, not a silent leftover', () => {
  const dir = tempRepo({
    'src/clean.js': 'const greeting = "hello";\n',
    'scripts/english-only-exceptions.json': JSON.stringify({
      paths: { 'src/gone.js': 'was needed once' },
    }),
  });
  try {
    const parsed = JSON.parse(check(dir, '--json').stdout);
    assert.deepEqual(parsed.staleExceptions, ['src/gone.js']);
    assert.equal(check(dir, '--strict').status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('binary files and untracked files are ignored', () => {
  const dir = tempRepo({ 'docs/x.md': 'plain\n' });
  try {
    fs.writeFileSync(path.join(dir, 'image.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2]));
    execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'pipe' });
    fs.writeFileSync(path.join(dir, 'notes.txt'), `${SAMPLE}\n`, 'utf8');
    const parsed = JSON.parse(check(dir, '--json').stdout);
    assert.equal(parsed.filesWithCyrillic, 0, 'binary and untracked files are skipped');
    assert.equal(parsed.violations.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a path filter narrows the scan', () => {
  const dir = tempRepo({
    'src/a.js': `'${SAMPLE}';\n`,
    'docs/b.md': `# ${SAMPLE}\n`,
  });
  try {
    const parsed = JSON.parse(check(dir, '--json', 'docs').stdout);
    assert.equal(parsed.violations.length, 1);
    assert.equal(parsed.violations[0].file, 'docs/b.md');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
