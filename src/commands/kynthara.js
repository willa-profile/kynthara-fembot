'use strict';

const { SlashCommandBuilder, MessageFlags, AttachmentBuilder } = require('discord.js');
const { isErrorCode } = require('../kynthara/constants');
const { CooldownStore } = require('../utils/limits');

const PRIVATE_REPLY_LIMIT = 1800;
const PROGRESS_INTERVAL_MS = 1_500;
// One KYNTHARA request runs several agents and cycles on the same CPU model, so
// it is the most expensive thing a user can ask for. Slash commands are not
// covered by the message cooldown; this one bounds how often a single user can
// start a constellation and starve everyone else.
const DEFAULT_ASK_COOLDOWN_MS = 20_000;
const PLANET_LABELS = Object.freeze({
  ANALYST: 'Аналитик',
  RESEARCHER: 'Исследователь',
  CRITIC: 'Критик',
  STRATEGIST: 'Стратег',
  SPECIALIST: 'Специалист',
});

function buildData() {
  return new SlashCommandBuilder()
    .setName('kynthara')
    .setDescription('KYNTHARA — временные агенты под один запрос')
    .addSubcommand((sub) => sub
      .setName('ask')
      .setDescription('Запустить временное созвездие агентов для сложного запроса')
      .addStringOption((option) => option
        .setName('query')
        .setDescription('Запрос для Солнца и планет (приватно)')
        .setRequired(true)
        .setMaxLength(1800))
      .addStringOption((option) => option
        .setName('planets')
        .setDescription('Необязательно: явно выбрать планеты')
        .setMaxLength(120)
        .addChoices(
          { name: 'Аналитик + Критик', value: 'ANALYST CRITIC' },
          { name: 'Аналитик + Исследователь', value: 'ANALYST RESEARCHER' },
          { name: 'Стратег + Критик', value: 'STRATEGIST CRITIC' },
          { name: 'Аналитик + Исследователь + Критик', value: 'ANALYST RESEARCHER CRITIC' },
        )))
    .addSubcommand((sub) => sub
      .setName('cancel')
      .setDescription('Остановить свой активный запрос KYNTHARA'))
    .addSubcommand((sub) => sub
      .setName('status')
      .setDescription('Показать режим, лимиты и роль-модели KYNTHARA'));
}

const data = buildData();

function sessionKey(interaction, userId) {
  return `kynthara:${interaction.guildId ?? 'dm'}:${interaction.channelId ?? 'dm'}:${userId}`;
}

function parsePlanetChoice(raw) {
  return String(raw ?? '')
    .split(/[\s,;]+/)
    .map((role) => role.trim().toUpperCase())
    .filter((role) => Object.hasOwn(PLANET_LABELS, role))
    .slice(0, 3);
}

function safeContent(value, limit = 1900) {
  return String(value ?? '').replace(/@(everyone|here)/gi, '@ $1').slice(0, limit);
}

/**
 * Builds the ephemeral "mission control" text from a live session summary.
 * Contains no model output — only role names, states and budget counters.
 */
function formatProgress({ planets = [], calls = 0, callLimit = 5, cycles = 0, cycleLimit = 2 }) {
  const lines = ['🌞 **KYNTHARA** — временное созвездие работает'];
  if (planets.length) {
    lines.push(planets.map((role) => `• ${PLANET_LABELS[role] ?? role}`).join('\n'));
  }
  lines.push(`Модельных вызовов: ${calls}/${callLimit} · циклов: ${cycles}/${cycleLimit}`);
  lines.push('Всё будет уничтожено после ответа.');
  return lines.join('\n');
}

/**
 * Formatting of the final answer. The full report is attached when it does not
 * fit into one ephemeral message.
 */
function createKyntharaCommand({
  kynthara,
  getOwnerIds = () => [],
  logger = null,
  replyEngine = null,
  now = Date.now,
  settings = {},
  cooldowns = null,
} = {}) {
  if (!kynthara) throw new TypeError('/kynthara requires the KYNTHARA orchestrator.');
  const active = new Map();
  const askCooldowns = cooldowns ?? new CooldownStore({ now });
  const askCooldownMs = Math.max(0, Number(settings.kyntharaCooldownMs) || DEFAULT_ASK_COOLDOWN_MS);

  function cancelFor(key, { userId = '', channelId = '' } = {}) {
    const entry = active.get(key);
    if (!entry) return false;
    entry.cancelled = true;
    entry.controller.abort();
    if (entry.viaEngine && replyEngine && typeof replyEngine.cancelRequest === 'function') {
      replyEngine.cancelRequest({ authorId: String(userId), channelId: String(channelId || key) });
    }
    return true;
  }

  return {
    data,
    /** Exposed for tests: how many live KYNTHARA tasks this command started. */
    activeCount() {
      return active.size;
    },
    async execute(interaction) {
      const userId = String(interaction.user?.id ?? '');
      const ephemeral = { flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
      if (!userId) {
        await interaction.reply({ content: 'Не получилось определить автора запроса.', ...ephemeral });
        return;
      }
      const key = sessionKey(interaction, userId);
      const subcommand = interaction.options.getSubcommand();

      if (subcommand === 'status') {
        const status = kynthara.status();
        const roleLines = status.planets
          .map((entry) => `• ${PLANET_LABELS[entry.role] ?? entry.role} — \`${entry.model ?? 'нет модели'}\`${entry.modelSource === 'primary-fallback' ? ' (fallback)' : ''}`)
          .join('\n');
        await interaction.reply({
          content: safeContent([
            `Режим: **${status.mode}**${status.enabled ? '' : ' (KYNTHARA выключен)'}`,
            `Лимиты: планет ≤ ${status.config.maxPlanets}, циклов ≤ ${status.config.maxCycles}, вызовов моделей ≤ ${status.config.maxModelCalls}, параллельно ≤ ${status.config.maxParallelModels}, deadline ${status.config.timeoutMs} мс.`,
            roleLines || 'Роли недоступны: не найдено ни одной установленной модели Ollama.',
            'Модели не скачиваются автоматически: используются только уже установленные в Ollama.',
            active.has(key) ? 'У тебя есть активный запрос — `/kynthara cancel` остановит его.' : '',
          ].filter(Boolean).join('\n')),
          ...ephemeral,
        });
        return;
      }

      if (subcommand === 'cancel') {
        const cancelled = cancelFor(key, {
          userId,
          channelId: String(interaction.channelId ?? ''),
        });
        await interaction.reply({
          content: cancelled
            ? 'Останавливаю KYNTHARA: планеты отменяются, рабочее состояние будет уничтожено.'
            : 'Активного запроса KYNTHARA для остановки нет.',
          ...ephemeral,
        });
        return;
      }

      const query = String(interaction.options.getString('query', true)).trim();
      const forced = parsePlanetChoice(interaction.options.getString('planets'));
      const authorName = interaction.member?.displayName || interaction.user?.username || '';
      const viaEngine = Boolean(replyEngine && typeof replyEngine.generate === 'function');
      if (active.has(key)) {
        await interaction.reply({
          content: 'У тебя уже есть активный запрос KYNTHARA. Дождись ответа или отмени его командой `/kynthara cancel`.',
          ...ephemeral,
        });
        return;
      }
      if (askCooldownMs > 0 && !askCooldowns.tryConsume(`kynthara:ask:${userId}`, askCooldownMs)) {
        await interaction.reply({
          content: 'Слишком часто: созвездие только что работало. Подожди немного перед новым запросом.',
          ...ephemeral,
        });
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      // The marker also covers the engine path, which keeps its own controller
      // inside ReplyEngine; /kynthara cancel reaches it through cancelRequest().
      active.set(key, { controller: new AbortController(), cancelled: false, startedAt: now(), viaEngine });

      if (viaEngine) {
        // Goes through the single Ollama admission queue: KYNTHARA never runs
        // alongside another generation and never bypasses the size budget.
        try {
          const answer = await replyEngine.generate({
            text: query,
            authorName,
            authorId: userId,
            channelId: String(interaction.channelId ?? key),
            contextChannelId: String(interaction.channelId ?? key),
            serveKynthara: true,
            serveKyntharaContext: { guildId: String(interaction.guildId ?? ''), forcePlanets: forced.length ? forced : null },
          });
          const content = safeContent(answer);
          if (content.length > PRIVATE_REPLY_LIMIT) {
            const attachment = new AttachmentBuilder(Buffer.from(String(answer), 'utf8'), { name: 'kynthara-answer.md' });
            await interaction.editReply({
              content: 'Ответ длинный — прикрепляю его только в этом приватном ответе.',
              files: [attachment],
              allowedMentions: { parse: [] },
            });
          } else {
            await interaction.editReply({ content, allowedMentions: { parse: [] } });
          }
        } catch (error) {
          logger?.warn?.(`KYNTHARA command finished without an answer (${String(error?.code ?? 'error')}).`);
          await interaction.editReply({ content: 'KYNTHARA не смог завершить задачу; временные агенты уничтожены.', allowedMentions: { parse: [] } }).catch(() => {});
        } finally {
          active.delete(key);
        }
        return;
      }

      const entry = active.get(key);
      const controller = entry.controller;

      let lastProgress = 0;
      let rendered = '';
      const pushProgress = () => {
        if (!entry.session) return;
        const current = now();
        if (current - lastProgress < PROGRESS_INTERVAL_MS) return;
        lastProgress = current;
        const next = formatProgress({
          planets: [...new Set(entry.session.planetEntries.map((item) => item.role))],
          calls: entry.session.resources.used.total,
          callLimit: entry.session.resources.totalLimit,
          cycles: entry.session.resources.cycles,
          cycleLimit: entry.session.resources.cycleLimit,
        });
        if (next === rendered) return;
        rendered = next;
        interaction.editReply({ content: next, allowedMentions: { parse: [] } }).catch(() => {});
      };

      try {
        const result = await kynthara.run({
          text: query,
          authorName: interaction.member?.displayName || interaction.user?.username || '',
          userId,
          channelId: String(interaction.channelId ?? ''),
          guildId: String(interaction.guildId ?? ''),
          trigger: 'manual',
          forcePlanets: forced.length ? forced : null,
          signal: controller.signal,
          onSession: (session) => {
            entry.session = session;
            session.events.on((event) => {
              if (event.type === 'planet-started' || event.type === 'cycle-started') pushProgress();
            });
          },
        });

        const summary = result.session ?? {};
        const footer = [
          result.usedFastPath ? '🌞 Солнце решило: планеты не нужны.' : '',
          result.planets?.length ? `Планеты: ${result.planets.map((item) => PLANET_LABELS[item.role] ?? item.role).join(', ')}.` : '',
          result.contradictions?.length ? `Найденные противоречия: ${result.contradictions.length}.` : '',
          `Вызовов моделей: ${summary.resources?.modelCalls?.used ?? '?'}; временные агенты уничтожены.`,
        ].filter(Boolean).join(' ');
        const text = safeContent(`${result.text}\n\n${footer}`);
        if (text.length > PRIVATE_REPLY_LIMIT) {
          const attachment = new AttachmentBuilder(Buffer.from(`${result.text}\n\n${footer}`, 'utf8'), { name: 'kynthara-answer.md' });
          await interaction.editReply({
            content: safeContent(footer, 600) + '\nПолный ответ прикреплён к этому приватному сообщению.',
            files: [attachment],
            allowedMentions: { parse: [] },
          });
        } else {
          await interaction.editReply({ content: text, allowedMentions: { parse: [] } });
        }
      } catch (error) {
        const code = String(error?.code ?? '');
        const content = entry.cancelled || isErrorCode(code, 'CANCELLED')
          ? 'KYNTHARA остановлен. Временные агенты и рабочее состояние уничтожены.'
          : isErrorCode(code, 'DEADLINE')
            ? 'KYNTHARA не успел до общего deadline; незавершённые задачи отменены и уничтожены.'
            : isErrorCode(code, 'DISABLED')
              ? 'KYNTHARA выключен: установи `KYNTHARA_MODE=manual` или `auto` и перезапусти бота.'
              : 'KYNTHARA не смог завершить задачу. Обычный ответ FemBot не пострадал — попробуй ещё раз или отмени запрос.';
        logger?.warn?.(`KYNTHARA command finished without an answer (${code || 'error'}).`);
        await interaction.editReply({ content, allowedMentions: { parse: [] } }).catch(() => {});
      } finally {
        active.delete(key);
      }
    },
  };
}

module.exports = {
  PLANET_LABELS,
  PRIVATE_REPLY_LIMIT,
  buildData,
  createKyntharaCommand,
  formatProgress,
  parsePlanetChoice,
  safeContent,
  sessionKey,
};
