'use strict';

// Public-snapshot canary tests.
//
// `scripts/prepare-public-snapshot.sh` plus `scripts/verify-snapshot.js` are the
// only thing standing between the private working tree and a public repository,
// so they are tested with synthetic values only: a fake account name, a fake
// repository name, a fake token shape, a fake home directory. Nothing here
// contains a real identifier, and nothing copies one in — the real list lives in
// an untracked `.privacy-denylist`, which is exactly the property these tests
// check.
//
// The script is bash and therefore POSIX-only; on Windows the cases are skipped
// rather than faked, because a green test that never ran the script would be
// worse than no test.

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'prepare-public-snapshot.sh');
const VERIFIER = path.join(ROOT, 'scripts', 'verify-snapshot.js');
const SKIP = process.platform === 'win32' ? 'the snapshot script is POSIX-only' : false;

// Synthetic identifiers. The real ones are in the untracked denylist of the
// private checkout and never appear in this repository.
const DENY_ACCOUNT = ['acme', 'private', 'org'].join('-');
const DENY_REPO = ['secret', 'project', 'x'].join('-');
const DENYLIST_TEXT = `# synthetic denylist for tests\n${DENY_ACCOUNT}\n${DENY_REPO}\n`;

// Shapes, not secrets: the repetition is deliberate so no scanner can mistake
// these strings for a live credential.
const FAKE_TOKEN = `${'M'}${'a'.repeat(25)}.${'b'.repeat(6)}.${'c'.repeat(28)}`;
const FAKE_GOOGLE_KEY = `AI${'za'}${'A'.repeat(33)}`;
const FAKE_HF_TOKEN = `hf_${'Q'.repeat(34)}`;
const FAKE_HOME = `${'C'}:${'\\'}Users${'\\'}RealName${'\\'}project${'\\'}src${'\\'}index.js`;

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-canary-'));
}

function git(dir, ...args) {
  return execFileSync('git', args, {
    cwd: dir,
    stdio: 'pipe',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Canary',
      GIT_AUTHOR_EMAIL: 'canary@example.com',
      GIT_COMMITTER_NAME: 'Canary',
      GIT_COMMITTER_EMAIL: 'canary@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

/**
 * A synthetic repository. `denylist` is written after the commit on purpose: the
 * real file is untracked, and a tracked one must be refused by the script.
 */
/**
 * The release tooling itself, as a snapshot contains it. The exporter re-runs
 * the snapshot's own checks at the end, so a fixture without them is not a
 * realistic snapshot. The exception list is trimmed to the files that exist in
 * the fixture: the copied `scripts/` directory carries Cyrillic in exactly the
 * files the real list already exempts, and entries for absent paths would be
 * reported as stale.
 */
const EXCEPTIONS_PATH = 'scripts/english-only-exceptions.json';

function toolingFiles() {
  const out = {};
  const walk = (relative) => {
    const absolute = path.join(ROOT, relative);
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      const child = `${relative}/${entry.name}`;
      if (entry.isDirectory()) walk(child);
      else out[child] = fs.readFileSync(path.join(ROOT, child), 'utf8');
    }
  };
  // `src/security` is tooling too: the secret scan and the runtime redactor read
  // one rule table, and the scan cannot run without the module that holds it.
  walk('scripts');
  walk('src/security');
  return out;
}

/** Keep only the exception entries whose files this fixture actually contains. */
function trimExceptions(contents) {
  const source = contents[EXCEPTIONS_PATH];
  if (!source) return;
  const parsed = JSON.parse(source);
  const paths = {};
  for (const [key, reason] of Object.entries(parsed.paths ?? {})) {
    if (Object.hasOwn(contents, key)) paths[key] = reason;
  }
  contents[EXCEPTIONS_PATH] = `${JSON.stringify({ ...parsed, paths }, null, 2)}\n`;
}

function makeRepo(files, { denylist = DENYLIST_TEXT, trackDenylist = false, withTooling = true } = {}) {
  const dir = tempDir();
  git(dir, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, 'README.md'), '# canary\n');
  const contents = withTooling ? { ...files, ...toolingFiles() } : { ...files };
  if (withTooling) trimExceptions(contents);
  for (const [relative, content] of Object.entries(contents)) {
    const target = path.join(dir, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  }
  if (denylist !== null && trackDenylist) fs.writeFileSync(path.join(dir, '.privacy-denylist'), denylist);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'canary');
  if (denylist !== null && !trackDenylist) fs.writeFileSync(path.join(dir, '.privacy-denylist'), denylist);
  return dir;
}

function runSnapshot(sourceDir, extraArgs = ['--skip-gitleaks']) {
  const outDir = path.join(tempDir(), 'out');
  const result = spawnSync('bash', [SCRIPT, ...extraArgs, 'main', outDir], {
    cwd: sourceDir,
    encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1' },
  });
  return { ...result, outDir };
}

function runVerifier(root, args) {
  return spawnSync(process.execPath, [VERIFIER, '--root', root, ...args], {
    encoding: 'utf8',
  });
}

function cleanup(...dirs) {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
}

/** A fake Gitleaks that reports the pinned version and a chosen verdict. */
function gitleaksStub({ version = '8.28.0', findings = [] } = {}) {
  const dir = tempDir();
  const binary = path.join(dir, 'gitleaks');
  fs.writeFileSync(binary, `#!/usr/bin/env bash
if [ "\${1:-}" = "version" ]; then
  echo "${version}"
  exit 0
fi
cat <<'JSON'
${JSON.stringify(findings, null, 2)}
JSON
`);
  fs.chmodSync(binary, 0o755);
  return { dir, binary };
}

// --------------------------------------------------------------- refuses ----

const blocked = [
  ['a tracked env.txt', { 'env.txt': 'DISCORD_TOKEN=redacted-for-canary\n' }],
  ['a tracked .env', { '.env': 'DISCORD_TOKEN=redacted-for-canary\n' }],
  ['a nested .env', { 'config/.env': 'DISCORD_TOKEN=redacted-for-canary\n' }],
  ['a tracked data directory', { 'data/state.json': '{"token":"redacted"}\n' }],
  ['a token-shaped string in documentation', { 'docs/leak.md': `token: ${FAKE_TOKEN}\n` }],
  ['a Google-key-shaped string', { 'docs/leak.md': `key: ${FAKE_GOOGLE_KEY}\n` }],
  ['a Hugging Face token shape', { 'docs/leak.md': `key: ${FAKE_HF_TOKEN}\n` }],
  ['a personal Windows home path', { 'docs/leak.md': `${FAKE_HOME}\n` }],
  ['the synthetic private account', { 'docs/leak.md': `see the ${DENY_ACCOUNT} fork\n` }],
  ['the synthetic private repository', { 'docs/leak.md': `clone ${DENY_REPO} first\n` }],
  ['a database file', { 'copy.sqlite': 'SQLite format 3\0' }],
];

for (const [label, files] of blocked) {
  test(`snapshot refuses ${label}`, { skip: SKIP }, () => {
    const repo = makeRepo(files);
    const { status, stderr, outDir } = runSnapshot(repo);
    cleanup(repo, outDir);
    assert.equal(status, 1, 'the script must fail closed');
    assert.match(stderr, /sensitive material/);
    assert.ok(!stderr.includes(DENY_ACCOUNT), 'the report must not echo the identifier');
  });
}

test('a token hidden inside binary bytes is refused', { skip: SKIP }, () => {
  const payload = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(`comment ${FAKE_TOKEN}`),
    Buffer.from([0x00, 0xff, 0xfe]),
  ]);
  const repo = makeRepo({ 'assets/preview.png': payload });
  const { status, stderr, outDir } = runSnapshot(repo);
  cleanup(repo, outDir);
  assert.equal(status, 1);
  assert.match(stderr, /preview\.png/);
  assert.ok(!stderr.includes(FAKE_TOKEN), 'a detected credential must never be printed');
});

// ------------------------------------------------------- denylist policy ----

test('a missing denylist stops the run before anything is exported', { skip: SKIP }, () => {
  const repo = makeRepo({ 'src/index.js': "console.log('hello');\n" }, { denylist: null });
  const { status, stderr, outDir } = runSnapshot(repo);
  cleanup(repo, outDir);
  assert.equal(status, 2, 'no denylist means the release checks cannot run');
  assert.match(stderr, /denylist/);
});

test('an empty denylist is refused', { skip: SKIP }, () => {
  const repo = makeRepo({ 'src/index.js': "console.log('hello');\n" }, { denylist: '# nothing here\n\n' });
  const { status, stderr, outDir } = runSnapshot(repo);
  cleanup(repo, outDir);
  assert.equal(status, 2);
  assert.match(stderr, /no entries|denylist/);
});

test('a tracked denylist is refused, because it would be published', { skip: SKIP }, () => {
  const repo = makeRepo({ 'src/index.js': "console.log('hello');\n" }, { trackDenylist: true });
  const { status, stderr, outDir } = runSnapshot(repo);
  cleanup(repo, outDir);
  assert.equal(status, 2);
  assert.match(stderr, /tracked by Git/);
});

test('the verifier refuses to run without a denylist instead of passing', () => {
  const dir = tempDir();
  fs.writeFileSync(path.join(dir, 'README.md'), '# clean\n');
  const result = runVerifier(dir, ['--skip-gitleaks']);
  cleanup(dir);
  assert.equal(result.status, 2, 'a check that cannot run must not return success');
  assert.match(result.stderr, /denylist/);
});

// -------------------------------------------------------------- accepts -----

test('nested and root .env.example files are accepted', { skip: SKIP }, () => {
  const repo = makeRepo({
    '.env.example': 'DISCORD_TOKEN=\nGEMINI_API_KEY=\n',
    'config/.env.example': 'OLLAMA_URL=http://127.0.0.1:11434\n',
  });
  const { status, stderr, outDir } = runSnapshot(repo);
  try {
    assert.equal(status, 0, stderr);
    assert.ok(fs.existsSync(path.join(outDir, 'config', '.env.example')));
  } finally {
    cleanup(repo, outDir);
  }
});

test('a clean tree produces one commit, no remote, and no denylist', { skip: SKIP }, () => {
  const repo = makeRepo({ 'src/index.js': "console.log('hello');\n" });
  const { status, stderr, outDir } = runSnapshot(repo);
  try {
    assert.equal(status, 0, stderr);
    const out = (args) => execFileSync('git', args, { cwd: outDir, encoding: 'utf8', stdio: 'pipe' }).trim();
    assert.equal(out(['rev-list', '--count', 'HEAD']), '1');
    assert.equal(out(['remote']), '');
    assert.equal(out(['tag']), '');
    assert.notEqual(spawnSync('git', ['cat-file', '-e', 'HEAD~1'], { cwd: outDir }).status, 0,
      'the snapshot must have no parent commit');
    assert.ok(fs.existsSync(path.join(outDir, 'src', 'index.js')));
    assert.ok(fs.existsSync(path.join(outDir, 'README.md')));
    assert.ok(!fs.existsSync(path.join(outDir, '.privacy-denylist')),
      'the denylist is local and must never be exported');
    assert.ok(!out(['ls-files']).split('\n').includes('.privacy-denylist'),
      'the denylist must not be a tracked path in the snapshot');
  } finally {
    cleanup(repo, outDir);
  }
});

test('the exported tree matches git archive exactly', { skip: SKIP }, () => {
  const repo = makeRepo({
    'src/index.js': "console.log('hello');\n",
    'docs/note.md': '# note\n',
    'scripts/tool.sh': '#!/bin/sh\necho ok\n',
  });
  const { status, outDir } = runSnapshot(repo);
  try {
    assert.equal(status, 0);
    const expected = execFileSync('git', ['ls-tree', '-r', '--name-only', 'main'], { cwd: repo, encoding: 'utf8' })
      .trim().split('\n').sort();
    const actual = execFileSync('git', ['ls-files'], { cwd: outDir, encoding: 'utf8' })
      .trim().split('\n').sort();
    assert.deepEqual(actual, expected, 'the snapshot must contain the exported tree and nothing else');
  } finally {
    cleanup(repo, outDir);
  }
});

// --------------------------------------------------------------- gitleaks ---

test('a missing Gitleaks binary stops the release (fail closed)', { skip: SKIP }, () => {
  const repo = makeRepo({ 'src/index.js': "console.log('hello');\n" });
  const { status, stderr, outDir } = runSnapshot(repo, [
    '--gitleaks-bin', path.join(tempDir(), 'does-not-exist'),
  ]);
  cleanup(repo, outDir);
  assert.equal(status, 2);
  assert.match(stderr, /gitleaks/);
});

test('a Gitleaks version different from the pin is refused', { skip: SKIP }, () => {
  const stub = gitleaksStub({ version: '8.18.0' });
  const repo = makeRepo({ 'src/index.js': "console.log('hello');\n" });
  const { status, stderr, outDir } = runSnapshot(repo, ['--gitleaks-bin', stub.binary]);
  cleanup(repo, outDir, stub.dir);
  assert.equal(status, 2);
  assert.match(stderr, /8\.28\.0/);
});

test('a clean pinned Gitleaks run lets the snapshot through', { skip: SKIP }, () => {
  const stub = gitleaksStub({ findings: [] });
  const repo = makeRepo({ 'src/index.js': "console.log('hello');\n" });
  const { status, stderr, outDir } = runSnapshot(repo, ['--gitleaks-bin', stub.binary]);
  cleanup(repo, outDir, stub.dir);
  assert.equal(status, 0, stderr);
});

test('a Gitleaks finding blocks the snapshot without printing the secret', { skip: SKIP }, () => {
  const secret = 'ultra-secret-value-that-must-not-be-printed';
  const stub = gitleaksStub({
    findings: [{ RuleID: 'generic-api-key', File: 'src/index.js', StartLine: 3, Secret: secret, Match: secret }],
  });
  const repo = makeRepo({ 'src/index.js': `console.log('hello');\n// ${secret}\n` });
  const { status, stderr, outDir } = runSnapshot(repo, ['--gitleaks-bin', stub.binary]);
  cleanup(repo, outDir, stub.dir);
  assert.equal(status, 1);
  assert.match(stderr, /gitleaks:generic-api-key/);
  assert.ok(!stderr.includes(secret), 'neither scanner may print the value it found');
});

// ------------------------------------------------------------ self-scans ----

test('the tooling contains none of the identifiers it protects', () => {
  const files = [
    SCRIPT,
    VERIFIER,
    path.join(ROOT, 'scripts', 'lib', 'denylist.js'),
    path.join(ROOT, 'scripts', 'lib', 'gitleaks.js'),
  ];
  for (const file of files) {
    const source = fs.readFileSync(file, 'utf8');
    assert.ok(!source.includes(DENY_ACCOUNT), `${path.basename(file)} must not hardcode a denylisted identifier`);
    assert.ok(!source.includes(DENY_REPO), `${path.basename(file)} must not hardcode a denylisted identifier`);
  }
});

test('a tree containing the tooling itself passes its own scan', { skip: SKIP }, () => {
  // The snapshot ships these files, so the scanner's own patterns and paths must
  // not look like findings: a false positive here would make the tooling
  // impossible to publish, and a "fix" would be to exclude the tooling.
  const files = {};
  for (const relative of [
    'scripts/prepare-public-snapshot.sh',
    'scripts/verify-snapshot.js',
    'scripts/check-secrets.js',
    'scripts/lib/denylist.js',
    'scripts/lib/gitleaks.js',
  ]) {
    files[relative] = fs.readFileSync(path.join(ROOT, relative), 'utf8');
  }
  const repo = makeRepo(files);
  const { status, stderr, outDir } = runSnapshot(repo);
  try {
    assert.equal(status, 0, stderr);
  } finally {
    cleanup(repo, outDir);
  }
});

test('a denylisted identifier in a scanned file is reported by file and line only', () => {
  const base = tempDir();
  const dir = path.join(base, 'tree');
  const denyFile = path.join(base, 'deny.txt');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'notes.md'), `first\nhere: ${DENY_ACCOUNT}\n`);
  fs.writeFileSync(denyFile, `${DENY_ACCOUNT}\n`);
  const result = runVerifier(dir, ['--denylist', denyFile, '--skip-gitleaks']);
  cleanup(base);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /notes\.md:2/);
  assert.ok(!result.stderr.includes(DENY_ACCOUNT));
  assert.ok(!result.stdout.includes(DENY_ACCOUNT));
});

test('the snapshot script never touches a remote', { skip: SKIP }, () => {
  // Instructions printed to the operator ("next steps: git push ...") are not
  // commands the script runs, so echo lines are excluded and only executable
  // lines are inspected.
  const source = fs.readFileSync(SCRIPT, 'utf8')
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .filter((line) => !/^\s*echo\b/.test(line))
    .join('\n');
  assert.doesNotMatch(source, /\bgit\s+push\b/u, 'the script must not push');
  assert.doesNotMatch(source, /\bgit\s+(?:remote\s+add|clone)\b/u, 'the script must not add a remote');
  assert.doesNotMatch(source, /\bgh\s+(?:release|repo)\b/u, 'the script must not publish anything');
});

test('a file larger than 8 MiB fails snapshot verification and prevents a commit', { skip: SKIP }, () => {
  const oversized = Buffer.alloc(8 * 1024 * 1024 + 1, 0x61);
  const repo = makeRepo({ 'oversized.bin': oversized });
  const { status, stderr, outDir } = runSnapshot(repo);
  try {
    assert.notEqual(status, 0, 'oversized file must fail snapshot export');
    assert.match(stderr, /oversized\.bin/);
    assert.match(stderr, /exceeds the \d+-byte scan limit/);
    assert.equal(fs.existsSync(path.join(outDir, '.git')), false, 'no snapshot commit may be created on failure');
  } finally {
    cleanup(repo, outDir);
  }
});

test('gitleaks dir invocation omits obsolete --no-git flag and parses JSON reports cleanly', { skip: SKIP }, () => {
  const gitleaks = require('../scripts/lib/gitleaks');
  const args = gitleaks.buildScanArgs('/tmp/example-root');
  assert.deepEqual(args, [
    'dir', '/tmp/example-root',
    '--redact',
    '--report-format', 'json',
    '--report-path', '-',
    '--exit-code', '0',
    '--log-level', 'error',
  ]);
  assert.equal(args.includes('--no-git'), false, '--no-git must not be passed to gitleaks dir');

  const dir = tempDir();
  const fakeBin = path.join(dir, 'gitleaks');
  fs.writeFileSync(
    fakeBin,
    `#!/bin/sh
if [ "$1" = "version" ]; then
  echo "8.28.0"
  exit 0
fi
for arg in "$@"; do
  if [ "$arg" = "--no-git" ]; then
    echo "Error: unknown flag: --no-git" >&2
    exit 1
  fi
done
echo '[{"RuleID":"generic-api-key","File":"sample.txt","StartLine":7,"Secret":"DO_NOT_LEAK"}]'
`,
    { mode: 0o755 },
  );
  try {
    const findings = gitleaks.scan(dir, { bin: fakeBin });
    assert.deepEqual(findings, [{ rule: 'gitleaks:generic-api-key', file: 'sample.txt', line: 7 }]);
  } finally {
    cleanup(dir);
  }
});

test('export-ignore excludes private prepare-public-snapshot.yml while keeping ci.yml and single-commit snapshot invariants', { skip: SKIP }, () => {
  const repo = makeRepo({
    '.gitattributes': '/.github/workflows/prepare-public-snapshot.yml export-ignore\n',
    '.github/workflows/prepare-public-snapshot.yml': 'name: Private snapshot builder\non:\n  workflow_dispatch:\n',
    '.github/workflows/ci.yml': 'name: CI\non:\n  push:\n',
  });
  const { status, stderr, outDir } = runSnapshot(repo);
  try {
    assert.equal(status, 0, stderr);
    assert.equal(
      fs.existsSync(path.join(outDir, '.github', 'workflows', 'prepare-public-snapshot.yml')),
      false,
      'private snapshot-builder workflow must be excluded from exported snapshot',
    );
    assert.equal(
      fs.existsSync(path.join(outDir, '.github', 'workflows', 'ci.yml')),
      true,
      'public ci.yml workflow must remain included in exported snapshot',
    );
    const commits = git(outDir, 'rev-list', '--all', '--count').toString('utf8').trim();
    const parents = git(outDir, 'rev-list', '--parents', '-n', '1', 'HEAD').toString('utf8').trim().split(/\s+/);
    assert.equal(commits, '1', 'snapshot must have exactly one commit');
    assert.equal(parents.length, 1, 'snapshot commit must have no parent');
  } finally {
    cleanup(repo, outDir);
  }
});
