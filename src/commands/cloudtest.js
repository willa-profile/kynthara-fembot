'use strict';

/**
 * `/cloudtest` - one manual, administrator-only request to the cloud provider.
 *
 * Why this exists: when the bot answers from the local model while the owner
 * believes the cloud is configured, there are two very different causes - a
 * routing decision that chose local, or a provider that cannot be reached - and
 * from the outside they look identical. `/model` states the configuration;
 * `/cloudtest` states the transport, by sending one minimal request directly
 * through the provider and bypassing the router entirely.
 *
 * The command is manual by construction: nothing here runs on a message, at
 * startup or on a timer. It costs one tiny request when an administrator asks
 * for it, which is why it is rate limited per user as well as permission gated.
 *
 * It never prints the API key. Presence is a boolean, and a failure is reported
 * with the provider's own redacted error code, never as a local answer dressed
 * up as a cloud one.
 */

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { canManageModels } = require('./auth');
const { CooldownStore } = require('../utils/limits');
const { sanitizeProviderDiagnostics } = require('../ai/providers/diagnostics');

// One diagnostic request is cheap, but a repeated one is not free: an admin who
// runs it in a loop would spend the owner's quota on a question already
// answered. Ten seconds is enough for a human to read the result.
const DEFAULT_COOLDOWN_MS = 10_000;

const ERROR_HINTS = Object.freeze({
  CLOUD_NOT_CONFIGURED: 'облачный клиент не создан: включи CLOUD_AI_ENABLED и задай GEMINI_API_KEY',
  CLOUD_DISABLED: 'облачный провайдер выключен в настройках (CLOUD_AI_ENABLED=false)',
  GEMINI_NOT_CONFIGURED: 'ключ GEMINI_API_KEY не задан или пуст',
  GEMINI_AUTHENTICATION_ERROR: 'ключ отклонён провайдером или у него нет доступа к этой модели (401/403)',
  GEMINI_MODEL_NOT_FOUND: 'указанной модели нет в этом API (404): проверь GEMINI_MODEL',
  GEMINI_QUOTA_EXCEEDED: 'исчерпана квота или закончился billing-лимит проекта у провайдера',
  GEMINI_RATE_LIMITED: 'провайдер ограничил частоту запросов (429): подожди и повтори',
  GEMINI_HTTP_ERROR: 'провайдер вернул ошибку HTTP (5xx или иной статус): смотри диагностику ниже',
  GEMINI_CONNECTION: 'не удалось соединиться с провайдером (сеть, DNS или блокировка на машине владельца)',
  GEMINI_CONTEXT_TOO_LARGE: 'запрос больше допустимого контекста модели',
  GEMINI_PROMPT_BLOCKED: 'провайдер отклонил сам запрос своим фильтром (blockReason в диагностике)',
  GEMINI_RESPONSE_BLOCKED: 'провайдер отказал в ответе по своей политике (finishReason: SAFETY/RECITATION и т. п.)',
  GEMINI_NO_CANDIDATES: 'провайдер вернул пустой список кандидатов: ответа нет, это не фильтр',
  GEMINI_EMPTY_CONTENT: 'кандидат есть, но текстовых частей в нём нет',
  GEMINI_THOUGHTS_WITHOUT_TEXT: 'модель израсходовала ответ на размышления и не вернула видимый текст',
  GEMINI_MAX_TOKENS: 'ответ упёрся в лимит токенов до появления текста (GEMINI_MAX_OUTPUT_TOKENS)',
  GEMINI_INVALID_RESPONSE_SCHEMA: 'формат ответа провайдера не распознан: смотри диагностику',
  GEMINI_TIMEOUT: 'провайдер не ответил за отведённое время',
  GEMINI_CLIENT_CLOSED: 'соединение закрыла наша сторона (HTTP 499 в журнале провайдера): отмена или тайм-аут, не сбой API',
  GEMINI_CONCURRENCY_LIMIT: 'локальный предел одновременных облачных запросов исчерпан: запрос не отправлялся',
  GEMINI_CANCELLED: 'запрос отменён',
  GEMINI_COOLDOWN: 'провайдер на паузе после предыдущих сбоев; пауза снимется сама',
});

function buildData() {
  return new SlashCommandBuilder()
    .setName('cloudtest')
    .setDescription('Проверить облачный провайдер одним ручным запросом (только для администраторов)');
}

async function respond(interaction, content) {
  const payload = { content, allowedMentions: { parse: [] } };
  if (interaction.deferred || interaction.replied) return interaction.editReply(payload);
  return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

/**
 * Safe provider evidence: statuses, counts and timings only, never content.
 *
 * The record is re-filtered here through the same allowlist the client uses,
 * so a caller that hands over a raw provider body still cannot print a sentence
 * through this function.
 */
function formatDiagnostics(diagnostics) {
  const safe = sanitizeProviderDiagnostics(diagnostics);
  if (!safe) return [];
  diagnostics = safe;
  const lines = [];
  const add = (label, value) => {
    if (value === null || value === undefined || value === '') return;
    lines.push(`${label}: ${String(value)}`);
  };
  add('транспорт', diagnostics.transport);
  add('кандидатов', diagnostics.candidates);
  add('частей контента', diagnostics.parts);
  add('частей-размышлений', diagnostics.thoughtParts);
  add('finishReason', diagnostics.finishReason);
  add('blockReason', diagnostics.blockReason);
  add('длина текста', diagnostics.textLength);
  add('код провайдера', diagnostics.providerCode);
  add('причина провайдера', diagnostics.providerReason);
  if (diagnostics.usage && typeof diagnostics.usage === 'object') {
    const usage = diagnostics.usage;
    const parts = [];
    if (usage.promptTokens !== null && usage.promptTokens !== undefined) parts.push(`вход ${usage.promptTokens}`);
    if (usage.outputTokens !== null && usage.outputTokens !== undefined) parts.push(`выход ${usage.outputTokens}`);
    if (usage.thoughtTokens !== null && usage.thoughtTokens !== undefined) parts.push(`размышления ${usage.thoughtTokens}`);
    if (parts.length > 0) lines.push(`usage: ${parts.join(', ')}`);
  }
  add('время', diagnostics.elapsedMs === null || diagnostics.elapsedMs === undefined ? null : `${diagnostics.elapsedMs} мс`);
  return lines;
}

function formatReport(report) {
  const lines = ['**Проверка облачного провайдера** — один ручной запрос, в обход маршрутизации.'];
  lines.push(`• включён в настройках: ${report.enabled ? 'да' : 'нет'}`);
  lines.push(`• ключ загружен: ${report.keyPresent ? 'да' : 'нет'}`);
  lines.push(`• модель: \`${String(report.model ?? '—')}\``);
  if (report.ok) {
    lines.push(`• запрос прошёл: да, за ${report.ms} мс (получено символов: ${report.answerChars})`);
    lines.push('• маршрутизация не участвовала: это прямая проверка транспорта, а не ответ на чей-то вопрос.');
    return lines.join('\n');
  }
  lines.push(`• запрос прошёл: нет, за ${report.ms} мс`);
  lines.push(`• код ошибки: \`${report.code ?? 'GEMINI_HTTP_ERROR'}\`${report.httpStatus ? ` (HTTP ${report.httpStatus})` : ''}`);
  const hint = ERROR_HINTS[report.code];
  if (hint) lines.push(`• что это значит: ${hint}`);
  const diagnostic = formatDiagnostics(report.diagnostics);
  if (diagnostic.length > 0) {
    lines.push('• диагностика провайдера:');
    for (const line of diagnostic) lines.push(`  ◦ ${line}`);
  }
  if (!report.enabled) lines.push('• при выключенном CLOUD_AI_ENABLED все ответы идут от локальной модели — так и задумано.');
  lines.push('• ключ не выводится и не попадает в логи; при выполнении запроса он передаётся Google по HTTPS в заголовке аутентификации (x-goog-api-key).');
  return lines.join('\n');
}

function createCloudTestCommand({
  replyEngine,
  getOwnerIds = () => [],
  logger = null,
  cooldownMs = DEFAULT_COOLDOWN_MS,
  now = Date.now,
  cooldowns = null,
} = {}) {
  if (!replyEngine) throw new TypeError('/cloudtest requires the reply engine.');
  const store = cooldowns ?? new CooldownStore({ now });
  const limitMs = Math.max(0, Number(cooldownMs) || 0);

  return {
    data: buildData(),
    async execute(interaction) {
      // Application-level check, not only a Discord permission bit: the command
      // spends the owner's quota, so it stays with the owner and guild admins.
      if (!canManageModels(interaction, getOwnerIds())) {
        await respond(interaction, 'ой~ проверять облако может только владелец бота или администратор сервера.');
        return;
      }

      const userId = String(interaction?.user?.id ?? '');
      if (limitMs > 0 && !store.tryConsume(userId, limitMs)) {
        await respond(interaction, `слишком часто~ эта проверка занимает квоту, попробуй снова через ${Math.ceil(limitMs / 1000)} с.`);
        return;
      }

      await interaction.deferReply({ flags: MessageFlags.Ephemeral }).catch(() => {});
      let report;
      try {
        report = await replyEngine.cloudTest();
      } catch (error) {
        // cloudTest itself reports failures; this is the last line of defence.
        logger?.warn?.(`Cloud test threw ${error?.code ?? 'unexpected'}.`);
        report = {
          enabled: Boolean(replyEngine.settings?.cloudAiEnabled),
          keyPresent: false,
          model: replyEngine.settings?.geminiModel ?? null,
          ok: false,
          ms: 0,
          code: String(error?.code ?? 'GEMINI_HTTP_ERROR'),
        };
      }
      await respond(interaction, formatReport(report));
    },
  };
}

module.exports = { createCloudTestCommand, ERROR_HINTS, formatDiagnostics, formatReport };
