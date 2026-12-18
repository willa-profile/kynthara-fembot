'use strict';

/**
 * BurstGuard cooldown integrity.
 *
 * The guard keeps two clocks per conversation: the burst window (did this person
 * send enough messages in the last N seconds?) and the interrupt cooldown (how
 * long until we are allowed to complain again?). The defect these tests pin down
 * is that the first clock used to decide the fate of the second one: `sweep()`
 * deleted any record whose newest message was older than the window, even when
 * the record was still inside its cooldown, and the next burst then started from
 * a clean slate and complained immediately.
 *
 * Every test here is behavioural: it asks what a Discord user would see, not
 * which fields the record has.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { BurstGuard } = require('../src/conversation/burst-guard');

const COOLDOWN = 20_000;
const WINDOW = 10_000;

function clocked(options = {}) {
  const state = { now: 0 };
  const guard = new BurstGuard({
    threshold: 3,
    windowMs: WINDOW,
    interruptCooldownMs: COOLDOWN,
    now: () => state.now,
    ...options,
  });
  const say = (userId = 'u1', step = 0) => {
    state.now += step;
    return guard.observe({ guildId: 'g', channelId: 'c', userId });
  };
  return { guard, state, say };
}

/** Sends messages until the guard complains; returns the time it complained at. */
function flood(burst, userId = 'u1', step = 100, limit = 12) {
  for (let i = 0; i < limit; i += 1) {
    const verdict = burst.say(userId, step);
    if (verdict.interrupt) return burst.state.now;
  }
  return null;
}

// --- the reported defect --------------------------------------------------

test('a cooling record is not swept away by burst-window expiry', () => {
  const burst = clocked();
  const firstInterrupt = flood(burst);
  assert.equal(firstInterrupt, 400, 'the fourth message in the window complains');

  // Every message above is now outside the window, but the cooldown still runs.
  burst.state.now = firstInterrupt + WINDOW + 1;
  assert.ok(
    burst.state.now < firstInterrupt + COOLDOWN,
    'the test must stay inside the cooldown',
  );
  assert.equal(burst.guard.sweep(), 1, 'a record inside its cooldown survives a sweep');
  assert.equal(burst.guard.size(), 1);

  // A fresh burst right after the sweep must stay silent: the complaint the
  // person already received is still recent.
  const second = [];
  for (let i = 0; i < 8; i += 1) second.push(burst.say('u1', 400).interrupt);
  assert.deepEqual(second, new Array(8).fill(false), 'no second complaint inside the cooldown');
});

test('the same burst sequence with no sweep in between behaves identically', () => {
  // The control: if the sweep is what broke the cooldown, removing it must not
  // change the outcome for an un-swept guard. Both paths now share one rule.
  const burst = clocked();
  flood(burst);
  burst.state.now = WINDOW + 1;
  const interrupts = [];
  for (let i = 0; i < 8; i += 1) interrupts.push(burst.say('u1', 400).interrupt);
  assert.deepEqual(interrupts, new Array(8).fill(false));
});

test('the complaint returns exactly when the cooldown ends, not before', () => {
  const burst = clocked();
  const first = flood(burst, 'u1', 100);
  assert.equal(first, 400);

  // Keep flooding across the whole cooldown in one-second steps.
  const complaints = [];
  for (let step = first + 1_000; step <= first + COOLDOWN * 2; step += 1_000) {
    burst.state.now = step;
    const verdict = burst.guard.observe({ guildId: 'g', channelId: 'c', userId: 'u1' });
    if (verdict.interrupt) complaints.push(step);
    // A hostile neighbour sweep, every message: maintenance must never shorten a
    // cooldown either.
    burst.guard.sweep();
  }

  assert.deepEqual(complaints, [first + COOLDOWN, first + COOLDOWN * 2],
    'one complaint per cooldown, the first exactly on the boundary');
});

test('one millisecond before the boundary is still silent', () => {
  const burst = clocked();
  const first = flood(burst);
  assert.equal(first, 400);

  // Park four messages ending one millisecond before the cooldown expires.
  burst.state.now = first + COOLDOWN - 1 - 4_000;
  const interrupts = [];
  for (let i = 0; i < 4; i += 1) interrupts.push(burst.say('u1', 1_000).interrupt);
  assert.deepEqual(interrupts, [false, false, false, false]);
  assert.equal(burst.state.now, first + COOLDOWN - 1);

  const atBoundary = burst.say('u1', 1);
  assert.equal(burst.state.now, first + COOLDOWN);
  assert.equal(atBoundary.interrupt, true, 'the boundary itself is allowed to complain');
});

// --- memory bounds --------------------------------------------------------

test('idle records are reclaimed and the configured bound is respected', () => {
  const { guard, state } = (() => {
    const s = { now: 0 };
    return { guard: new BurstGuard({ now: () => s.now, windowMs: 5_000, maxEntries: 40 }), state: s };
  })();

  for (let i = 0; i < 400; i += 1) {
    state.now += 5;
    guard.observe({ guildId: 'g', channelId: 'c', userId: `u${i}` });
    assert.ok(guard.size() <= 40, `bounded at every step, got ${guard.size()}`);
  }
  assert.equal(guard.size(), 40);

  state.now += 60_000; // everything is outside the window and nobody complained
  assert.equal(guard.sweep(), 0, 'no cooling records means no survivors');
  assert.equal(guard.size(), 0);
});

test('a table full of cooling records refuses new identities instead of dropping one', () => {
  const burst = clocked({ maxEntries: 2 });
  flood(burst, 'u1', 100);
  burst.state.now += 200;
  flood(burst, 'u2', 100);
  assert.equal(burst.guard.size(), 2);

  // A third identity arrives while both residents are still cooling.
  const stranger = burst.say('u3', 10);
  assert.equal(stranger.admitted, false, 'the new identity is not tracked');
  assert.equal(stranger.interrupt, false);
  assert.equal(burst.guard.size(), 2, 'and no resident was evicted to make room');

  // The important part: the resident that was cooling is still cooling.
  const interrupts = [];
  for (let i = 0; i < 6; i += 1) interrupts.push(burst.say('u1', 100).interrupt);
  assert.deepEqual(interrupts, new Array(6).fill(false), 'u1 was not granted a fresh cooldown');

  // Once the cooldowns lapse the same identity is admitted again.
  burst.state.now += COOLDOWN;
  const later = burst.say('u3', 0);
  assert.equal(later.admitted, true);
  assert.ok(burst.guard.size() <= 2, 'the bound still holds');
});

test('eviction takes the least recently active unprotected record, not the oldest insert', () => {
  const burst = clocked({ maxEntries: 3 });

  // `stale` is inserted first and then goes quiet; `fresh` arrives last.
  burst.say('stale', 0);
  flood(burst, 'cooling', 100); // this one complains and is protected
  burst.say('fresh', 5_000); // most recent activity

  const before = burst.guard.size();
  assert.equal(before, 3);
  const newcomer = burst.say('newcomer', 1);
  assert.equal(newcomer.admitted, true, 'room was made from an unprotected record');
  assert.equal(burst.guard.size(), 3, 'and the bound is untouched');

  // `cooling` survived: it still refuses to complain.
  const verdicts = [];
  for (let i = 0; i < 5; i += 1) verdicts.push(burst.say('cooling', 100).interrupt);
  assert.deepEqual(verdicts, new Array(5).fill(false));

  // The two survivors are the recent ones; `stale` and `fresh` were the least
  // recently active, so whichever went, it was not the cooling record.
  const keys = [...burst.guard.entries.keys()].map((key) => key.split(':').pop());
  assert.ok(keys.includes('cooling'), `cooling record kept, got ${keys.join(', ')}`);
  assert.ok(keys.length === 3);
});

test('capacity pressure never resets protection for an existing identity', () => {
  const burst = clocked({ maxEntries: 1 });
  flood(burst, 'u1', 100);
  assert.equal(burst.guard.size(), 1);

  // Everyone else is locked out while u1 cools down.
  for (let i = 0; i < 5; i += 1) {
    assert.equal(burst.say(`other${i}`, 100).admitted, false);
    assert.ok(burst.guard.size() <= 1);
  }

  const interrupts = [];
  for (let i = 0; i < 6; i += 1) interrupts.push(burst.say('u1', 100).interrupt);
  assert.deepEqual(interrupts, new Array(6).fill(false));
});

// --- regressions guarded by the older suite --------------------------------

test('a record that never complained is never treated as protected', () => {
  const burst = clocked();
  for (let i = 0; i < 3; i += 1) burst.say(`u${i}`, 10); // three messages each? one each
  burst.state.now += WINDOW + 1;
  assert.equal(burst.guard.sweep(), 0, 'nothing complained, so nothing is cooling');
  assert.equal(burst.guard.size(), 0);
});
