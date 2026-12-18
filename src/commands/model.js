'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { ModelUnavailableError, UnknownModelError, SUPPORTED_MODELS } = require('../ai/modelManager');
const { canManageModels } = require('./auth');
const { safeCode } = require('../ai/providers/diagnostics');

function buildData() {
  return new SlashCommandBuilder()
    .setName('model')
    .setDescription('Показать или сменить локальную модель')
    .addSubcommand((subcommand) => subcommand
      .setName('list')
      .setDescription('Показать все поддерживаемые модели и их доступность'))
    .addSubcommand((subcommand) => subcommand
      .setName('current')
      .setDescription('Показать текущую модель'))
    .addSubcommand((subcommand) => subcommand
      .setName('set')
      .setDescription('Переключиться на другую локальную модель')
      .addStringOption((option) => option
        .setName('model')
        .setDescription('Модель для переключения (только из списка)')
        .setRequired(true)
        .addChoices(...SUPPORTED_MODELS.map((model) => ({ name: `${model.alias} — ${model.displayName}`, value: model.alias })))));
}

const data = buildData();

function statusText(model) {
  if (model.installed === true) return 'установлена';
  if (model.installed === false) return 'не установлена';
  return 'статус неизвестен';
}

function formatModelLine(model) {
  return `• **${model.displayName}** — \`${model.alias}\` / \`${model.id}\` — ${statusText(model)}`;
}

function formatRuntimeStatus(model, runtime) {
  if (!runtime) return '';
  if (!runtime.enabled) {
    return 'Фактически отвечают локальные правила: `AI_ENABLED=false`. Выбранная модель не вызывалась.';
  }
  // Say which fact is established, not a single word "available" that reads as
  // "works". Installed and reachable is a probe result; only a completed
  // generation is verification.
  if (runtime.lastUsedModel === model.id) {
    return `Установлена, доступна и проверена генерацией: последний успешный ответ пришёл от Ollama через \`${model.id}\`.`;
  }
  if (runtime.checked) {
    return [
      `Установлена в Ollama и отвечает на проверку, но генерация ещё не подтверждена: за этот запуск успешных ответов через \`${model.id}\` не было.`,
      'Это не ошибка и не признак нерабочей модели — первый ответ подтвердит её.',
    ].join(' ');
  }
  return 'Ollama недоступна или модель не установлена; сейчас отвечают локальные правила.';
}

function formatCloudStatus(runtime) {
  const cloud = runtime?.cloud;
  if (!cloud?.enabled) return '';
  if (!cloud.configured) {
    return 'Облачный провайдер выключен по факту: `GEMINI_API_KEY` не задан, поэтому отвечает только локальная модель. Проверить после настройки: `/cloudtest`.';
  }
  // A configured key that failed its readiness probe is the exact state that used
  // to look like "the cloud works but the bot answers locally". Say it out loud.
  // The reason is a category code from our own client, and it is printed only
  // when it really is one: a provider sentence can never stand in for a code.
  // The three lower-case words are ours too (see ensureCloudReady).
  const LOCAL_PROBE_REASONS = /^(?:unavailable|not-configured|cooldown)$/u;
  const probeCode = safeCode(cloud.probeReason) ?? (LOCAL_PROBE_REASONS.test(String(cloud.probeReason ?? '')) ? cloud.probeReason : null);
  if (cloud.probePassed === false && probeCode && probeCode !== 'NOT_CHECKED') {
    return `Облачный провайдер: \`${cloud.model}\`, ключ задан, но проверка не прошла (\`${probeCode}\`): сейчас отвечает локальная модель. Точный код и время — \`/cloudtest\`.`;
  }
  const verified = runtime.lastUsedModel === cloud.model;
  return verified
    ? `Облачный провайдер: \`${cloud.model}\`, ключ задан; последний успешный ответ пришёл от него.`
    : `Облачный провайдер: \`${cloud.model}\`, ключ задан; в этом запуске он ещё не отвечал. Проверка: \`/cloudtest\`.`;
}

function formatCurrent(model, runtime = null) {
  const base = `Сейчас я работаю на **${model.displayName}** (\`${model.id}\`). :3`;
  const status = formatRuntimeStatus(model, runtime);
  const cloud = formatCloudStatus(runtime);
  return [base, status, cloud].filter(Boolean).join('\n');
}

function formatList(models, current) {
  return [
    'Мур! Доступные локальные модели:',
    ...models.map(formatModelLine),
    '',
    `Текущая: **${current.displayName}** (\`${current.id}\`).`,
  ].join('\n');
}

async function respond(interaction, content) {
  const payload = { content, allowedMentions: { parse: [] } };
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

async function refreshStatus(manager, force = false) {
  if (!manager) return;
  if (manager.initialized && !force) return;
  try {
    await manager.refreshInstalled();
  } catch {
    // Keep the previous known state; the command still works.
  }
}

function createModelCommand({ modelManager, settings = null, replyEngine = null, getOwnerIds = () => [] } = {}) {
  if (!modelManager) throw new TypeError('The /model command requires a model manager.');

  return {
    data,
    async execute(interaction) {
      const subcommand = typeof interaction.options?.getSubcommand === 'function'
        ? interaction.options.getSubcommand(false)
        : null;
      const actionOption = interaction.options?.getString?.('action') ?? null;
      const modelOption = interaction.options?.getString?.('model') ?? null;
      const action = subcommand ?? actionOption ?? (modelOption ? 'set' : 'current');

      await refreshStatus(modelManager, action === 'list');
      const current = modelManager.getCurrent();
      const runtime = typeof replyEngine?.getModelStatus === 'function'
        ? replyEngine.getModelStatus()
        : (settings?.aiEnabled === false
          ? { id: current.id, enabled: false, checked: false, lastUsedModel: null }
          : null);

      if (action === 'list') {
        await respond(interaction, formatList(modelManager.list(), current));
        return;
      }

      if (action === 'set') {
        if (!canManageModels(interaction, getOwnerIds())) {
          await respond(
            interaction,
            'ой~ менять модель может только владелец бота или администратор сервера.',
          );
          return;
        }

        if (!modelOption) {
          await respond(
            interaction,
            'какую модель выбрать? `/model set qwen25`, `qwen35`, `gemma` или `minicpm`.',
          );
          return;
        }

        try {
          const result = await modelManager.setModel(modelOption);
          if (!result.changed) {
            await respond(
              interaction,
              `я уже работаю на **${result.model.displayName}** (\`${result.model.id}\`). :3`,
            );
            return;
          }

          const status = formatRuntimeStatus(result.model, runtime);
          await respond(
            interaction,
            `Мур! Теперь выбрана **${result.model.displayName}** (\`${result.model.id}\`). :3` +
            (status ? `\n${status}` : '\nНовые запросы пойдут уже в эту модель.'),
          );
        } catch (error) {
          if (error instanceof UnknownModelError) {
            await respond(
              interaction,
              'такой модели нет в списке. Доступно: `qwen25`, `qwen35`, `gemma`, `minicpm`.',
            );
            return;
          }

          if (error instanceof ModelUnavailableError) {
            await respond(
              interaction,
              `Ollama не подтвердила модель \`${modelOption}\`, поэтому осталась прежняя: ` +
              `**${current.displayName}** (\`${current.id}\`).`,
            );
            return;
          }

          await respond(
            interaction,
            `не получилось переключить модель, осталась прежняя: ` +
            `**${current.displayName}** (\`${current.id}\`).`,
          );
        }
        return;
      }

      await respond(
        interaction,
        `${formatCurrent(current, runtime)}\n\n` +
        'Посмотреть все: `/model list`. Переключить: `/model set <модель>` (владелец или админ).',
      );
    },
  };
}

module.exports = {
  buildData,
  createModelCommand,
  formatCurrent,
  formatRuntimeStatus,
  formatList,
  formatModelLine,
  statusText,
};
