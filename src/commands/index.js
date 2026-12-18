'use strict';

const crypto = require('crypto');

const { MessageFlags } = require('discord.js');

const { CooldownStore } = require('../utils/limits');
const { createModelCommand } = require('./model');
const { createCloudTestCommand } = require('./cloudtest');
const { createFemboyPicCommand } = require('./femboypic');
const { createResearchCommand } = require('./research');
const { createWebCommand } = require('./web');
const { createWikiCommand } = require('./wiki');
const { createWeatherCommand } = require('./weather');
const { createAnimeCommand } = require('./anime');
const { createDefineCommand } = require('./define');
const { createAgentCommand } = require('./agent');
const { createKnowledgeCommand } = require('./knowledge');
const { createKyntharaCommand } = require('./kynthara');

function buildCommands(context) {
  const commands = [
    createModelCommand({
      modelManager: context.modelManager,
      settings: context.settings,
      replyEngine: context.replyEngine,
      getOwnerIds: context.getOwnerIds,
    }),
    createFemboyPicCommand({
      provider: context.imageProvider,
      settings: context.settings,
      logger: context.logger,
    }),
  ];

  if (context.settings?.localAgentEnabled !== false && context.replyEngine) {
    commands.push(createAgentCommand({ replyEngine: context.replyEngine, settings: context.settings, logger: context.logger }));
  }
  if (context.kynthara && context.settings?.kynthara?.enabled) {
    const kyntharaCommand = createKyntharaCommand({
      kynthara: context.kynthara,
      replyEngine: context.replyEngine,
      settings: context.settings,
      getOwnerIds: context.getOwnerIds,
      logger: context.logger,
    });
    commands.push(kyntharaCommand);
  }
  if (context.knowledgeBase) {
    commands.push(createKnowledgeCommand({ knowledgeBase: context.knowledgeBase, settings: context.settings, getOwnerIds: context.getOwnerIds, logger: context.logger }));
  }

  if (context.replyEngine) {
    commands.push(createCloudTestCommand({
      replyEngine: context.replyEngine,
      getOwnerIds: context.getOwnerIds,
      logger: context.logger,
    }));
  }

  if (context.researchService) {
    commands.push(createResearchCommand({
      service: context.researchService,
      settings: context.settings,
      getOwnerIds: context.getOwnerIds,
      logger: context.logger,
    }));
  }

  if (context.webTools) {
    const webCooldowns = new CooldownStore();
    const common = {
      settings: context.settings,
      logger: context.logger,
      userCooldowns: webCooldowns,
    };

    commands.push(
      createWebCommand({
        tools: context.webTools,
        settings: context.settings,
        getOwnerIds: context.getOwnerIds,
        logger: context.logger,
        userCooldowns: webCooldowns,
      }),
      createWikiCommand({
        provider: context.webTools.providers.wikipedia,
        ...common,
      }),
      createWeatherCommand({
        provider: context.webTools.providers.openMeteo,
        ...common,
      }),
      createAnimeCommand({
        provider: context.webTools.providers.anime || context.webTools.providers.jikan,
        ...common,
      }),
      createDefineCommand({
        provider: context.webTools.providers.dictionary,
        ...common,
      }),
    );
  }

  return commands;
}

function commandPayloads(commands) {
  return commands.map((command) => command.data.toJSON());
}

async function registerGuildCommands(guild, commands) {
  if (!guild?.commands?.set) return false;
  await guild.commands.set(commandPayloads(commands));
  return true;
}

/**
 * Registers slash commands. Guild commands are used so the commands appear
 * immediately after a restart. If the bot is not in a guild yet, global
 * registration is used as a fallback.
 */
async function registerCommands(client, commands, logger) {
  if (!client || commands.length === 0) return false;

  const guilds = client.guilds?.cache ? [...client.guilds.cache.values()] : [];
  if (guilds.length > 0) {
    for (const guild of guilds) {
      try {
        await registerGuildCommands(guild, commands);
      } catch (error) {
        logger?.warn?.(`Could not register slash commands in guild ${guild?.id ?? 'unknown'}: ${error?.message ?? error}`);
      }
    }
    logger?.info?.(`Registered ${commands.length} slash command(s) in ${guilds.length} guild(s).`);
    return true;
  }

  try {
    if (client.application?.commands?.set) {
      await client.application.commands.set(commandPayloads(commands));
      logger?.info?.(`Registered ${commands.length} global slash command(s).`);
      return true;
    }
  } catch (error) {
    logger?.warn?.(`Could not register global slash commands: ${error?.message ?? error}`);
  }

  return false;
}

// A failed slash command must tell the user something true and actionable, and
// exactly once. The old notice ("oops, something broke~ :3") said nothing about
// what happened, carried no way to correlate it with the logs, and could be sent
// on top of a message the command had already delivered itself.
function failurePayload(interaction, error, correlationId) {
  const code = String(error?.code ?? '');
  const name = String(error?.name ?? '');
  const message = String(error?.message ?? '');
  const timeout = name === 'AbortError' || /timed? ?out/i.test(message) || code === 'OLLAMA_TIMEOUT';
  const rateLimited = code === '429' || name === 'RateLimitError';
  const permissions = ['50001', '50013'].includes(code) || /Missing Permissions/i.test(message);
  const suffix = `Запрос: ${correlationId}.`;
  if (rateLimited) return `Discord ограничил частоту запросов, команда не выполнена. ${suffix} Повтори через несколько секунд.`;
  if (permissions) return `У бота нет прав на это действие в этом канале, команда не выполнена. ${suffix}`;
  if (timeout) return `Команда не успела выполниться за отведённое время. ${suffix} Попробуй ещё раз.`;
  return `Команда завершилась ошибкой и не сообщила результат. ${suffix} Если повторится — пришли этот ID, по нему видно причину в логах.`;
}

async function handleInteraction(interaction, commands, logger) {
  if (!interaction || typeof interaction.isChatInputCommand !== 'function') return;
  if (!interaction.isChatInputCommand()) return;

  const command = commands.find((item) => item.data.name === interaction.commandName);
  if (!command) return;

  // One user-visible notification per failed interaction, whatever path fails.
  const notifyFailure = async (error, correlationId) => {
    if (interaction.__fembotFailureReported) return;
    interaction.__fembotFailureReported = true;
    const payload = { content: failurePayload(interaction, error, correlationId), allowedMentions: { parse: [] } };
    try {
      if (interaction.deferred || interaction.replied) await interaction.editReply(payload);
      else await interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
    } catch {
      // The interaction may already be expired; nothing else to do.
    }
  };

  const correlationId = crypto.randomBytes(3).toString('hex');
  try {
    await command.execute(interaction);
  } catch (error) {
    // The ID ties the user's message to this exact log line.
    logger?.error?.(`Slash command /${interaction.commandName} failed [${correlationId}]`, error);
    if (interaction.__fembotFailureReported) return;
    await notifyFailure(error, correlationId);
  }
}

module.exports = {
  buildCommands,
  commandPayloads,
  handleInteraction,
  registerCommands,
  registerGuildCommands,
};
