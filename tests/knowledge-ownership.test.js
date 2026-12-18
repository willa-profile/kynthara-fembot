'use strict';

/**
 * Knowledge document ownership and the indexing reservation.
 *
 * Two questions are answered here, both from the outside:
 *
 *   1. Who may publish a document? The backend and the command boundary must
 *      agree, a missing owner must fail closed, and the check and the write must
 *      not be separated by a window in which the row changes.
 *   2. How many uploads may index at once? The old code checked a counter and
 *      incremented it *after* an await, so concurrent interactions could all pass
 *      the check first.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LocalKnowledgeBase } = require('../src/knowledge/localKnowledgeBase');
const { createKnowledgeCommand } = require('../src/commands/knowledge');

const silent = { info() {}, warn() {}, error() {}, debug() {} };
const ATTACHMENT = {
  url: 'https://cdn.discordapp.com/attachments/1/2/notes.txt',
  name: 'notes.txt',
  size: 40,
  contentType: 'text/plain',
};

function tempBase() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-kb-owner-'));
  const base = new LocalKnowledgeBase({ dbPath: path.join(dir, 'kb.sqlite') });
  return {
    base,
    cleanup() {
      try { base.close(); } catch { /* already closed */ }
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function fakeInteraction({ subcommand, id = '', userId = 'user-a', admin = false } = {}) {
  const replies = [];
  return {
    user: { id: userId },
    memberPermissions: { has: () => admin },
    deferred: false,
    replied: false,
    replies,
    options: {
      getSubcommand: () => subcommand,
      getAttachment: () => ATTACHMENT,
      getString: () => id,
    },
    async reply(payload) { this.replied = true; replies.push(payload); return payload; },
    async deferReply() { this.deferred = true; },
    async editReply(payload) { replies.push(payload); return payload; },
  };
}

const textFetcher = async () => ({
  ok: true,
  status: 200,
  headers: { 'content-type': 'text/plain', 'content-length': '40' },
  body: null,
  async arrayBuffer() { return Buffer.from('A document about alert correlation rules.'); },
});

// --- ownership ------------------------------------------------------------

test('an owner may publish their own document, and the change is visible', async () => {
  const { base, cleanup } = tempBase();
  try {
    const { id } = await base.addDocument({ title: 'a.txt', text: 'private runbook about correlation', ownerId: 'alice' });

    const command = createKnowledgeCommand({ knowledgeBase: base, settings: {}, getOwnerIds: () => [] });
    const interaction = fakeInteraction({ subcommand: 'publish', id, userId: 'alice', admin: true });
    await command.execute(interaction);

    assert.match(interaction.replies[0].content, /опубликован/i);
    assert.equal(base.getDocument(id, { userId: 'alice' }).visibility, 'public');
    // Somebody else can now find it in a shared channel.
    const shared = await base.search({ query: 'correlation', userId: 'bob', publicOnly: true });
    assert.equal(shared.length, 1);
  } finally {
    cleanup();
  }
});

test('a guild administrator cannot publish another user\'s private document', async () => {
  const { base, cleanup } = tempBase();
  try {
    const { id } = await base.addDocument({ title: 'secret.txt', text: 'Alice private notes about the vault', ownerId: 'alice' });

    // Backend: the administrator holds the publish permission but not the document.
    const backend = base.setVisibilityResult(id, 'public', { userId: 'admin-1', isOwner: false, canPublish: true });
    assert.equal(backend.ok, false);
    assert.equal(backend.code, 'NOT_OWNER');

    // Command boundary: same refusal, same wording a missing id gets.
    const command = createKnowledgeCommand({ knowledgeBase: base, settings: {}, getOwnerIds: () => [] });
    const interaction = fakeInteraction({ subcommand: 'publish', id, userId: 'admin-1', admin: true });
    await command.execute(interaction);

    assert.match(interaction.replies[0].content, /не найден или его нельзя опубликовать/);
    assert.equal(base.getDocument(id, { userId: 'alice' }).visibility, 'private');
    assert.equal((await base.search({ query: 'vault', userId: 'carol', publicOnly: true })).length, 0);
  } finally {
    cleanup();
  }
});

test('an unauthorized user is refused before the backend is even asked', async () => {
  const { base, cleanup } = tempBase();
  try {
    const { id } = await base.addDocument({ title: 'a.txt', text: 'private notes', ownerId: 'alice' });
    let backendCalls = 0;
    const originalSet = base.setVisibilityResult.bind(base);
    base.setVisibilityResult = (...args) => { backendCalls += 1; return originalSet(...args); };

    const command = createKnowledgeCommand({ knowledgeBase: base, settings: {}, getOwnerIds: () => [] });
    const interaction = fakeInteraction({ subcommand: 'publish', id, userId: 'mallory' });
    await command.execute(interaction);

    assert.match(interaction.replies[0].content, /только владельцу бота или администратору/);
    assert.equal(backendCalls, 0);
    assert.equal(base.getDocument(id, { userId: 'alice' }).visibility, 'private');
  } finally {
    cleanup();
  }
});

test('a document with no owner id fails closed instead of matching an empty caller', async () => {
  const { base, cleanup } = tempBase();
  try {
    // A public document added without an owner is legal storage, but nothing can
    // prove who owns it - so nobody may republish it, not even with permission.
    await base.addDocument({ id: 'ownerless', title: 'o.txt', text: 'orphan document', ownerId: '', visibility: 'public' });
    const result = base.setVisibilityResult('ownerless', 'public', { userId: '', isOwner: false, canPublish: true });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'OWNERSHIP_UNKNOWN');
    assert.equal(base.setVisibility('ownerless', 'private', { userId: '', canPublish: true }), false);

    const command = createKnowledgeCommand({ knowledgeBase: base, settings: {}, getOwnerIds: () => ['bot-owner'] });
    const interaction = fakeInteraction({ subcommand: 'publish', id: 'ownerless', userId: 'alice', admin: true });
    await command.execute(interaction);
    assert.match(interaction.replies[0].content, /не найден или его нельзя опубликовать/);
  } finally {
    cleanup();
  }
});

test('the bot owner is the only documented way to publish another user\'s document', async () => {
  const { base, cleanup } = tempBase();
  try {
    const { id } = await base.addDocument({ title: 'a.txt', text: 'shared runbook about correlation', ownerId: 'alice' });
    const result = base.setVisibilityResult(id, 'public', { userId: 'bot-owner', isOwner: true, canPublish: true });
    assert.equal(result.ok, true);
    assert.equal(result.previousVisibility, 'private');
    assert.equal(base.getDocument(id, { userId: 'alice' }).visibility, 'public');
  } finally {
    cleanup();
  }
});

test('ownership metadata is refused when it disappears between the check and the write', async () => {
  const { base, cleanup } = tempBase();
  try {
    const { id } = await base.addDocument({ title: 'a.txt', text: 'notes about correlation', ownerId: 'alice' });
    // Re-owner the row behind the command's back: the write carries the owner in
    // its WHERE clause, so it cannot land on a document that changed hands.
    const race = base.documentOwnership(id);
    assert.equal(race.ownerId, 'alice');
    base.db.prepare('UPDATE knowledge_documents SET owner_id=? WHERE id=?').run('bob', id);
    const result = base.setVisibilityResult(id, 'public', { userId: 'alice', isOwner: false, canPublish: true });
    assert.equal(result.ok, false);
    assert.equal(result.code, 'NOT_OWNER');
    assert.equal(base.getDocument(id, { userId: 'bob' }).visibility, 'private');
  } finally {
    cleanup();
  }
});

test('concurrent visibility changes settle on one state and never corrupt the row', async () => {
  const { base, cleanup } = tempBase();
  try {
    const { id } = await base.addDocument({ title: 'a.txt', text: 'notes about correlation', ownerId: 'alice' });
    const outcomes = await Promise.all([
      Promise.resolve().then(() => base.setVisibilityResult(id, 'public', { userId: 'alice', canPublish: true })),
      Promise.resolve().then(() => base.setVisibilityResult(id, 'private', { userId: 'alice', canPublish: true })),
      Promise.resolve().then(() => base.setVisibilityResult(id, 'public', { userId: 'mallory', canPublish: true })),
    ]);
    assert.equal(outcomes[2].ok, false);
    assert.equal(outcomes[2].code, 'NOT_OWNER');
    assert.equal(outcomes.filter((outcome) => outcome.ok).length, 2);
    const visibility = base.getDocument(id, { userId: 'alice' }).visibility;
    assert.ok(['private', 'public'].includes(visibility));
  } finally {
    cleanup();
  }
});

test('deleting during a publish attempt leaves nothing half-removed', async () => {
  const { base, cleanup } = tempBase();
  try {
    const { id } = await base.addDocument({ title: 'a.txt', text: 'notes about correlation', ownerId: 'alice' });
    assert.equal(base.removeDocument(id, { userId: 'alice' }), true);
    const publish = base.setVisibilityResult(id, 'public', { userId: 'alice', canPublish: true });
    assert.equal(publish.ok, false);
    assert.equal(publish.code, 'NOT_FOUND');
    // Same for a document that never existed.
    assert.equal(base.setVisibilityResult('never-existed', 'public', { userId: 'alice', canPublish: true }).code, 'NOT_FOUND');
  } finally {
    cleanup();
  }
});

// --- indexing reservation -------------------------------------------------

test('concurrent uploads cannot exceed the configured indexing maximum', async () => {
  const { base, cleanup } = tempBase();
  try {
    const command = createKnowledgeCommand({
      knowledgeBase: base,
      settings: { knowledgeMaxConcurrentIndexing: 2, knowledgeMaxDocumentsPerUser: 100, knowledgeIngestCooldownMs: 0 },
      fetchImpl: async () => {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return textFetcher();
      },
      now: () => Date.now(),
    });

    const interactions = [1, 2, 3, 4, 5].map((index) => fakeInteraction({ subcommand: 'add', userId: `user-${index}` }));
    const running = interactions.map((interaction) => command.execute(interaction));
    // Every handler has been started; the counter is read while they are in flight.
    const peak = command.pendingIndexings();
    await Promise.all(running);

    assert.ok(peak <= 2, `at most two indexings may hold a slot, saw ${peak}`);
    assert.equal(command.pendingIndexings(), 0, 'every reservation is released');
    const busies = interactions.filter((interaction) => /Индексация сейчас занята/.test(interaction.replies[0]?.content ?? ''));
    assert.ok(busies.length >= 3, 'the excess uploads are refused, not queued');
    const done = interactions.filter((interaction) => /проиндексирован/.test(interaction.replies.at(-1)?.content ?? ''));
    assert.equal(done.length, 2);
  } finally {
    cleanup();
  }
});

test('a failed acknowledgement releases its reservation exactly once', async () => {
  const { base, cleanup } = tempBase();
  try {
    const command = createKnowledgeCommand({
      knowledgeBase: base,
      settings: { knowledgeMaxConcurrentIndexing: 1, knowledgeIngestCooldownMs: 0 },
      fetchImpl: async () => textFetcher(),
    });
    const interaction = fakeInteraction({ subcommand: 'add', userId: 'user-a' });
    interaction.deferReply = async () => { throw Object.assign(new Error('Unknown interaction'), { code: 10062 }); };

    await command.execute(interaction);
    assert.equal(command.pendingIndexings(), 0, 'no slot is held after a failed defer');
    assert.equal(base.listDocuments({ userId: 'user-a' }).length, 0, 'and nothing was indexed');

    // The next upload still gets a slot.
    const next = fakeInteraction({ subcommand: 'add', userId: 'user-b' });
    await command.execute(next);
    assert.ok(command.pendingIndexings() <= 1);
    assert.match(next.replies.at(-1).content, /проиндексирован/);
  } finally {
    cleanup();
  }
});
