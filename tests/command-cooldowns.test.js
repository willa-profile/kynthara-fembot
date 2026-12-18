'use strict';

/**
 * Per-user cooldowns across commands.
 *
 * `Math.max(0, Number(value) || 0)` was the shape used by four of these commands:
 * every unusable value - absent, empty, negative, non-numeric - collapsed to
 * zero, and zero means "no cooldown". A typo in the environment removed a rate
 * limit instead of falling back to the documented one. Each command now uses
 * `resolveCooldownMs`, and this file proves it by behaviour: a broken value still
 * rate-limits, an explicit 0 does not.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createAgentCommand } = require('../src/commands/agent');
const { createFemboyPicCommand } = require('../src/commands/femboypic');
const { createResearchCommand } = require('../src/commands/research');
const { createKnowledgeCommand } = require('../src/commands/knowledge');
const { CooldownStore, resolveCooldownMs } = require('../src/utils/limits');

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function interaction(options = {}) {
  const replies = [];
  return {
    user: { id: options.userId ?? 'user-1' },
    guildId: 'guild-1',
    channelId: 'channel-1',
    memberPermissions: { has: () => true },
    inGuild: () => true,
    deferred: false,
    replied: false,
    replies,
    options: {
      getSubcommand: () => options.subcommand ?? 'ask',
      getString: (name) => (name === 'query' ? 'question about alerts' : 'doc-1'),
      getInteger: () => null,
      getAttachment: () => null,
    },
    client: { application: { owner: null } },
    async reply(payload) { this.replied = true; replies.push(payload); return payload; },
    async deferReply() { this.deferred = true; },
    async editReply(payload) { replies.push(payload); return payload; },
    async followUp(payload) { replies.push(payload); return payload; },
  };
}

const BROKEN = ['abc', -5, Number.POSITIVE_INFINITY, ''];

test('/agent keeps a cooldown when the configured value is unusable', async () => {
  for (const value of BROKEN) {
    let clock = 0;
    const command = createAgentCommand({
      replyEngine: { generate: async () => 'answer', cancelRequest: () => false },
      settings: { agentCooldownMs: value },
      now: () => clock,
      cooldowns: new CooldownStore({ now: () => clock }),
    });
    await command.execute(interaction());
    clock += 50;
    const second = interaction();
    await command.execute(second);
    assert.match(second.replies[0].content, /Слишком часто/, `value: ${String(value)}`);
    assert.equal(second.deferred, false);
  }
});

test('/femboypic keeps a cooldown when the configured value is unusable', async () => {
  for (const value of BROKEN) {
    let clock = 0;
    let calls = 0;
    const command = createFemboyPicCommand({
      provider: { async fetchRandom() { calls += 1; return null; } },
      settings: { imageUserCooldownMs: value },
      downloadImageImpl: async () => ({ buffer: Buffer.alloc(0), contentType: 'image/jpeg' }),
      now: () => clock,
      userCooldowns: new CooldownStore({ now: () => clock }),
    });
    await command.execute(interaction());
    clock += 50;
    const second = interaction();
    await command.execute(second);
    assert.match(second.replies[0].content, /не так быстро/, `value: ${String(value)}`);
    assert.equal(calls, 1, 'the provider is not called for a rate-limited request');
  }
});

test('/research keeps a cooldown when the configured value is unusable', async () => {
  for (const value of BROKEN) {
    let clock = 0;
    let runs = 0;
    const command = createResearchCommand({
      service: {
        status: async () => ({}),
        resetSession: () => false,
        cancel: () => false,
        runResearch: async () => { runs += 1; return { report: 'ok' }; },
      },
      settings: { researchUserCooldownMs: value },
      getOwnerIds: () => ['user-1'],
      now: () => clock,
      userCooldowns: new CooldownStore({ now: () => clock }),
    });
    await command.execute(interaction({ subcommand: 'run' }));
    clock += 50;
    const second = interaction({ subcommand: 'run' });
    await command.execute(second);
    assert.match(second.replies[0].content, /не так быстро/, `value: ${String(value)}`);
    assert.equal(runs, 1);
  }
});

test('/knowledge add keeps a cooldown when the configured value is unusable', async () => {
  for (const value of BROKEN) {
    let clock = 0;
    let downloads = 0;
    const knowledgeBase = {
      countDocuments: () => 0,
      addDocument: async () => ({ id: 'd1', title: 'notes.txt', chunks: 1, duplicate: false, semantic: false }),
      listDocuments: () => [],
    };
    const command = createKnowledgeCommand({
      knowledgeBase,
      settings: { knowledgeIngestCooldownMs: value, knowledgeMaxConcurrentIndexing: 4 },
      now: () => clock,
      cooldowns: new CooldownStore({ now: () => clock }),
      fetchImpl: async () => { downloads += 1; return { ok: true, status: 200, headers: {}, arrayBuffer: async () => Buffer.from('text') }; },
    });
    const first = interaction({ subcommand: 'add' });
    first.options.getAttachment = () => ({ url: 'https://cdn.discordapp.com/attachments/1/2/notes.txt', name: 'notes.txt', size: 10, contentType: 'text/plain' });
    await command.execute(first);
    clock += 50;
    const second = interaction({ subcommand: 'add' });
    second.options.getAttachment = () => ({ url: 'https://cdn.discordapp.com/attachments/1/2/notes.txt', name: 'notes.txt', size: 10, contentType: 'text/plain' });
    await command.execute(second);
    assert.match(second.replies[0].content, /Слишком часто/, `value: ${String(value)}`);
    assert.equal(downloads, 1);
  }
});

test('an explicit zero disables each cooldown on purpose', async () => {
  assert.equal(resolveCooldownMs(0, { defaultMs: 30_000 }), 0);
  let clock = 0;
  const cooldowns = new CooldownStore({ now: () => clock });
  const command = createAgentCommand({
    replyEngine: { generate: async () => 'answer', cancelRequest: () => false },
    settings: { agentCooldownMs: 0 },
    now: () => clock,
    cooldowns,
  });
  const first = interaction();
  const second = interaction();
  await command.execute(first);
  await command.execute(second);
  assert.ok(first.deferred && second.deferred, 'both requests ran');
});
