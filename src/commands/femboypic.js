'use strict';

const { SlashCommandBuilder, AttachmentBuilder, MessageFlags } = require('discord.js');
const { CooldownStore, resolveCooldownMs } = require('../utils/limits');
const { SlidingWindowLimiter } = require('../utils/limits');
const { downloadImage, safeImageFilename } = require('../images/imageValidator');

// Matches IMAGE_USER_COOLDOWN_MS in settings.js.
const DEFAULT_IMAGE_COOLDOWN_MS = 30_000;

function buildData() {
  return new SlashCommandBuilder()
    .setName('femboypic')
    .setDescription('Случайная SFW-иллюстрация (Danbooru/Safebooru)');
}

const data = buildData();

function buildCaption(post) {
  const artistLabel = post.artistLabel || 'Художник';
  const sourceName = post.sourceName ? ` (${post.sourceName})` : '';

  return [
    'Ня! Нашла тебе кое-что милое! :3',
    '',
    `Источник${sourceName}: ${post.postUrl}`,
    `${artistLabel}: ${post.artist}`,
    `Рейтинг: ${post.ratingLabel || 'General (G)'} — только SFW`,
    'Это иллюстрация, а не фотография реального человека.',
  ].join('\n');
}

async function respond(interaction, content, { ephemeral = true } = {}) {
  const payload = { content, allowedMentions: { parse: [] } };
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply({ ...payload, flags: ephemeral ? MessageFlags.Ephemeral : undefined });
}

function createFemboyPicCommand({
  provider,
  settings = {},
  logger = null,
  downloadImageImpl = downloadImage,
  userCooldowns = new CooldownStore(),
  globalLimiter = null,
  now = Date.now,
} = {}) {
  if (!provider || typeof provider.fetchRandom !== 'function') {
    throw new TypeError('The /femboypic command requires an image provider.');
  }

  const userCooldownMs = resolveCooldownMs(settings.imageUserCooldownMs, { defaultMs: DEFAULT_IMAGE_COOLDOWN_MS });
  const globalLimit = Math.max(1, Number(settings.imageGlobalLimit) || 5);
  const globalWindowMs = Math.max(1, Number(settings.imageGlobalWindowMs) || 60_000);
  const limiter = globalLimiter ?? new SlidingWindowLimiter({ limit: globalLimit, windowMs: globalWindowMs, now });

  return {
    data,
    async execute(interaction) {
      if (typeof interaction.inGuild === 'function' && !interaction.inGuild()) {
        await respond(interaction, 'картинки живут только на сервере~ :3');
        return;
      }

      const userKey = `femboypic:user:${interaction.user?.id ?? 'unknown'}`;
      if (!userCooldowns.tryConsume(userKey, userCooldownMs)) {
        await respond(interaction, 'ой, не так быстро~ подожди немного перед следующей картинкой. :3');
        return;
      }

      if (!limiter.tryConsume('femboypic:global')) {
        await respond(interaction, 'ня... слишком много запросов картинок. попробуй через минуту~');
        return;
      }

      await interaction.deferReply();

      try {
        const post = await provider.fetchRandom();
        if (!post) {
          await interaction.editReply({
            content: 'ня... не нашла подходящую SFW-картинку. попробуй позже, фильтры я не ослабляю. :3',
            allowedMentions: { parse: [] },
          });
          return;
        }

        // The download goes through the SSRF-safe fetcher: the hostname is
        // resolved and must be public, redirects are re-validated before they are
        // requested, and the timeout and byte cap are enforced by the transport.
        const image = await downloadImageImpl(post.imageUrl, {
          timeoutMs: settings.imageTimeoutMs,
          maxBytes: settings.imageMaxBytes,
        });

        // Named from the verified content type, not from `post.fileExt`: the
        // extension has to come from a closed set, never from provider data.
        const attachment = new AttachmentBuilder(image.buffer, {
          name: safeImageFilename(post, image),
          description: 'SFW illustration from Danbooru',
        });

        await interaction.editReply({
          content: buildCaption(post),
          files: [attachment],
          allowedMentions: { parse: [] },
        });
      } catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`/femboypic failed: ${error?.message ?? error}`);
        }

        await interaction.editReply({
          content: 'ой, не получилось достать картинку~ попробуй ещё раз позже :3',
          allowedMentions: { parse: [] },
        });
      }
    },
  };
}

module.exports = {
  buildCaption,
  buildData,
  createFemboyPicCommand,
  safeImageFilename,
};
