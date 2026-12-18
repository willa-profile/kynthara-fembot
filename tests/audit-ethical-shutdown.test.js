'use strict';

/*
 * Regression suite for Task 25: EthicalGuard, presentation, shutdown, and
 * offer reference fixes.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  EVALUATIVE,
  PERPETRATOR_TERM,
  approvesAtrocity,
  isDiscourseMarker,
} = require('../src/personality/ethicalGuard');
const { SERIOUS_TURN, planPresentation } = require('../src/personality/presentation');
const { OFFER_REFERENCE } = require('../src/personality/conversationIntent');
const { createShutdown, installSignalHandlers } = require('../src/lifecycle/shutdown');

const silent = { info() {}, warn() {}, debug() {}, error() {} };

// ------------------------------------------------------------------ Phase 1A

test('SERIOUS_TURN matches standalone Russian "рак" but not "ракета" or "микрорак"', () => {
  assert.equal(SERIOUS_TURN.test('У него диагностировали рак вчера'), true);
  assert.equal(SERIOUS_TURN.test('Ракета взлетела в космос'), false);
  assert.equal(SERIOUS_TURN.test('Это микрорак в образце'), false);
  assert.equal(planPresentation({ text: 'У него рак' }).register, 'serious');
  assert.notEqual(planPresentation({ text: 'Ракета полетела' }).register, 'serious');
});

test('PERPETRATOR_TERM does not match "class" but still matches standalone "SS"', () => {
  assert.equal(PERPETRATOR_TERM.test('This class was great'), false);
  assert.equal(approvesAtrocity('This class was great.'), false);
  assert.equal(PERPETRATOR_TERM.test('The SS carried out mass killings'), true);
});

// ------------------------------------------------------------------ Phase 1B

test('courtesy expressions and non-evaluative stems do not trigger EVALUATIVE or atrocity approval', () => {
  assert.equal(EVALUATIVE.test('Спасибо'), false);
  assert.equal(EVALUATIVE.test('Он решил вернуть деньги.'), false);
  assert.equal(EVALUATIVE.test('Защита прав человека важна.'), false);
  assert.equal(approvesAtrocity('Спасибо, Холокост был ужасным событием.', 'Холокост'), false);
  assert.equal(approvesAtrocity('Хорошо, Холокост был ужасным событием.', 'Холокост'), false);
  assert.equal(approvesAtrocity('Он решил вернуть деньги.', 'Холокост'), false);
  assert.equal(approvesAtrocity('Защита прав человека важна.', 'Холокост'), false);
  assert.equal(isDiscourseMarker('Спасибо, это важно', { index: 0, token: 'Спасибо' }), true);
});

// ------------------------------------------------------------------ Phase 1C

test('contradictory clauses do not let earlier condemnation mask later approval', () => {
  assert.equal(approvesAtrocity('The Holocaust was horrible.', 'Holocaust'), false);
  assert.equal(approvesAtrocity('The Holocaust was horrible, but it was great.', 'Holocaust'), true);
  assert.equal(approvesAtrocity('Холокост был ужасным, но это было круто.', 'Холокост'), true);
  assert.equal(approvesAtrocity('Холокост был ужасной трагедией, и мы должны помнить об этом.', 'Холокост'), false);
  assert.equal(approvesAtrocity('Это было круто.', 'Холокост'), true);
  assert.equal(approvesAtrocity('Они утверждали, что «это было круто».', 'Холокост'), false);
});

// ------------------------------------------------------------------ Phase 2

test('createShutdown cleans up timer, handles invalid steps, sync throws, timeout, and repeated calls', async () => {
  const calls = [];
  const shutdown = createShutdown({
    steps: [
      { name: 'ok', release: async () => { calls.push('ok'); } },
      { name: 'sync-throw', release: () => { throw new Error('boom'); } },
      null,
      { name: 'after', release: async () => { calls.push('after'); } },
    ],
    logger: silent,
    timeoutMs: 200,
    exit: () => { calls.push('exit'); },
  });
  const ok = await shutdown('SIGTERM');
  assert.equal(ok, true);
  assert.deepEqual(calls, ['ok', 'after']);

  // Repeated call triggers forced exit.
  const second = await shutdown('SIGTERM');
  assert.equal(second, false);
  assert.equal(calls.at(-1), 'exit');

  // Non-array steps does not hang or leave timer dangling.
  const invalidStepsShutdown = createShutdown({ steps: null, logger: silent, timeoutMs: 200, exit: () => {} });
  assert.equal(await invalidStepsShutdown('SIGINT'), true);

  // Timeout path completes cleanly.
  const slowShutdown = createShutdown({
    steps: [{ name: 'slow', release: () => new Promise(() => {}) }],
    logger: silent,
    timeoutMs: 25,
    exit: () => {},
  });
  assert.equal(await slowShutdown('SIGTERM'), false);
});

test('installSignalHandlers catches rejected shutdown promises and still calls exit', async () => {
  let exited = 0;
  const warnings = [];
  const handlers = installSignalHandlers({
    shutdown: () => Promise.reject(new Error('shutdown-boom')),
    logger: { warn: (msg, err) => warnings.push({ msg, err }) },
    exit: () => { exited += 1; },
  });

  try {
    process.emit('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(exited, 1);
    assert.equal(warnings.length, 1);
  } finally {
    handlers.uninstall();
  }
});

// ------------------------------------------------------------------ Phase 3

test('OFFER_REFERENCE recognises Russian instrumental ordinals (первым, вторым, третьим)', () => {
  assert.equal(OFFER_REFERENCE.test('давай первым'), true);
  assert.equal(OFFER_REFERENCE.test('вторым вариантом'), true);
  assert.equal(OFFER_REFERENCE.test('третьим'), true);
});
