'use strict';

const { SlashCommandBuilder } = require('discord.js');

const { CooldownStore } = require('../utils/limits');
const { friendlyWebError } = require('../web/errors');
const { clip, deferEphemeral, respond, respondLong } = require('./ui');

function buildData() {
  return new SlashCommandBuilder()
    .setName('wiki')
    .setDescription('Краткая статья из Wikipedia со ссылкой на источник')
    .addStringOption((option) => option
      .setName('query')
      .setDescription('Что искать в Wikipedia')
      .setRequired(true)
      .setMinLength(2)
      .setMaxLength(300))
    .addStringOption((option) => option
      .setName('lang')
      .setDescription('Язык Wikipedia')
      .addChoices(
        { name: 'Русский', value: 'ru' },
        { name: 'English', value: 'en' },
        { name: 'Deutsch', value: 'de' },
        { name: 'Français', value: 'fr' },
        { name: 'Español', value: 'es' },
        { name: 'Italiano', value: 'it' },
        { name: '日本語', value: 'ja' },
        { name: 'Українська', value: 'uk' },
        { name: 'Polski', value: 'pl' },
      ));
}

const data = buildData();

function formatWiki(result) {
  const lines = [`📚 **${result.title}**`];
  if (result.description) lines.push(result.description);

  lines.push('', clip(result.extract, 1600));

  if (result.type === 'disambiguation' && Array.isArray(result.alternatives) && result.alternatives.length > 0) {
    lines.push('', `Возможные значения: ${result.alternatives.join(', ')}`);
  }

  lines.push(
    '',
    `🔗 ${result.url}`,
    `Источник: ${result.source} (${result.license})`,
  );

  return lines.join('\n');
}

function createWikiCommand({
  provider,
  settings = {},
  logger = null,
  userCooldowns = new CooldownStore(),
} = {}) {
  if (!provider || typeof provider.lookup !== 'function') {
    throw new TypeError('The /wiki command requires a Wikipedia provider.');
  }

  const cooldownMs = Math.max(0, Number(settings.webUserCooldownMs) || 0);

  return {
    data,
    async execute(interaction) {
      const userKey = `wiki:user:${interaction.user?.id ?? 'unknown'}`;
      if (!userCooldowns.tryConsume(userKey, cooldownMs)) {
        await respond(interaction, 'ой, не так быстро~ подожди пару секунд перед следующим запросом. :3');
        return;
      }

      const query = String(interaction.options.getString('query', true) ?? '').trim();
      const lang = interaction.options.getString('lang') || 'ru';

      await deferEphemeral(interaction);

      try {
        const result = await provider.lookup(query, lang);
        if (!result) {
          await respond(interaction, `не нашла статью по запросу «${clip(query, 120)}». Попробуй сформулировать иначе.`);
          return;
        }

        await respondLong(interaction, formatWiki(result), 'wiki.md');
      } catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`/wiki failed: ${error?.message ?? error}`);
        }
        await respond(interaction, friendlyWebError(error));
      }
    },
  };
}

module.exports = {
  buildData,
  createWikiCommand,
  formatWiki,
};
