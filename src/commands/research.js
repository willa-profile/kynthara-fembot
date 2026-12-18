'use strict';

const { SlashCommandBuilder, AttachmentBuilder, MessageFlags } = require('discord.js');

const { CooldownStore, resolveCooldownMs } = require('../utils/limits');
const { SlidingWindowLimiter } = require('../utils/limits');
const { isAdministrator, isOwner } = require('./auth');
const { friendlyErrorMessage } = require('../research/errors');
const { sanitizeReport, splitMessage } = require('../research/researchService');
const { sessionKey } = require('../research/researchSessions');

const ATTACHMENT_THRESHOLD = 5500;
// Matches RESEARCH_USER_COOLDOWN_MS in settings.js.
const DEFAULT_RESEARCH_COOLDOWN_MS = 30_000;
const PROGRESS_INTERVAL_MS = 20_000;

function buildData() {
  return new SlashCommandBuilder()
    .setName('research')
    .setDescription('Глубокое исследование через локальный OpenCode (бесплатная модель)')
    .addSubcommand((subcommand) => subcommand
      .setName('run')
      .setDescription('Запустить исследование по запросу')
      .addStringOption((option) => option
        .setName('query')
        .setDescription('Что исследовать (тема, вопрос или задача)')
        .setRequired(true)
        .setMaxLength(4000)))
    .addSubcommand((subcommand) => subcommand
      .setName('status')
      .setDescription('Показать состояние OpenCode, модели и сессии'))
    .addSubcommand((subcommand) => subcommand
      .setName('new')
      .setDescription('Начать новую исследовательскую сессию'))
    .addSubcommand((subcommand) => subcommand
      .setName('cancel')
      .setDescription('Отменить текущее исследование'));
}

const data = buildData();

function isAllowed(interaction, settings = {}, ownerIds = []) {
  const userId = String(interaction?.user?.id ?? '');
  if (!userId) return false;

  const allowlist = Array.isArray(settings.opencodeResearchAllowedUserIds)
    ? settings.opencodeResearchAllowedUserIds
    : [];

  if (allowlist.length > 0) {
    return allowlist.includes(userId) || isOwner(interaction, ownerIds);
  }

  return isOwner(interaction, ownerIds) || isAdministrator(interaction);
}

async function respond(interaction, content, { ephemeral = true } = {}) {
  const payload = { content, allowedMentions: { parse: [] } };
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply({ ...payload, flags: ephemeral ? MessageFlags.Ephemeral : undefined });
}

function formatStatus(status, session = null) {
  const lines = ['🔎 **OpenCode Research**'];

  if (!status.binary.ok) {
    lines.push('• OpenCode CLI: не найден. Установи OpenCode или задай `OPENCODE_BIN`.');
  } else {
    lines.push('• OpenCode CLI: найден.');
  }

  if (!status.model.available) {
    lines.push(`• Модель: \`${status.modelId}\` — недоступна. Проверь каталог \`opencode models\`.`);
  } else if (!status.model.free) {
    lines.push(`• Модель: \`${status.modelId}\` — доступна, но НЕ бесплатная. Исследование остановится.`);
  } else {
    lines.push(`• Модель: \`${status.modelId}\` — доступна и бесплатная.`);
  }

  let providerState = 'доступен';
  if (!status.searchSupported) {
    providerState = 'не поддерживается установленной версией OpenCode';
  } else if (status.searchAvailable === false) {
    providerState = 'недоступен';
  }
  lines.push(`• Поиск: \`${status.searchProvider}\` — ${providerState}.`);

  if (status.searchProvider === 'tinyfish') {
    lines.push(
      `• TINYFISH_API_KEY: ${status.tinyfishConfigured
        ? 'задан (лимиты выше).'
        : 'не задан — используется анонимный бесплатный лимит.'}`,
    );
    if (status.searchAvailable === false) {
      lines.push('• TinyFish сейчас недоступен; исследование не запустится. Платный fallback отключён.');
    }
  }

  if (session && session.sessionId) {
    lines.push(`• Текущая сессия: \`${session.sessionId}\`${session.title ? ` — ${session.title}` : ''}.`);
  } else {
    lines.push('• Текущая сессия: нет — следующий запрос создаст новую.');
  }

  lines.push(`• Активных задач: ${status.activeJobs}/${status.maxConcurrent}.`);
  lines.push(`• Сохранённых сессий: ${status.sessionCount}.`);
  lines.push(`• Таймаут: ${Math.round(status.timeoutMs / 1000)} с.`);

  return lines.join('\n');
}

/**
 * Delivers a finished report and reports how much of it landed.
 *
 * Research is private: the initial deferral is ephemeral, and every part of the
 * report - the first chunk, the extra chunks and the file - is sent with the same
 * private visibility. A follow-up without flags would have been a *public*
 * message in the channel, which is how a private research answer ended up
 * visible to everyone in it.
 *
 * The return value exists for the failure path: once a chunk is delivered, a
 * later error must not overwrite it with an apology.
 *
 * @returns {Promise<{ delivered: number, mode: 'empty'|'attachment'|'chunks'|'none' }>}
 */
async function deliverReport(interaction, report, maxChars = 60_000) {
  const clean = sanitizeReport(report).slice(0, Math.max(2000, Number(maxChars) || 60_000));
  const ephemeral = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };

  if (!clean) {
    await interaction.editReply({ content: 'ня... отчёт пустой. попробуй переформулировать запрос :3', allowedMentions: { parse: [] } });
    return { delivered: 0, mode: 'empty', error: null };
  }

  if (clean.length > ATTACHMENT_THRESHOLD) {
    const attachment = new AttachmentBuilder(Buffer.from(clean, 'utf8'), {
      name: 'research-report.md',
      description: 'FemBot research report',
    });
    await interaction.editReply({
      content: 'ня! отчёт готов, он длинный — прикрепляю файлом :3',
      files: [attachment],
      allowedMentions: { parse: [] },
    });
    return { delivered: 1, mode: 'attachment', error: null };
  }

  const chunks = splitMessage(clean);
  await interaction.editReply({ content: chunks[0], allowedMentions: { parse: [] } });
  let delivered = 1;
  for (let index = 1; index < chunks.length; index += 1) {
    try {
      await interaction.followUp({ content: chunks[index], ...ephemeral });
      delivered += 1;
    } catch (error) {
      // Reported, not thrown: the caller needs to know that *some* of the report
      // is already in the chat, and a thrown error here would lose that count.
      return { delivered, mode: 'chunks', error };
    }
  }
  return { delivered, mode: 'chunks', error: null };
}

function createResearchCommand({
  service,
  settings = {},
  getOwnerIds = () => [],
  logger = null,
  userCooldowns = new CooldownStore(),
  globalLimiter = null,
  now = Date.now,
} = {}) {
  if (!service) throw new TypeError('The /research command requires a research service.');

  // Unset or unusable falls back to the documented default; only an explicit 0
  // switches it off.
  const userCooldownMs = resolveCooldownMs(settings.researchUserCooldownMs, { defaultMs: DEFAULT_RESEARCH_COOLDOWN_MS });
  const globalLimit = Math.max(1, Number(settings.researchGlobalLimit) || 5);
  const globalWindowMs = Math.max(1000, Number(settings.researchGlobalWindowMs) || 3_600_000);
  const maxChars = Math.max(2000, Number(settings.researchMaxReportChars) || 60_000);
  const limiter = globalLimiter
    ?? new SlidingWindowLimiter({ limit: globalLimit, windowMs: globalWindowMs, now });

  return {
    data,
    async execute(interaction) {
      if (typeof interaction.inGuild === 'function' && !interaction.inGuild()) {
        await respond(interaction, 'исследования живут только на сервере~ :3');
        return;
      }

      const ownerIds = getOwnerIds();
      if (!isAllowed(interaction, settings, ownerIds)) {
        await respond(interaction, 'ой~ эта команда доступна только авторизованным пользователям. :3');
        return;
      }

      const subcommand = typeof interaction.options?.getSubcommand === 'function'
        ? (interaction.options.getSubcommand(false) ?? 'status')
        : 'status';
      const userId = String(interaction.user?.id ?? 'unknown');
      const key = sessionKey({
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        userId,
      });

      if (subcommand === 'status') {
        // `status()` runs the OpenCode binary and reads its model catalogue; on a
        // cold machine that is slower than the three-second acknowledgement
        // window. Acknowledge first, then edit - the answer is private either way.
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        const status = await service.status();
        const current = typeof service.getSession === 'function' ? service.getSession(key) : null;
        await respond(interaction, formatStatus(status, current));
        return;
      }

      if (subcommand === 'new') {
        const removed = service.resetSession(key);
        await respond(
          interaction,
          removed
            ? 'ня! старая исследовательская сессия закрыта — следующий запрос начнёт новую. :3'
            : 'у тебя ещё нет активной исследовательской сессии — следующий запрос создаст новую. :3',
        );
        return;
      }

      if (subcommand === 'cancel') {
        const cancelled = service.cancel(key);
        await respond(
          interaction,
          cancelled
            ? 'окей, останавливаю текущее исследование. :3'
            : 'сейчас у тебя нет активного исследования. :3',
        );
        return;
      }

      const query = interaction.options?.getString?.('query') ?? null;
      if (!query || !String(query).trim()) {
        await respond(interaction, 'напиши, что исследовать: `/research run query:<запрос>`.');
        return;
      }

      if (!userCooldowns.tryConsume(`research:user:${userId}`, userCooldownMs)) {
        await respond(interaction, 'ой, не так быстро~ подожди немного перед следующим исследованием. :3');
        return;
      }

      if (!limiter.tryConsume('research:global')) {
        await respond(interaction, 'ня... слишком много исследований подряд. попробуй позже~');
        return;
      }

      // Ephemeral from the first acknowledgement: research answers quote the
      // material the caller asked about, and a public deferral made every later
      // edit public too.
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });

      let elapsed = 0;
      // How many report parts reached the channel; the failure path reads it.
      let delivered = 0;
      const timer = setInterval(() => {
        elapsed += Math.round(PROGRESS_INTERVAL_MS / 1000);
        interaction.editReply({
          content: `🔎 исследую... уже ${elapsed} с. Обычно это занимает до нескольких минут.`,
          allowedMentions: { parse: [] },
        }).catch(() => {});
      }, PROGRESS_INTERVAL_MS);
      if (typeof timer.unref === 'function') timer.unref();

      try {
        await interaction.editReply({
          content: '🔎 запускаю исследование в OpenCode (Plan, бесплатная модель)...',
          allowedMentions: { parse: [] },
        });

        const result = await service.runResearch({
          key,
          query: String(query).trim(),
          title: `FemBot research: ${String(query).trim().slice(0, 80)}`,
        });

        // The run is over: stop rewriting the progress line before the report
        // starts replacing it, or a tick could land on top of the first chunk.
        clearInterval(timer);

        const outcome = await deliverReport(interaction, result.report, maxChars);
        delivered = outcome.delivered;
        if (outcome.error) throw outcome.error;
      } catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`/research failed (${error?.code || 'unknown'}): ${error?.message || error}`);
        }
        const notice = { content: friendlyErrorMessage(error), allowedMentions: { parse: [] } };
        if (delivered > 0) {
          // Part of the report is already in the chat. Editing the interaction
          // would overwrite the first chunk with an apology for a later failure,
          // so the failure is reported as a separate, still private message.
          await interaction.followUp({ ...notice, flags: MessageFlags.Ephemeral }).catch(() => {});
        } else {
          await interaction.editReply(notice).catch(() => {});
        }
      } finally {
        clearInterval(timer);
      }
    },
  };
}

module.exports = {
  ATTACHMENT_THRESHOLD,
  buildData,
  createResearchCommand,
  deliverReport,
  formatStatus,
  isAllowed,
};
