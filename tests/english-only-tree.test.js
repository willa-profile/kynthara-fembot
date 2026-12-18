'use strict';

// The repository itself must pass the English-only check.
//
// `scripts/check-english-only.js` is covered by its own unit tests against
// temporary repositories; this test runs the same check on the real checkout, so
// a new Russian string in developer text fails `npm test` even when nobody runs
// `npm run check`. Runtime language data lives in
// `scripts/english-only-exceptions.json`, where every entry needs a written
// justification.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const SCRIPT = path.join(ROOT, 'scripts', 'check-english-only.js');

test('the tracked tree is English-only outside justified exceptions', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--strict', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.violations, [],
    'non-English developer text found; translate it or add a justified exception');
  assert.deepEqual(report.staleExceptions, [],
    'an exception no longer matches any file; remove it');
  assert.equal(result.status, 0);
  assert.ok(report.scanned > 100, 'the check must scan the repository, not an empty list');
});

test('every exception has a reviewed ceiling, and none is exceeded', () => {
  const result = spawnSync(process.execPath, [SCRIPT, '--strict', '--json'], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  const report = JSON.parse(result.stdout);
  assert.ok(report.allowed.length > 100, 'the exception list must be read, not skipped');
  assert.deepEqual(report.baselines.growth, [],
    'an excepted file grew past its reviewed baseline; justify it and run --update-baselines');
  assert.deepEqual(report.baselines.unmeasured, [],
    'an excepted file has no baseline, so growth in it would be invisible');
  for (const entry of report.allowed) {
    assert.ok(entry.category, `${entry.file} needs a category`);
    assert.ok(Number.isInteger(entry.baseline) && entry.baseline > 0, `${entry.file} needs a positive baseline`);
  }
});
