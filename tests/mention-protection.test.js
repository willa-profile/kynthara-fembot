'use strict';

/**
 * Mention protection in the shared response helpers.
 *
 * `respond()` built its payload as `{ content, allowedMentions: { parse: [] },
 * ...extra }`. Spreading the caller's object last meant an `allowedMentions`
 * property in `extra` *replaced* the silent policy - so a helper that forwarded a
 * payload, or a future caller passing one, could re-enable @everyone pings, and a
 * scraped page title or document name could ping a whole channel.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { SILENT_MENTIONS, respond, respondLong } = require('../src/commands/ui');
const { createKnowledgeCommand } = require('../src/commands/knowledge');
const { LocalKnowledgeBase } = require('../src/knowledge/localKnowledgeBase');

function fakeInteraction() {
  const payloads = [];
  return {
    deferred: false,
    replied: false,
    payloads,
    async reply(payload) { this.replied = true; payloads.push(payload); return payload; },
    async editReply(payload) { payloads.push(payload); return payload; },
  };
}

test('an allowedMentions property in extra cannot override the policy', async () => {
  const interaction = fakeInteraction();
  await respond(interaction, 'hello', { allowedMentions: { parse: ['everyone', 'users', 'roles'] } });

  const payload = interaction.payloads[0];
  assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
  assert.deepEqual(SILENT_MENTIONS.parse, []);
});

test('the mention policy holds for the deferred path and for long answers', async () => {
  const deferred = fakeInteraction();
  deferred.deferred = true;
  await respond(deferred, 'edit @everyone', { allowedMentions: { parse: ['everyone'] } });
  assert.deepEqual(deferred.payloads[0].allowedMentions, { parse: [], repliedUser: false });

  const long = fakeInteraction();
  await respondLong(long, 'line @everyone\n'.repeat(400), 'result.md', { allowedMentions: { parse: ['everyone'] } });
  assert.deepEqual(long.payloads[0].allowedMentions, { parse: [], repliedUser: false });
});

test('a content value supplied through extra is sanitised too', async () => {
  const interaction = fakeInteraction();
  await respond(interaction, 'ignored', { content: 'payload\u0000 with a control character' });
  assert.doesNotMatch(interaction.payloads[0].content, /\u0000/);
});

test('a document title cannot ping the channel through /knowledge search', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-mentions-'));
  const base = new LocalKnowledgeBase({ dbPath: path.join(dir, 'kb.sqlite') });
  try {
    await base.addDocument({ title: '@everyone read this', text: 'Nothing to see, this is a mention test document.', ownerId: 'user-a' });
    const command = createKnowledgeCommand({ knowledgeBase: base });
    const interaction = {
      user: { id: 'user-a' },
      memberPermissions: { has: () => false },
      deferred: false,
      replied: false,
      payloads: [],
      options: { getSubcommand: () => 'search', getString: () => 'mention test document', getAttachment: () => null },
      async reply(payload) { this.replied = true; this.payloads.push(payload); return payload; },
      async deferReply() { this.deferred = true; },
      async editReply(payload) { this.payloads.push(payload); return payload; },
    };
    await command.execute(interaction);
    for (const payload of interaction.payloads) {
      assert.deepEqual(payload.allowedMentions, { parse: [] });
    }
  } finally {
    try { base.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
