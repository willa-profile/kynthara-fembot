'use strict';

const { SlashCommandBuilder, AttachmentBuilder, MessageFlags } = require('discord.js');

const { CooldownStore, resolveCooldownMs } = require('../utils/limits');

const PRIVATE_REPLY_LIMIT = 1800;
// Plain messages are rate-limited by the bot (USER_COOLDOWN_MS); slash commands
// were not, so /agent ask could be re-issued as fast as a user can type and hold
// the single local generation slot. A per-user cooldown keeps the feature while
// bounding the cost it can impose on everyone else.
const DEFAULT_ASK_COOLDOWN_MS = 5_000;

function buildData() {
  return new SlashCommandBuilder()
    .setName('agent')
    .setDescription('Приватный локальный агент FemBot')
    .addSubcommand((sub) => sub.setName('ask').setDescription('Задать приватный вопрос локальному агенту')
      .addStringOption((option) => option.setName('query').setDescription('Вопрос; приватный поиск доступен только тебе').setRequired(true).setMaxLength(1800)))
    .addSubcommand((sub) => sub.setName('cancel').setDescription('Остановить свой активный запрос агенту'));
}

const data = buildData();

function privateChannelKey(interaction, userId) {
  return `private-agent:${interaction.guildId ?? 'dm'}:${interaction.channelId ?? 'dm'}:${userId}`;
}

function createAgentCommand({ replyEngine, logger = null, settings = {}, now = Date.now, cooldowns = null } = {}) {
  if (!replyEngine || typeof replyEngine.generate !== 'function') throw new TypeError('/agent requires the existing ReplyEngine.');
  const askCooldowns = cooldowns ?? new CooldownStore({ now });
  const askCooldownMs = resolveCooldownMs(settings.agentCooldownMs, { defaultMs: DEFAULT_ASK_COOLDOWN_MS });
  return {
    data,
    async execute(interaction) {
      const userId = String(interaction.user?.id ?? '');
      if (!userId) {
        await interaction.reply({ content: 'Не получилось определить автора запроса.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      const channelId = privateChannelKey(interaction, userId);
      if (interaction.options.getSubcommand() === 'cancel') {
        const cancelled = replyEngine.cancelRequest({ authorId: userId, channelId });
        await interaction.reply({
          content: cancelled ? 'Останавливаю твой запрос; новые инструменты запускаться не будут.' : 'Активного запроса для остановки нет.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }

      const query = String(interaction.options.getString('query', true)).trim();
      if (askCooldownMs > 0 && !askCooldowns.tryConsume(`agent:ask:${userId}`, askCooldownMs)) {
        await interaction.reply({
          content: 'Слишком часто: агент ещё не остыл после прошлого запроса. Подожди несколько секунд.',
          flags: MessageFlags.Ephemeral,
          allowedMentions: { parse: [] },
        });
        return;
      }
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const answer = await replyEngine.generate({
          text: query,
          authorId: userId,
          authorName: interaction.member?.displayName || interaction.user?.username || 'friend',
          channelId,
          contextChannelId: String(interaction.channelId ?? channelId),
          privateAgent: true,
        });
        if (answer.length > PRIVATE_REPLY_LIMIT) {
          const attachment = new AttachmentBuilder(Buffer.from(answer, 'utf8'), { name: 'fembot-private-answer.md' });
          await interaction.editReply({ content: 'Ответ длинный — прикрепляю его только в этом приватном ответе.', files: [attachment], allowedMentions: { parse: [] } });
        } else {
          await interaction.editReply({ content: answer, allowedMentions: { parse: [] } });
        }
      } catch (error) {
        logger?.warn?.(`Private agent request failed (${error?.code ?? 'generation-error'}).`);
        await interaction.editReply({ content: 'Не удалось завершить приватный запрос. Попробуй переформулировать или отмени его командой `/agent cancel`.', allowedMentions: { parse: [] } });
      }
    },
  };
}

module.exports = { PRIVATE_REPLY_LIMIT, buildData, createAgentCommand, privateChannelKey };
