'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createShutdown } = require('../src/lifecycle/shutdown');

function recorder() {
  const entries = [];
  return {
    entries,
    info: (...args) => entries.push(['info', ...args]),
    warn: (...args) => entries.push(['warn', ...args]),
    error: (...args) => entries.push(['error', ...args]),
    debug: () => {},
    warned: () => entries.filter(([level]) => level === 'warn').map(([, message]) => String(message)),
  };
}

test('shutdown releases every resource in order', async () => {
  const order = [];
  const logger = recorder();
  const shutdown = createShutdown({
    logger,
    steps: [
      { name: 'a', release: () => order.push('a') },
      { name: 'b', release: async () => order.push('b') },
      { name: 'c', release: () => order.push('c') },
    ],
    exit: () => {},
  });

  const clean = await shutdown('SIGTERM');
  assert.equal(clean, true);
  assert.deepEqual(order, ['a', 'b', 'c']);
});

test('a failing resource does not stop the others from closing', async () => {
  const released = [];
  const logger = recorder();
  const shutdown = createShutdown({
    logger,
    steps: [
      { name: 'broken', release: () => { throw new Error('boom'); } },
      { name: 'healthy', release: () => released.push('healthy') },
    ],
    exit: () => {},
  });

  await shutdown('SIGTERM');
  assert.deepEqual(released, ['healthy']);
  assert.ok(logger.warned().some((message) => message.includes('broken')));
});

test('a resource that never settles cannot hang shutdown forever', async () => {
  const logger = recorder();
  const shutdown = createShutdown({
    logger,
    timeoutMs: 50,
    steps: [{ name: 'hung', release: () => new Promise(() => {}) }],
    exit: () => {},
  });

  const clean = await shutdown('SIGTERM');
  assert.equal(clean, false, 'a timed-out shutdown reports that it was not clean');
  assert.ok(logger.warned().some((message) => /exceeded 50ms/.test(message)));
});

test('the deadline also stops resources that were queued behind the hung one', async () => {
  const logger = recorder();
  let lateCalls = 0;
  const shutdown = createShutdown({
    logger,
    timeoutMs: 50,
    steps: [
      { name: 'hung', release: () => new Promise(() => {}) },
      { name: 'never-reached', release: () => { lateCalls += 1; } },
    ],
    exit: () => {},
  });

  await shutdown('SIGTERM');
  assert.equal(lateCalls, 0);
});

test('a second signal forces an immediate exit instead of being ignored', async () => {
  const logger = recorder();
  let exited = 0;
  const shutdown = createShutdown({
    logger,
    timeoutMs: 5000,
    steps: [{ name: 'hung', release: () => new Promise(() => {}) }],
    exit: () => { exited += 1; },
  });

  const first = shutdown('SIGINT');
  await new Promise((resolve) => setImmediate(resolve));
  const second = await shutdown('SIGINT');

  assert.equal(second, false);
  assert.equal(exited, 1);
  assert.ok(logger.warned().some((message) => message.includes('again while shutting down')));
  // The first call still resolves on its own deadline rather than hanging.
  await first;
});

test('concurrent shutdown calls do not release resources twice', async () => {
  let releases = 0;
  const logger = recorder();
  const shutdown = createShutdown({
    logger,
    steps: [{ name: 'once', release: async () => { releases += 1; await new Promise((r) => setTimeout(r, 10)); } }],
    exit: () => {},
  });

  const [a, b] = await Promise.all([shutdown('SIGTERM'), shutdown('SIGTERM')]);
  assert.equal(releases, 1, 'resources are released exactly once');
  assert.equal(b, false, 'the duplicate call reports that it did not run a shutdown');
  assert.equal(typeof a, 'boolean');
});
