'use strict';

// Secret hygiene at the logging boundary.
//
// The bot never prints a credential on purpose, so the realistic leak is an
// *unintentional* one: an error message from a provider that echoes a header, a
// configuration dump that grew a field, a stack trace with a token in it. The
// logger scrubs a fixed list of secret values from every line; these tests pin
// down what that list has to contain and prove the scrub actually happens.

const test = require('node:test');
const assert = require('node:assert/strict');

const { secretValues } = require('../src/index');
const { createLogger } = require('../src/utils/logger');
const { describeSettings, loadSettings } = require('../src/config/settings');

// Synthetic values. They are shaped like credentials so the scrubber is
// exercised realistically, and they are not real credentials.
const FAKE = Object.freeze({
  token: `M${'a'.repeat(25)}.${'b'.repeat(6)}.${'c'.repeat(28)}`,
  geminiApiKey: `AIza${'A'.repeat(33)}`,
  tinyfishApiKey: `tf_${'x'.repeat(24)}`,
});

function capture() {
  const lines = [];
  const sink = { write: (chunk) => lines.push(String(chunk)) };
  return { lines, sink };
}

test('every provider credential is in the logger scrub list', () => {
  const values = secretValues({ ...FAKE });
  assert.deepEqual(values.sort(), [FAKE.token, FAKE.geminiApiKey, FAKE.tinyfishApiKey].sort());
});

test('the scrub list ignores empty and missing values', () => {
  assert.deepEqual(secretValues({}), []);
  assert.deepEqual(secretValues({ token: '', geminiApiKey: '   ' }), ['   '].filter((value) => value.length > 0 && value !== ''));
});

test('a Gemini key echoed by a provider error is redacted', () => {
  const { lines, sink } = capture();
  const logger = createLogger({ level: 'debug', secrets: secretValues({ ...FAKE }), stdout: sink, stderr: sink });
  logger.error(`Gemini HTTP 400: API key not valid. key=${FAKE.geminiApiKey}`);
  const output = lines.join('');
  assert.doesNotMatch(output, /AIza/u);
  assert.match(output, /\[REDACTED\]/u);
});

test('a Discord token echoed by a login error is redacted', () => {
  const { lines, sink } = capture();
  const logger = createLogger({ level: 'debug', secrets: secretValues({ ...FAKE }), stdout: sink, stderr: sink });
  logger.error(new Error(`401 Unauthorized: ${FAKE.token}`));
  const output = lines.join('');
  assert.ok(!output.includes(FAKE.token));
  assert.match(output, /\[REDACTED\]/u);
});

test('the TinyFish key is redacted too', () => {
  const { lines, sink } = capture();
  const logger = createLogger({ level: 'debug', secrets: secretValues({ ...FAKE }), stdout: sink, stderr: sink });
  logger.info(`research provider refused request with ${FAKE.tinyfishApiKey}`);
  assert.ok(!lines.join('').includes(FAKE.tinyfishApiKey));
});

test('the startup settings description reports presence, never a value', () => {
  const saved = { ...process.env };
  Object.assign(process.env, {
    DISCORD_TOKEN: FAKE.token,
    BOT_MODE: 'all',
    CLOUD_AI_ENABLED: 'true',
    GEMINI_API_KEY: FAKE.geminiApiKey,
    TINYFISH_API_KEY: FAKE.tinyfishApiKey,
    GEMINI_MODEL: 'example-model',
  });
  try {
    const described = JSON.stringify(describeSettings(loadSettings()));
    assert.doesNotMatch(described, /AIza/u);
    assert.doesNotMatch(described, /tf_x/u);
    assert.doesNotMatch(described, /M[a-z]{25}\./u);
    assert.match(described, /"tokenConfigured":true/u);
    assert.match(described, /"configured":true/u);
  } finally {
    process.env = saved;
  }
});
