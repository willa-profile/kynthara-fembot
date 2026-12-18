'use strict';

const { SlashCommandBuilder } = require('discord.js');

const { CooldownStore } = require('../utils/limits');
const { friendlyWebError } = require('../web/errors');
const { clip, deferEphemeral, respond } = require('./ui');

function buildData() {
  return new SlashCommandBuilder()
    .setName('anime')
    .setDescription('Поиск аниме или манги (Jikan/Kitsu, только SFW)')
    .addStringOption((option) => option
      .setName('query')
      .setDescription('Название аниме или манги')
      .setRequired(true)
      .setMinLength(2)
      .setMaxLength(200))
    .addStringOption((option) => option
      .setName('type')
      .setDescription('Что искать')
      .addChoices(
        { name: 'Аниме', value: 'anime' },
        { name: 'Манга', value: 'manga' },
      ));
}

const data = buildData();

function formatAnime(items, type = 'anime') {
  const kind = type === 'manga' ? 'манга' : 'аниме';
  const lines = [`🎬 **Результаты: ${kind}**`];

  items.forEach((item, index) => {
    const title = item.titleEnglish && item.titleEnglish !== item.title
      ? `${item.title} / ${item.titleEnglish}`
      : item.title;

    const meta = [];
    if (item.score !== null && item.score !== undefined) meta.push(`★ ${item.score}`);
    if (kind === 'аниме' && item.episodes) meta.push(`${item.episodes} эп.`);
    if (kind === 'манга' && item.chapters) meta.push(`${item.chapters} гл.`);
    if (item.volumes) meta.push(`${item.volumes} т.`);
    if (item.year) meta.push(String(item.year));
    if (item.status) meta.push(item.status);

    lines.push('', `${index + 1}. **${title}**${meta.length > 0 ? ` — ${meta.join(' · ')}` : ''}`);
    if (item.synopsis) lines.push(clip(item.synopsis, 350));
    if (item.url) lines.push(`🔗 ${item.url}`);
  });

  const source = items.find((item) => item.source)?.source
    || 'Jikan / MyAnimeList';
  lines.push('', `Источник: ${source} · только SFW`);
  return lines.join('\n');
}

function createAnimeCommand({
  provider,
  settings = {},
  logger = null,
  userCooldowns = new CooldownStore(),
} = {}) {
  if (!provider || typeof provider.search !== 'function') {
    throw new TypeError('The /anime command requires a Jikan provider.');
  }

  const cooldownMs = Math.max(0, Number(settings.webUserCooldownMs) || 0);

  return {
    data,
    async execute(interaction) {
      const userKey = `anime:user:${interaction.user?.id ?? 'unknown'}`;
      if (!userCooldowns.tryConsume(userKey, cooldownMs)) {
        await respond(interaction, 'ой, не так быстро~ подожди пару секунд перед следующим запросом. :3');
        return;
      }

      const query = String(interaction.options.getString('query', true) ?? '').trim();
      const type = interaction.options.getString('type') || 'anime';

      await deferEphemeral(interaction);

      try {
        const items = await provider.search(query, type);
        if (!Array.isArray(items) || items.length === 0) {
          await respond(interaction, `ничего SFW не нашла по запросу «${clip(query, 120)}». Попробуй другое название.`);
          return;
        }
        await respond(interaction, formatAnime(items, type));
      } catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`/anime failed: ${error?.message ?? error}`);
        }
        await respond(interaction, friendlyWebError(error));
      }
    },
  };
}

module.exports = {
  buildData,
  createAnimeCommand,
  formatAnime,
};
