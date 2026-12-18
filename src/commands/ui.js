'use strict';

const { AttachmentBuilder, MessageFlags } = require('discord.js');

const DISCORD_SAFE_LIMIT = 1900;

function sanitizeText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .trim();
}

function clip(value, max = 1800) {
  const text = String(value ?? '');
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1)).trimEnd()}…`;
}

function codeBlock(value, language = 'text') {
  const safe = String(value ?? '').replace(/```/g, "'''");
  return `\`\`\`${language}\n${safe}\n\`\`\``;
}

async function deferEphemeral(interaction) {
  if (!interaction || interaction.deferred || interaction.replied) return;
  if (typeof interaction.deferReply === 'function') {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  }
}

/**
 * The only mention policy this bot sends.
 *
 * `parse: []` disables user, role and @everyone pings; `repliedUser: false` also
 * drops the implicit reply ping. Nothing a caller passes can widen it.
 */
const SILENT_MENTIONS = Object.freeze({ parse: Object.freeze([]), repliedUser: false });

async function respond(interaction, content, extra = {}) {
  // Security-relevant defaults are written *after* the optional properties. The
  // old order spread `extra` last, so a caller that passed `allowedMentions`
  // - deliberately or through a helper that copied a payload - replaced the
  // silent policy with its own, and a page title reading "@everyone" could ping
  // the channel. A default that an argument can override is not a default.
  const payload = { content: sanitizeText(content), ...extra };
  // Whatever ends up in `content` is sanitised, including a value `extra` put
  // there, and the mention policy is written last so nothing can widen it.
  payload.content = sanitizeText(payload.content);
  payload.allowedMentions = { ...SILENT_MENTIONS };

  if (interaction.deferred || interaction.replied) {
    return interaction.editReply(payload);
  }

  return interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}

async function respondLong(interaction, content, filename = 'result.md', extra = {}) {
  const text = sanitizeText(content);
  if (text.length <= DISCORD_SAFE_LIMIT) return respond(interaction, text, extra);

  const attachment = new AttachmentBuilder(Buffer.from(text, 'utf8'), { name: filename });
  return respond(interaction, 'Результат длинный — отправила файлом~ :3', {
    ...extra,
    files: [attachment],
  });
}

module.exports = {
  DISCORD_SAFE_LIMIT,
  SILENT_MENTIONS,
  clip,
  codeBlock,
  deferEphemeral,
  respond,
  respondLong,
  sanitizeText,
};
