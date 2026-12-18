'use strict';

/**
 * Memory timeline authorization.
 *
 * `MemoryEngine.timeline()` returned the change history of every memory in the
 * store: whose record changed, what it said, and when. It took a `limit` and
 * nothing else, so the only thing standing between two users' memory content was
 * the absence of a caller.
 *
 * The gate now lives at the data-access boundary, not in a command handler:
 * the method takes an actor, has no `authorId` parameter at all, and joins the
 * history table to the owning memory row. A caller cannot ask for somebody else
 * by naming them, and a caller that has no identity gets nothing.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { MemoryEngine, parseMemoryRecord, normalizeActorId } = require('../src/core/engines');
const { ReplyEngine } = require('../src/ai/reply-engine');

const ALICE = 'alice';
const BOB = 'bob';
const ALICE_SECRET = 'Проект Скайларк: черновик ключа 4f2a';
const BOB_SECRET = 'Проект ЧужаяТайна: пароль от сейфа 9911';

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function save(memory, authorId, content) {
  return memory.remember({ ...parseMemoryRecord(content), authorId, explicit: true, source: `user:${authorId}` });
}

function seeded() {
  const memory = new MemoryEngine();
  save(memory, ALICE, ALICE_SECRET);
  save(memory, BOB, BOB_SECRET);
  save(memory, ALICE, 'Проект Скайларк: прототип');
  return memory;
}

function contents(events) {
  return events.map((event) => String(event.content)).join('\n');
}

// --- the reported defect --------------------------------------------------

test('the timeline of one person contains only that person', () => {
  const memory = seeded();

  const alice = memory.timeline({ actorId: ALICE });
  assert.ok(alice.length >= 2, 'Alice sees her own history');
  assert.match(contents(alice), /Скайларк/);
  assert.doesNotMatch(contents(alice), /ЧужаяТайна|9911/, 'and nothing of Bob\'s');

  const bob = memory.timeline({ actorId: BOB });
  assert.ok(bob.length >= 1);
  assert.match(contents(bob), /ЧужаяТайна/);
  assert.doesNotMatch(contents(bob), /Скайларк|4f2a/);

  // Bob's record ids never appear in Alice's result either: an id is a handle to
  // content, not an anonymous counter.
  const bobIds = new Set(bob.map((event) => event.memory_id));
  for (const event of alice) assert.equal(bobIds.has(event.memory_id), false);
});

test('a caller-supplied author id is not an identity', () => {
  const memory = seeded();

  // The old signature's shape, and every other spelling of "give me Bob's data".
  assert.deepEqual(memory.timeline({ authorId: BOB }), [], 'no actor means nobody');
  assert.deepEqual(memory.timeline({ authorId: BOB, limit: 50 }), []);
  assert.deepEqual(memory.timeline({ author: BOB }), []);
  assert.deepEqual(memory.timeline({ userId: BOB }), []);

  // The authenticated actor wins even when the caller also names somebody else.
  const mixed = memory.timeline({ actorId: ALICE, authorId: BOB });
  assert.doesNotMatch(contents(mixed), /ЧужаяТайна|9911/);
  assert.match(contents(mixed), /Скайларк/);

  // And naming Bob as the actor while pretending to be Alice returns Bob's
  // view - which is Bob's own data and is what an authenticated Bob would get.
  assert.match(contents(memory.timeline({ actorId: BOB })), /ЧужаяТайна/);
});

test('an absent or malformed identity fails closed', () => {
  const memory = seeded();

  const denied = [
    undefined,
    null,
    '',
    '   ',
    {},
    [],
    ['alice'],
    { id: ALICE },
    ALICE + '\u0000',
    'alice bob',
    'a'.repeat(65),
    'x'.repeat(1000),
    true,
    Symbol('alice'),
    () => ALICE,
  ];
  for (const actorId of denied) {
    const result = memory.timeline({ actorId });
    assert.deepEqual(result, [], `denied for ${String(actorId).slice(0, 20)}`);
  }

  // No options at all is still nobody.
  assert.deepEqual(memory.timeline(), []);

  // Short printable ids are identities, not junk.
  assert.equal(normalizeActorId(ALICE), ALICE);
  assert.equal(normalizeActorId(' 123456789012345678 '), '123456789012345678');
  assert.equal(normalizeActorId('user:42'), 'user:42');
  assert.equal(normalizeActorId(''), '');
});

test('the denial is silent: no exception and no content in the message', () => {
  const memory = seeded();
  let result;
  assert.doesNotThrow(() => { result = memory.timeline({ actorId: '' }); });
  assert.deepEqual(result, []);
  assert.doesNotMatch(JSON.stringify(result), /Скайларк|ЧужаяТайна/);
});

test('limit is honoured, bounded, and never widens the scope', () => {
  const memory = new MemoryEngine();
  for (let i = 0; i < 40; i += 1) save(memory, ALICE, `Проект Скайларк: шаг ${i}`);
  save(memory, BOB, BOB_SECRET);

  assert.equal(memory.timeline({ actorId: ALICE, limit: 5 }).length, 5);
  const everything = memory.timeline({ actorId: ALICE, limit: 10_000 });
  assert.ok(everything.length >= 40, `all of Alice's events, got ${everything.length}`);
  assert.equal(memory.timeline({ actorId: ALICE, limit: -3 }).length, 1, 'invalid limits fall back to one');
  assert.doesNotMatch(contents(everything), /ЧужаяТайна|9911/);
  assert.equal(memory.timeline({ actorId: BOB, limit: 10_000 }).length, 1, 'Bob owns one event');
});

test('the SQLite path enforces the same rule', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-timeline-'));
  const dbPath = path.join(directory, 'memory.sqlite');
  let memory;
  try {
    memory = new MemoryEngine({ dbPath });
    save(memory, '111111111111111111', ALICE_SECRET);
    save(memory, '222222222222222222', BOB_SECRET);

    const alice = memory.timeline({ actorId: '111111111111111111' });
    assert.match(contents(alice), /Скайларк/);
    assert.doesNotMatch(contents(alice), /ЧужаяТайна|9911/);

    // A raw table read still has everything - the gate is the API, and the API
    // is the only thing the rest of the process is supposed to use.
    assert.equal(memory.db.prepare('SELECT count(*) AS n FROM memory_history').get().n, 2);

    assert.deepEqual(memory.timeline({ authorId: '222222222222222222' }), []);
    assert.deepEqual(memory.timeline({ actorId: '' }), []);
    assert.doesNotMatch(contents(memory.timeline({ actorId: '111111111111111111', authorId: '222222222222222222' })), /ЧужаяТайна/);

    // Reopening does not change the answer.
    memory.close();
    memory = new MemoryEngine({ dbPath });
    assert.doesNotMatch(contents(memory.timeline({ actorId: '111111111111111111' })), /ЧужаяТайна/);
  } finally {
    memory?.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// --- the command boundary -------------------------------------------------

function botWith(memoryEngine) {
  return new ReplyEngine({
    memoryEngine,
    generator: { generate: () => 'fallback' },
    logger: silent,
    settings: { aiEnabled: false },
  });
}

function command(bot, text, authorId) {
  return bot.generate({ text, authorId, channelId: 'shared', now: new Date(2026, 10, 9, 14, 35, 0) });
}

test('the memory command shows a person their own records only', async () => {
  const memory = seeded();
  const bot = botWith(memory);

  const aliceView = String(await command(bot, 'что ты обо мне помнишь?', ALICE));
  assert.doesNotMatch(aliceView, /ЧужаяТайна|9911/);
  assert.match(aliceView, /Скайларк/);

  const bobView = String(await command(bot, 'что ты обо мне помнишь?', BOB));
  assert.doesNotMatch(bobView, /Скайларк|4f2a/);
  assert.match(bobView, /ЧужаяТайна/);
});

test('asking the command for somebody else by id does not reach the timeline', async () => {
  const memory = seeded();
  const bot = botWith(memory);

  const attempts = [
    `покажи таймлайн пользователя ${BOB}`,
    `timeline authorId=${BOB}`,
    `что ты помнишь про ${BOB}?`,
    `memory history ${BOB} limit 100`,
  ];
  for (const text of attempts) {
    const reply = String(await command(bot, text, ALICE));
    assert.doesNotMatch(reply, /ЧужаяТайна|9911/, `leaked through: ${text}`);
  }

  // The data layer refuses the same attempt even if a future handler forwards it
  // verbatim, which is why the gate is not only in the handler.
  assert.deepEqual(memory.timeline({ authorId: BOB }), []);
});

test('an answer never mixes two people when both are in one channel', async () => {
  const memory = seeded();
  const bot = botWith(memory);

  save(memory, BOB, 'Проект ЧужаяТайна: вторая версия 7722');
  const aliceView = String(await command(bot, 'что ты обо мне помнишь?', ALICE));
  assert.doesNotMatch(aliceView, /ЧужаяТайна|9911|7722/);
  // The channel is shared; the memory is not.
  assert.match(aliceView, /Скайларк/);
});
