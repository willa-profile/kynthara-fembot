'use strict';

const { SlashCommandBuilder } = require('discord.js');

const { CooldownStore } = require('../utils/limits');
const { friendlyWebError } = require('../web/errors');
const { deferEphemeral, respond } = require('./ui');

function buildData() {
  return new SlashCommandBuilder()
    .setName('define')
    .setDescription('Определение английского слова через dictionaryapi.dev')
    .addStringOption((option) => option
      .setName('word')
      .setDescription('Английское слово (например, serendipity)')
      .setRequired(true)
      .setMinLength(1)
      .setMaxLength(41));
}

const data = buildData();

function formatDefinition(result) {
  const lines = [`📖 **${result.word}**${result.phonetic ? ` ${result.phonetic}` : ''}`];
  if (result.origin) lines.push(`Происхождение: ${result.origin}`);

  result.meanings.forEach((meaning, meaningIndex) => {
    lines.push('', `${meaningIndex + 1}. *${meaning.partOfSpeech || 'значение'}*`);
    for (const definition of meaning.definitions) {
      lines.push(`   • ${definition.definition}`);
      if (definition.example) lines.push(`     _${definition.example}_`);
    }
  });

  lines.push('', 'Источник: dictionaryapi.dev');
  return lines.join('\n');
}

function createDefineCommand({
  provider,
  settings = {},
  logger = null,
  userCooldowns = new CooldownStore(),
} = {}) {
  if (!provider || typeof provider.define !== 'function') {
    throw new TypeError('The /define command requires a dictionary provider.');
  }

  const cooldownMs = Math.max(0, Number(settings.webUserCooldownMs) || 0);

  return {
    data,
    async execute(interaction) {
      const userKey = `define:user:${interaction.user?.id ?? 'unknown'}`;
      if (!userCooldowns.tryConsume(userKey, cooldownMs)) {
        await respond(interaction, 'ой, не так быстро~ подожди пару секунд перед следующим запросом. :3');
        return;
      }

      const word = String(interaction.options.getString('word', true) ?? '').trim();

      await deferEphemeral(interaction);

      try {
        const result = await provider.define(word);
        if (!result) {
          await respond(interaction, `не нашла слово «${word}» в английском словаре.`);
          return;
        }
        await respond(interaction, formatDefinition(result));
      } catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`/define failed: ${error?.message ?? error}`);
        }
        await respond(interaction, friendlyWebError(error));
      }
    },
  };
}

module.exports = {
  buildData,
  createDefineCommand,
  formatDefinition,
};
