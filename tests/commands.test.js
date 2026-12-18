'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { MessageFlags } = require('discord.js');

const {
  ModelUnavailableError,
  SUPPORTED_MODELS,
  UnknownModelError,
} = require('../src/ai/modelManager');
const {
  createModelCommand,
  formatCurrent,
  formatList,
} = require('../src/commands/model');
const { handleInteraction } = require('../src/commands');

const CURRENT = {
  alias: 'qwen25',
  displayName: 'Qwen2.5 1.5B',
  id: 'qwen2.5:1.5b',
  installed: true,
};

function fakeInteraction({ action = null, model = null, userId = 'user-1', admin = false } = {}) {
  const replies = [];
  const edits = [];
  return {
    user: { id: userId },
    memberPermissions: { has: () => admin },
    options: {
      getString(name) {
        if (name === 'action') return action;
        if (name === 'model') return model;
        return null;
      },
    },
    deferred: false,
    replied: false,
    client: { application: { owner: null } },
    async reply(payload) {
      this.replied = true;
      replies.push(payload);
      return payload;
    },
    async editReply(payload) {
      edits.push(payload);
      return payload;
    },
    replies,
    edits,
  };
}

function makeManager(overrides = {}) {
  const calls = [];
  const manager = {
    initialized: true,
    calls,
    getCurrent: () => CURRENT,
    list: () => SUPPORTED_MODELS.map((model) => ({ ...model, installed: true })),
    async setModel(value) {
      calls.push(value);
      return {
        changed: true,
        previous: 'qwen2.5:1.5b',
        model: SUPPORTED_MODELS.find((model) => model.alias === value || model.id === value) ?? CURRENT,
      };
    },
    ...overrides,
  };
  return manager;
}

test('the model command is registered with list, current and set subcommands', () => {
  const { buildData } = require('../src/commands/model');
  const json = buildData().toJSON();

  assert.equal(json.name, 'model');
  const names = json.options.map((option) => option.name);
  assert.deepEqual(names, ['list', 'current', 'set']);

  const setOption = json.options.find((option) => option.name === 'set');
  const modelOption = setOption.options.find((option) => option.name === 'model');
  assert.equal(modelOption.required, true);
  assert.deepEqual(modelOption.choices.map((choice) => choice.value), [
    'qwen25', 'qwen35', 'qwen35-4b', 'gemma', 'minicpm',
  ]);
});

test('model list shows all supported models', () => {
  const text = formatList(
    SUPPORTED_MODELS.map((model) => ({ ...model, installed: true })),
    CURRENT,
  );

  for (const model of SUPPORTED_MODELS) {
    assert.match(text, new RegExp(model.displayName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(text, new RegExp(model.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
  assert.match(text, /Текущая/);
});

test('/model current reports the active model', async () => {
  const command = createModelCommand({ modelManager: makeManager() });
  const interaction = fakeInteraction({ action: 'current' });

  await command.execute(interaction);

  assert.match(interaction.replies[0].content, /Qwen2\.5 1\.5B/);
  assert.equal(interaction.replies[0].flags, MessageFlags.Ephemeral);
});

test('/model list reports availability', async () => {
  const command = createModelCommand({ modelManager: makeManager() });
  const interaction = fakeInteraction({ action: 'list' });

  await command.execute(interaction);

  assert.match(interaction.replies[0].content, /qwen3\.5:0\.8b/);
  assert.match(interaction.replies[0].content, /установлена/);
});

test('unauthorized users cannot switch models', async () => {
  const manager = makeManager();
  const command = createModelCommand({ modelManager: manager, getOwnerIds: () => [] });
  const interaction = fakeInteraction({ action: 'set', model: 'gemma', admin: false });

  await command.execute(interaction);

  assert.equal(manager.calls.length, 0);
  assert.match(interaction.replies[0].content, /владелец бота или администратор/);
});

test('the bot owner can switch models', async () => {
  const manager = makeManager();
  const command = createModelCommand({
    modelManager: manager,
    getOwnerIds: () => ['owner-1'],
  });
  const interaction = fakeInteraction({ action: 'set', model: 'gemma', userId: 'owner-1' });

  await command.execute(interaction);

  assert.deepEqual(manager.calls, ['gemma']);
  assert.match(interaction.replies[0].content, /Gemma 3 1B Abliterated/);
  assert.match(interaction.replies[0].content, /Новые запросы/);
});

test('a guild administrator can switch models', async () => {
  const manager = makeManager();
  const command = createModelCommand({ modelManager: manager, getOwnerIds: () => [] });
  const interaction = fakeInteraction({ action: 'set', model: 'minicpm', admin: true });

  await command.execute(interaction);

  assert.deepEqual(manager.calls, ['minicpm']);
  assert.match(interaction.replies[0].content, /MiniCPM5 2B Heretic/);
});

test('a failed switch reports the previous model', async () => {
  const manager = makeManager({
    async setModel() {
      throw new ModelUnavailableError('huihui_ai/gemma3-abliterated:1b');
    },
  });
  const command = createModelCommand({ modelManager: manager, getOwnerIds: () => ['owner-1'] });
  const interaction = fakeInteraction({ action: 'set', model: 'gemma', userId: 'owner-1' });

  await command.execute(interaction);

  assert.match(interaction.replies[0].content, /Ollama не подтвердила/);
  assert.match(interaction.replies[0].content, /Qwen2\.5 1\.5B/);
});

test('an unknown model is rejected with the supported list', async () => {
  const manager = makeManager({
    async setModel() {
      throw new UnknownModelError('not-real');
    },
  });
  const command = createModelCommand({ modelManager: manager, getOwnerIds: () => ['owner-1'] });
  const interaction = fakeInteraction({ action: 'set', model: 'not-real', userId: 'owner-1' });

  await command.execute(interaction);

  assert.match(interaction.replies[0].content, /qwen25/);
  assert.match(interaction.replies[0].content, /minicpm/);
});

test('the model command never exposes the system prompt', async () => {
  const command = createModelCommand({ modelManager: makeManager() });
  const interaction = fakeInteraction({ action: 'current' });

  await command.execute(interaction);

  const content = interaction.replies[0].content;
  assert.doesNotMatch(content, /Ты FemBot/);
  assert.doesNotMatch(content, /CANONICAL SYSTEM PROMPT/);
});

test('interaction errors are handled without leaking internals', async () => {
  const logs = [];
  const logger = { error: (message) => logs.push(message), warn() {}, info() {}, debug() {} };
  const commands = [{
    data: { name: 'model' },
    async execute() {
      throw new Error('secret internal detail');
    },
  }];
  const interaction = fakeInteraction({ action: 'current' });
  interaction.isChatInputCommand = () => true;
  interaction.commandName = 'model';

  await handleInteraction(interaction, commands, logger);

  // Truthful, specific, and correlatable — not "something broke, try again :3".
  assert.match(interaction.replies[0].content, /Команда завершилась ошибкой/);
  assert.match(interaction.replies[0].content, /Запрос: [0-9a-f]{6}/);
  assert.doesNotMatch(interaction.replies[0].content, /secret internal detail/);
  assert.doesNotMatch(interaction.replies[0].content, /сломалось/);
  assert.ok(logs.some((message) => message.includes('/model')));
  // The correlation ID in the user message is the one in the log line.
  const id = interaction.replies[0].content.match(/Запрос: ([0-9a-f]{6})/)[1];
  assert.ok(logs.some((message) => message.includes(`[${id}]`)), 'log line must carry the same request id');
  // One failed interaction produces one notification.
  assert.equal(interaction.replies.length, 1);
});

test('a failed command is reported once even when it already replied', async () => {
  const logs = [];
  const logger = { error: (message) => logs.push(message), warn() {}, info() {}, debug() {} };
  const commands = [{
    data: { name: 'knowledge' },
    async execute(interaction) {
      // The command reported its own failure, then rethrew.
      interaction.__fembotFailureReported = true;
      await interaction.reply({ content: 'Документ не найден.', flags: 64 });
      throw new Error('cleanup failed after reporting');
    },
  }];
  const interaction = fakeInteraction({ action: 'current' });
  interaction.isChatInputCommand = () => true;
  interaction.commandName = 'knowledge';

  await handleInteraction(interaction, commands, logger);
  assert.equal(interaction.replies.length, 1);
  assert.match(interaction.replies[0].content, /Документ не найден/);
});
