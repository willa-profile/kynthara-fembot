'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const SETTINGS_SOURCE = path.join(REPO_ROOT, 'src', 'config', 'settings.js');
const KYNTHARA_SOURCE = path.join(REPO_ROOT, 'src', 'kynthara');
const NODE_MODULES = path.join(REPO_ROOT, 'node_modules');
const TOKEN_SENTINEL = 'PLACEHOLDER_TOKEN_NEVER_PRINT';
const CHANNEL_ID = '123456789012345678';

function makeProject(envFile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-config-'));
  fs.mkdirSync(path.join(dir, 'src', 'config'), { recursive: true });
  fs.copyFileSync(SETTINGS_SOURCE, path.join(dir, 'src', 'config', 'settings.js'));
  // settings.js reads KYNTHARA_* through src/kynthara/config.js; an isolated
  // project copy needs that module (and its constants) to load at all.
  fs.cpSync(KYNTHARA_SOURCE, path.join(dir, 'src', 'kynthara'), { recursive: true });
  if (envFile !== null) fs.writeFileSync(path.join(dir, '.env'), envFile, 'utf8');
  return dir;
}

function runSettings(dir, { env = {}, withDotenv = true, cwd = dir } = {}) {
  const childEnv = { ...process.env };
  for (const key of [
    'DISCORD_TOKEN', 'BOT_MODE', 'TEST_CHANNEL_ID', 'ALLOWED_CHANNEL_IDS',
    'AI_ENABLED', 'OLLAMA_URL', 'REPLY_DELAY_MIN', 'REPLY_DELAY_MAX',
  ]) {
    delete childEnv[key];
  }
  Object.assign(childEnv, env);

  if (withDotenv) childEnv.NODE_PATH = NODE_MODULES;
  else delete childEnv.NODE_PATH;

  const script = [
    `const settingsModule = require(${JSON.stringify(path.join(dir, 'src', 'config', 'settings.js'))});`,
    'const config = settingsModule.loadSettings();',
    'let validation = "valid";',
    'try { settingsModule.validateSettings(config); } catch (error) { validation = error.message; }',
    'process.stdout.write(JSON.stringify({',
    '  tokenConfigured: Boolean(config.token),',
    '  tokenMatchesPlaceholder: config.token === ' + JSON.stringify(TOKEN_SENTINEL) + ',',
    '  mode: config.mode,',
    '  testChannelIdConfigured: Boolean(config.testChannelId),',
    '  validation,',
    '}));',
  ].join('\n');

  return spawnSync(process.execPath, ['-e', script], {
    cwd,
    env: childEnv,
    encoding: 'utf8',
    timeout: 20_000,
  });
}

function parseResult(result) {
  assert.equal(result.error, undefined, String(result.error));
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  return JSON.parse(result.stdout);
}

test('configuration loads a filled .env without printing the token', () => {
  const dir = makeProject(`DISCORD_TOKEN=${TOKEN_SENTINEL}\nBOT_MODE=test\nTEST_CHANNEL_ID=${CHANNEL_ID}\n`);
  try {
    const result = runSettings(dir);
    const parsed = parseResult(result);

    assert.equal(parsed.tokenConfigured, true);
    assert.equal(parsed.testChannelIdConfigured, true);
    assert.equal(parsed.mode, 'test');
    assert.equal(parsed.validation, 'valid');
    assert.doesNotMatch(result.stdout, new RegExp(TOKEN_SENTINEL));
    assert.doesNotMatch(result.stderr, new RegExp(TOKEN_SENTINEL));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a UTF-8 BOM and CRLF line endings do not break .env parsing', () => {
  const dir = makeProject(`\uFEFFDISCORD_TOKEN=${TOKEN_SENTINEL}\r\nBOT_MODE=test\r\nTEST_CHANNEL_ID=${CHANNEL_ID}\r\n`);
  try {
    const parsed = parseResult(runSettings(dir));
    assert.equal(parsed.tokenConfigured, true);
    assert.equal(parsed.testChannelIdConfigured, true);
    assert.equal(parsed.validation, 'valid');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('.env is found regardless of the current working directory', () => {
  const dir = makeProject(`DISCORD_TOKEN=${TOKEN_SENTINEL}\nBOT_MODE=test\nTEST_CHANNEL_ID=${CHANNEL_ID}\n`);
  try {
    const result = runSettings(dir, { cwd: os.tmpdir() });
    const parsed = parseResult(result);

    assert.equal(parsed.tokenConfigured, true);
    assert.equal(parsed.testChannelIdConfigured, true);
    assert.equal(parsed.validation, 'valid');
    assert.doesNotMatch(result.stdout, new RegExp(TOKEN_SENTINEL));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the Windows project layout resolves .env at the project root', () => {
  const project = 'C:\\fembot-main\\fembot-main';
  const resolved = path.win32.resolve(project, 'src', 'config', '..', '..', '.env');
  assert.equal(resolved, path.win32.join(project, '.env'));
});

test('a missing .env produces validation errors, not a crash', () => {
  const dir = makeProject(null);
  try {
    const parsed = parseResult(runSettings(dir));

    assert.equal(parsed.tokenConfigured, false);
    assert.equal(parsed.testChannelIdConfigured, false);
    assert.match(parsed.validation, /DISCORD_TOKEN is not set/);
    assert.match(parsed.validation, /BOT_MODE=test requires TEST_CHANNEL_ID/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('invalid configuration values are reported precisely', () => {
  const dir = makeProject([
    `DISCORD_TOKEN=${TOKEN_SENTINEL}`,
    'BOT_MODE=test',
    'TEST_CHANNEL_ID=abc',
    'REPLY_DELAY_MIN=5000',
    'REPLY_DELAY_MAX=100',
    'AI_ENABLED=true',
    'OLLAMA_URL=not a url',
    '',
  ].join('\n'));
  try {
    const parsed = parseResult(runSettings(dir));

    assert.match(parsed.validation, /TEST_CHANNEL_ID does not look like/);
    assert.match(parsed.validation, /REPLY_DELAY_MIN must be less/);
    assert.match(parsed.validation, /OLLAMA_URL is not a valid URL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an unsupported BOT_MODE is rejected with the allowed list', () => {
  const dir = makeProject(`DISCORD_TOKEN=${TOKEN_SENTINEL}\nBOT_MODE=wrong\n`);
  try {
    const parsed = parseResult(runSettings(dir));
    assert.match(parsed.validation, /BOT_MODE must be one of: test, allowlist, all/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('an existing process.env value is not overwritten by .env', () => {
  const dir = makeProject(`DISCORD_TOKEN=${TOKEN_SENTINEL}\nBOT_MODE=test\nTEST_CHANNEL_ID=${CHANNEL_ID}\n`);
  try {
    const result = runSettings(dir, { env: { DISCORD_TOKEN: 'explicit-placeholder-token' } });
    const parsed = parseResult(result);

    assert.equal(parsed.tokenConfigured, true);
    assert.equal(parsed.tokenMatchesPlaceholder, false);
    assert.doesNotMatch(result.stdout, new RegExp(TOKEN_SENTINEL));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('missing dotenv reports the real dependency problem, not a missing token', () => {
  const dir = makeProject(`DISCORD_TOKEN=${TOKEN_SENTINEL}\nBOT_MODE=test\nTEST_CHANNEL_ID=${CHANNEL_ID}\n`);
  try {
    const result = runSettings(dir, { withDotenv: false });

    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Missing required dependency "dotenv"/);
    assert.match(result.stderr, /npm ci/);
    assert.doesNotMatch(result.stderr, /DISCORD_TOKEN is not set/);
    assert.doesNotMatch(result.stderr, new RegExp(TOKEN_SENTINEL));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
