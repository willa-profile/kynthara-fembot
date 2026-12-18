'use strict';

/**
 * /research privacy, delivery and failure reporting.
 *
 * Findings this file pins:
 *
 *   - the deferral was not ephemeral, so every later edit in the sequence was a
 *     public message, and the extra chunks went out with `followUp()` and no
 *     flags at all - plainly public;
 *   - a failure that happened *after* the first chunk had been delivered called
 *     `editReply()`, which replaced the report's first chunk with an apology.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { MessageFlags } = require('discord.js');

const { createResearchCommand, deliverReport } = require('../src/commands/research');

const EPHEMERAL = MessageFlags.Ephemeral;

function fakeInteraction({ sub = 'run', query = 'Explain correlation windows', userId = 'owner-1' } = {}) {
  const edits = [];
  const followUps = [];
  const interaction = {
    user: { id: userId },
    guildId: 'guild-1',
    channelId: 'channel-1',
    memberPermissions: { has: () => true },
    inGuild: () => true,
    deferred: false,
    replied: false,
    options: {
      getSubcommand: () => sub,
      getString: (name) => (name === 'query' ? query : null),
    },
    client: { application: { owner: null } },
    events: [],
    async reply(payload) { this.replied = true; this.events.push({ kind: 'reply', payload }); return payload; },
    async deferReply(payload) { this.deferred = true; this.events.push({ kind: 'defer', payload }); },
    async editReply(payload) { edits.push(payload); this.events.push({ kind: 'edit', payload }); return payload; },
    async followUp(payload) { followUps.push(payload); this.events.push({ kind: 'followUp', payload }); return payload; },
    edits,
    followUps,
  };
  return interaction;
}

function service({ report = null, fail = null } = {}) {
  return {
    status: async () => ({
      binary: { ok: true },
      model: { available: true, free: true },
      modelId: 'free/model',
      searchProvider: 'parallel',
      searchSupported: true,
      sessionCount: 0,
      activeJobs: 0,
      maxConcurrent: 1,
      timeoutMs: 300_000,
    }),
    resetSession: () => false,
    cancel: () => false,
    runResearch: async () => {
      if (fail) throw fail;
      return { report };
    },
  };
}

// Between the chunk size (1900) and the attachment threshold (5500), so the
// report really is delivered as several messages.
const LONG_REPORT = ['# Report', '', 'paragraph about correlation windows. '.repeat(120)].join('\n');
const HUGE_REPORT = ['# Report', '', 'paragraph about correlation windows. '.repeat(220)].join('\n');

test('the initial deferral is ephemeral, so the whole answer stays private', async () => {
  const interaction = fakeInteraction();
  const command = createResearchCommand({ service: service({ report: '# Answer\n\nShort.' }), settings: {}, getOwnerIds: () => [] });
  await command.execute(interaction);

  const defer = interaction.events.find((event) => event.kind === 'defer');
  assert.ok(defer, 'the interaction was deferred');
  assert.equal(defer.payload?.flags, EPHEMERAL, 'and the flag is Ephemeral');
  const edits = interaction.events.filter((event) => event.kind === 'edit');
  assert.ok(edits.length >= 1);
});

test('every follow-up chunk is ephemeral and none is public', async () => {
  const interaction = fakeInteraction();
  const command = createResearchCommand({ service: service({ report: LONG_REPORT }), settings: {}, getOwnerIds: () => [] });
  await command.execute(interaction);

  assert.ok(interaction.followUps.length >= 1, 'the long report is split into several messages');
  for (const payload of interaction.followUps) {
    assert.equal(payload.flags, EPHEMERAL, 'a follow-up without flags would be a public message in the channel');
  }
  // Nothing was ever sent as a plain reply in the channel.
  assert.equal(interaction.events.filter((event) => event.kind === 'reply').length, 0);
});

test('a partial delivery keeps what arrived and reports the failure separately', async () => {
  const interaction = fakeInteraction();
  let calls = 0;
  const originalFollowUp = interaction.followUp.bind(interaction);
  interaction.followUp = async (payload) => {
    calls += 1;
    // Call 1 carries the second chunk, call 2 fails on the third, and the
    // failure notice arrives on call 3.
    if (calls === 2) throw Object.assign(new Error('Missing Permissions'), { code: 50013 });
    return originalFollowUp(payload);
  };

  const command = createResearchCommand({
    service: service({ report: LONG_REPORT }),
    settings: {},
    getOwnerIds: () => [],
  });
  await command.execute(interaction);

  const edits = interaction.events.filter((event) => event.kind === 'edit').map((event) => event.payload.content);
  // The first chunk is still the first chunk: the failure did not overwrite it.
  assert.equal(edits.filter((content) => content.includes('# Report')).length, 1);
  assert.ok(
    !edits.some((content) => /Команда|не удалось|ошибк/i.test(content)),
    'the error text must not replace delivered report content',
  );
  // The failure notice exists, as its own private message that is not part of the
  // report text.
  assert.equal(interaction.followUps.length, 2, 'one chunk plus one failure notice');
  const notice = interaction.followUps.at(-1);
  assert.ok(!notice.content.includes('paragraph about correlation windows'), 'the notice is not report text');
  assert.equal(notice.flags, EPHEMERAL);
  assert.equal(notice.flags, EPHEMERAL);
  assert.deepEqual(notice.allowedMentions, { parse: [] });
});

test('a failure before any delivery still produces one private answer', async () => {
  const interaction = fakeInteraction();
  const command = createResearchCommand({
    service: service({ fail: Object.assign(new Error('OpenCode exited with code 2'), { code: 'RESEARCH_FAILED' }) }),
    settings: {},
    getOwnerIds: () => [],
  });
  await command.execute(interaction);

  assert.equal(interaction.followUps.length, 0);
  const last = interaction.events.at(-1);
  assert.equal(last.kind, 'edit');
  assert.ok(last.payload.content.length > 0);
  assert.doesNotMatch(last.payload.content, /OpenCode exited with code/);
  assert.deepEqual(last.payload.allowedMentions, { parse: [] });
});

test('deliverReport reports how much of the report landed', async () => {
  const interaction = fakeInteraction();
  const short = await deliverReport(interaction, 'short report');
  assert.deepEqual(short, { delivered: 1, mode: 'chunks', error: null });

  const empty = await deliverReport(fakeInteraction(), '');
  assert.deepEqual(empty, { delivered: 0, mode: 'empty', error: null });

  const attachment = await deliverReport(fakeInteraction(), HUGE_REPORT);
  assert.deepEqual(attachment, { delivered: 1, mode: 'attachment', error: null });
});

test('a report that needs no follow-up never sends a public message either', async () => {
  const interaction = fakeInteraction();
  const command = createResearchCommand({ service: service({ report: 'Короткий отчёт.' }), settings: {}, getOwnerIds: () => [] });
  await command.execute(interaction);
  assert.equal(interaction.followUps.length, 0);
  assert.equal(interaction.events.filter((event) => event.kind === 'reply').length, 0);
});
