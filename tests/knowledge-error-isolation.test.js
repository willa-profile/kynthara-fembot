'use strict';

/**
 * Knowledge error isolation (P0) and interaction acknowledgement (P1).
 *
 * The defect this file pins: `lastSearchError` and `lastReportError` lived on the
 * knowledge base, so a failure was a property of the *service* rather than of the
 * call that caused it. Two people searching at the same time shared one field -
 * the second search cleared it, and a semantic-index failure raised for one
 * question was reported to whoever read the field next.
 *
 * Every test here is written from the user's side: what appears in the reply, and
 * what another user's concurrent request can observe.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LocalKnowledgeBase } = require('../src/knowledge/localKnowledgeBase');
const { createKnowledgeCommand } = require('../src/commands/knowledge');

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function tempBase(options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-kb-isolation-'));
  const base = new LocalKnowledgeBase({ dbPath: path.join(dir, 'kb.sqlite'), ...options });
  return {
    base,
    cleanup() {
      try { base.close(); } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Records what the command did, in order, with the flags it used. */
function fakeInteraction({ subcommand, query = '', id = '', userId = 'user-a', admin = false } = {}) {
  const replies = [];
  const interaction = {
    user: { id: userId },
    memberPermissions: { has: () => admin },
    deferred: false,
    replied: false,
    events: [],
    replies,
    options: {
      getSubcommand: () => subcommand,
      getAttachment: () => null,
      getString: () => (subcommand === 'search' ? query : id),
    },
    async reply(payload) {
      this.replied = true;
      this.events.push({ kind: 'reply', payload });
      replies.push(payload);
      return payload;
    },
    async deferReply(payload) {
      this.deferred = true;
      this.events.push({ kind: 'defer', payload });
    },
    async editReply(payload) {
      this.events.push({ kind: 'edit', payload });
      replies.push(payload);
      return payload;
    },
  };
  return interaction;
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('a search failure is returned to its own caller, never stored on the service', async () => {
  const { base, cleanup } = tempBase();
  try {
    await base.addDocument({ title: 'notes.txt', text: 'Correlation rules group alerts by rule id.', ownerId: 'user-a' });
    const result = await base.searchDetailed({ query: 'correlation rules', userId: 'user-a' });
    assert.equal(result.ok, true);
    assert.equal(result.results.length, 1);
    assert.equal(result.error, null);
    // The shared fields are gone, not merely emptied.
    assert.equal('lastSearchError' in base, false);
    assert.equal('lastReportError' in base, false);
    assert.equal('lastSearchStages' in base, false);
  } finally {
    cleanup();
  }
});

test('diagnostics never quote the query that produced them', async () => {
  const { base, cleanup } = tempBase();
  try {
    const query = 'paracetamol dosing 4417 for alice';
    await base.addDocument({ title: 'd.txt', text: 'A firewall evaluates rules top to bottom.', ownerId: 'alice' });
    base.db.exec('ALTER TABLE knowledge_fts RENAME TO knowledge_fts_broken');
    const result = await base.searchDetailed({ query, userId: 'alice' });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'KNOWLEDGE_SEARCH_LEXICAL_FAILED');
    assert.equal(result.error.stages.includes('lexical'), true);
    // The message is for the log; a search term is the caller's data and must not
    // travel in it, because the same string can end up in another user's log line.
    assert.doesNotMatch(result.error.message, /paracetamol|4417/);
    assert.ok(result.error.message.length <= 400);
  } finally {
    cleanup();
  }
});

test('two concurrent users: one failed search does not colour the other answer', async () => {
  // Alice's embedding call fails slowly; Bob's succeeds immediately. With a
  // service-level error field, Bob's reply would carry Alice's failure - or
  // Alice's reply would lose hers.
  const { base, cleanup } = tempBase({
    embed: async (input) => {
      if (!Array.isArray(input) && String(input).includes('alice')) {
        await delay(25);
        throw new Error('ollama busy');
      }
      return Array.isArray(input) ? input.map(() => [1, 0]) : [1, 0];
    },
  });
  try {
    await base.addDocument({ title: 'alice.txt', text: 'Alice keeps the backup key in the drawer.', ownerId: 'alice' });
    await base.addDocument({ title: 'bob.txt', text: 'Bob documented the alert correlation pipeline.', ownerId: 'bob' });

    const command = createKnowledgeCommand({ knowledgeBase: base });
    const alice = fakeInteraction({ subcommand: 'search', query: 'alice backup key', userId: 'alice' });
    const bob = fakeInteraction({ subcommand: 'search', query: 'alert correlation pipeline', userId: 'bob' });

    await Promise.all([command.execute(alice), command.execute(bob)]);

    const aliceText = alice.replies.at(-1)?.content ?? '';
    const bobText = bob.replies.at(-1)?.content ?? '';

    // Alice's lexical search still answers, and only she is told that part of the
    // index failed.
    assert.match(aliceText, /backup key/i);
    assert.match(aliceText, /Часть индекса недоступна/);
    // Bob's reply is his own: results, no failure note, nothing from Alice.
    assert.match(bobText, /correlation pipeline/i);
    assert.doesNotMatch(bobText, /Часть индекса недоступна|Поиск не выполнен/);
    assert.doesNotMatch(bobText, /backup key|alice\.txt/);
  } finally {
    cleanup();
  }
});

test('a provider that echoes the query cannot put it into the diagnostics', async () => {
  const { base, cleanup } = tempBase({
    embed: async (input) => {
      if (Array.isArray(input)) return input.map(() => [1, 0]);
      // A model server that quotes its prompt in the error text.
      throw new Error('failed to embed: "alice backup key drawer"');
    },
  });
  try {
    await base.addDocument({ title: 'd.txt', text: 'Alice keeps the backup key in the drawer.', ownerId: 'alice' });
    const result = await base.searchDetailed({ query: 'alice backup key drawer', userId: 'alice' });
    assert.equal(result.stages.lexical, true);
    assert.ok(result.error, 'the semantic stage failed and said so');
    assert.equal(result.error.code, 'KNOWLEDGE_SEARCH_SEMANTIC_FAILED');
    assert.doesNotMatch(result.error.message, /backup key|drawer/i);
    assert.match(result.error.message, /withheld/);
  } finally {
    cleanup();
  }
});

test('a total index failure reaches only the user who asked', async () => {
  const { base, cleanup } = tempBase();
  try {
    await base.addDocument({ title: 'd.txt', text: 'Firewall rules are evaluated top to bottom.', ownerId: 'alice' });
    await base.addDocument({ title: 'e.txt', text: 'Firewall rules are evaluated top to bottom.', ownerId: 'bob' });
    const command = createKnowledgeCommand({ knowledgeBase: base });
    base.db.exec('DROP TABLE knowledge_fts');

    const alice = fakeInteraction({ subcommand: 'search', query: 'firewall', userId: 'alice' });
    await command.execute(alice);
    assert.match(alice.replies.at(-1).content, /Поиск не выполнен/);
    assert.doesNotMatch(alice.replies.at(-1).content, /no such table|knowledge_fts/i);

    const bob = fakeInteraction({ subcommand: 'search', query: 'firewall', userId: 'bob' });
    await command.execute(bob);
    assert.match(bob.replies.at(-1).content, /Поиск не выполнен/);
  } finally {
    cleanup();
  }
});

test('/knowledge search acknowledges the interaction before it does any work', async () => {
  // A local embedding model can take seconds to answer. The acknowledgement has
  // to be sent first, or Discord expires the interaction while the search runs.
  const { base, cleanup } = tempBase({
    // Batched calls (indexing) answer at once; the single-string call is the
    // query embedding, and that is the slow one.
    embed: async (input) => {
      if (Array.isArray(input)) return input.map(() => [1, 0]);
      await delay(40);
      return [1, 0];
    },
  });
  try {
    await base.addDocument({ title: 'd.txt', text: 'Slow embedding test document about locks.', ownerId: 'user-a' });
    let deferredWhenSearched = null;
    const original = base.searchDetailed.bind(base);
    base.searchDetailed = async (options) => {
      deferredWhenSearched = interaction.deferred;
      return original(options);
    };

    const command = createKnowledgeCommand({ knowledgeBase: base });
    const interaction = fakeInteraction({ subcommand: 'search', query: 'locks', userId: 'user-a' });
    const started = Date.now();
    await command.execute(interaction);
    const elapsed = Date.now() - started;

    assert.equal(deferredWhenSearched, true, 'the deferral happens before the search starts');
    const defer = interaction.events.find((event) => event.kind === 'defer');
    assert.ok(defer, 'the interaction was deferred');
    assert.equal(defer.payload?.flags, 64, 'and the deferral is ephemeral');
    assert.ok(elapsed >= 40, 'the slow embedding really ran');
    // The answer arrived through the edit, which is what a deferred reply uses.
    assert.equal(interaction.events.at(-1).kind, 'edit');
    assert.equal(interaction.events.at(-1).payload.flags, undefined, 'a follow-up edit must not re-flag');
    assert.match(interaction.replies.at(-1).content, /locks/i);
  } finally {
    cleanup();
  }
});

test('a database failure during search produces one honest notice, not an internal one', async () => {
  const { base, cleanup } = tempBase();
  try {
    const logs = [];
    const logger = { info() {}, debug() {}, warn: (line) => logs.push(line), error() {} };
    const command = createKnowledgeCommand({ knowledgeBase: base, logger });
    const interaction = fakeInteraction({ subcommand: 'search', query: 'anything', userId: 'user-a' });
    base.searchDetailed = async () => { throw Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' }); };

    const { handleInteraction } = require('../src/commands/index');
    interaction.isChatInputCommand = () => true;
    interaction.commandName = 'knowledge';
    await handleInteraction(interaction, [command], logger);

    const text = interaction.replies.at(-1).content;
    assert.equal(interaction.replies.length, 1, 'one notification per failed interaction');
    assert.doesNotMatch(text, /SQLITE_BUSY|database is locked/i);
    assert.match(text, /Запрос: [0-9a-f]{6}/, 'and it carries something to correlate with the log');
  } finally {
    cleanup();
  }
});

test('report failures are logged per call and never stored where another user can read them', async () => {
  const { base, cleanup } = tempBase();
  try {
    const logs = [];
    const logger = { info() {}, debug() {}, warn: (line) => logs.push(String(line)), error() {} };
    const command = createKnowledgeCommand({ knowledgeBase: base, logger });
    const interaction = fakeInteraction({ subcommand: 'search', query: 'locks', userId: 'user-a' });
    // The reply fails after the search succeeded: nothing about that may linger.
    interaction.editReply = async () => { throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); };
    await base.addDocument({ title: 'd.txt', text: 'Document about locks and keys.', ownerId: 'user-a' });

    await command.execute(interaction).catch(() => {});
    assert.equal('lastReportError' in base, false);
    assert.equal(logs.some((line) => /degraded|failed/i.test(line)), false, 'a successful search logs no failure');
  } finally {
    cleanup();
  }
});
