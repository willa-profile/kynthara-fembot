'use strict';

const { SlashCommandBuilder, MessageFlags } = require('discord.js');
const { isAdministrator, isOwner } = require('./auth');
const { downloadDiscordTextAttachment, MAX_ATTACHMENT_BYTES } = require('../knowledge/discordAttachments');
const { CooldownStore, resolveCooldownMs } = require('../utils/limits');

// Indexing costs a synchronous SQLite write per chunk (plus one embedding per
// chunk when embeddings are on), and every document is stored twice — once in
// the chunk table, once in the FTS index. Measured on this codebase: a 128 KB
// upload is 125 chunks, 14 ms of writes and ~480 KB of database growth, with a
// quarter-second of Ollama time on top when embeddings are enabled. Nothing
// bounded that, so one member could grow the database without limit.
const DEFAULT_INGEST_COOLDOWN_MS = 10_000;
const DEFAULT_MAX_DOCUMENTS_PER_USER = 200;
const DEFAULT_MAX_CONCURRENT_INDEXING = 2;

const MAX_SEARCH_RESULTS = 3;

function buildData() {
  return new SlashCommandBuilder()
    .setName('knowledge')
    .setDescription('Локальная база документов FemBot')
    .addSubcommand((sub) => sub.setName('add').setDescription('Добавить приватный текстовый документ')
      .addAttachmentOption((option) => option.setName('file').setDescription('TXT, Markdown, JSON или исходный код (до 128 KiB)').setRequired(true)))
    .addSubcommand((sub) => sub.setName('list').setDescription('Показать доступные документы'))
    .addSubcommand((sub) => sub.setName('search').setDescription('Приватно искать по доступным документам')
      .addStringOption((option) => option.setName('query').setDescription('Поисковый запрос').setRequired(true).setMaxLength(300)))
    .addSubcommand((sub) => sub.setName('delete').setDescription('Удалить свой документ и его индексы')
      .addStringOption((option) => option.setName('id').setDescription('ID документа').setRequired(true).setMaxLength(100)))
    .addSubcommand((sub) => sub.setName('publish').setDescription('Опубликовать свой документ для общего поиска (требуются права администратора)')
      .addStringOption((option) => option.setName('id').setDescription('ID приватного документа').setRequired(true).setMaxLength(100)));
}

const data = buildData();

function safeText(value, limit = 300) {
  return String(value ?? '').replace(/<@/g, '< @').replace(/@(everyone|here)/gi, '@ $1')
    .replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit);
}

function formatDocument(doc) {
  const size = Number(doc.sizeBytes) || 0;
  return `• ${safeText(doc.title, 100)} — ID \`${safeText(doc.id, 100)}\`; ${safeText(doc.fileType, 16)}, ${size} bytes, ${safeText(doc.status, 20)}, ${safeText(doc.visibility, 20)}, ${doc.chunks} chunks`;
}

function safeExcerpt(value, limit = 650) {
  return safeText(value, limit).replace(/```/g, "'''").replace(/`/g, "'");
}

function createKnowledgeCommand({ knowledgeBase, settings = {}, getOwnerIds = () => [], fetchImpl = globalThis.fetch, now = Date.now, cooldowns = null, logger = null } = {}) {
  if (!knowledgeBase) throw new TypeError('/knowledge requires the local SQLite knowledge base.');
  const ingestCooldowns = cooldowns ?? new CooldownStore({ now });
  const ingestCooldownMs = resolveCooldownMs(settings.knowledgeIngestCooldownMs, { defaultMs: DEFAULT_INGEST_COOLDOWN_MS });
  const maxDocumentsPerUser = Math.max(0, Number(settings.knowledgeMaxDocumentsPerUser ?? DEFAULT_MAX_DOCUMENTS_PER_USER));
  const maxConcurrentIndexing = Math.max(1, Math.floor(Number(settings.knowledgeMaxConcurrentIndexing) || DEFAULT_MAX_CONCURRENT_INDEXING));
  // In-flight indexings, not queued ones: a burst must be refused rather than
  // remembered, otherwise the queue itself becomes the unbounded resource.
  //
  // The counter is a *reservation*: it is taken before the first await and given
  // back exactly once. It used to be incremented after `deferReply()`, so two
  // interactions that both passed the check while the counter was still zero
  // could start together and exceed the configured maximum - the check was the
  // race. `release` is idempotent so no path can decrement twice, and the counter
  // can never go below zero.
  let indexing = 0;
  return {
    data,
    /** Test/diagnostic hook: how many indexings hold a reservation right now. */
    pendingIndexings: () => indexing,
    async execute(interaction) {
      const userId = String(interaction.user?.id ?? '');
      if (!userId) {
        await interaction.reply({ content: 'Не получилось определить автора запроса.', flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
        return;
      }
      const subcommand = interaction.options.getSubcommand();
      const owner = isOwner(interaction, getOwnerIds());
      const admin = isAdministrator(interaction);
      const isPrivileged = owner || admin;
      const send = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      // After a deferral the reply is the edit; both stay ephemeral.
      const editSend = (content) => interaction.editReply({ content, allowedMentions: { parse: [] } });

      if (subcommand === 'add') {
        const attachment = interaction.options.getAttachment('file', true);
        const maxBytes = Math.max(1024, Math.min(MAX_ATTACHMENT_BYTES, Number(settings.knowledgeMaxAttachmentBytes) || MAX_ATTACHMENT_BYTES));

        // Layered bounds, cheapest test first: frequency, then quota, then
        // concurrency. None of them looks at the document itself, so a legitimate
        // upload never pays for the checks.
        if (ingestCooldownMs > 0 && !ingestCooldowns.tryConsume(`knowledge:add:${userId}`, ingestCooldownMs)) {
          await interaction.reply({
            content: 'Слишком часто: предыдущая загрузка ещё индексируется или только что завершилась. Подожди несколько секунд.',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return;
        }
        if (maxDocumentsPerUser > 0) {
          const held = typeof knowledgeBase.countDocuments === 'function' ? knowledgeBase.countDocuments({ ownerId: userId }) : 0;
          if (held >= maxDocumentsPerUser) {
            await interaction.reply({
              content: `У тебя уже ${held} документов — это предел (${maxDocumentsPerUser}). Удали ненужные через \`/knowledge delete\`, тогда загрузка снова откроется.`,
              flags: MessageFlags.Ephemeral,
              allowedMentions: { parse: [] },
            });
            return;
          }
        }
        if (indexing >= maxConcurrentIndexing) {
          await interaction.reply({
            content: 'Индексация сейчас занята другими загрузками. Повтори через несколько секунд — документ не потерян, его ещё не начинали индексировать.',
            flags: MessageFlags.Ephemeral,
            allowedMentions: { parse: [] },
          });
          return;
        }

        // Reserved before the defer, which is itself an await: two uploads that
        // both pass the check above must not both continue.
        indexing += 1;
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          indexing = Math.max(0, indexing - 1);
        };
        try {
          try {
            await interaction.deferReply({ flags: MessageFlags.Ephemeral });
          } catch (error) {
            // The interaction expired before we could acknowledge it: nothing was
            // downloaded and nothing was indexed, so the reservation goes back.
            logger?.warn?.(`/knowledge add could not acknowledge the interaction (${error?.code ?? 'defer-failed'}).`);
            return;
          }
          // Indexing and reporting are separate stages. When only the reply fails
          // the document is already indexed, and saying "could not download or
          // index" would be a false failure — the same defect users saw as
          // "upload error, then the document is in the list".
          let result = null;
          let file = null;
          try {
            file = await downloadDiscordTextAttachment(attachment, { maxBytes, fetchImpl });
            result = await knowledgeBase.addDocument({
              title: file.filename,
              text: file.text,
              source: 'Discord attachment',
              ownerId: userId,
              visibility: 'private',
              fileType: file.fileType,
              mediaType: file.mediaType,
              signal: null,
            });
          } catch (error) {
            const known = ['Unsupported document type. Use TXT, Markdown, JSON, or a supported source-code extension.',
              `Attachment exceeds ${maxBytes} bytes`, 'Attachment URL is not an approved Discord CDN attachment URL',
              'Attachment content type is not textual', 'Attachment is not valid UTF-8 text',
              'Attachment contains binary or unsupported control data', 'Attachment is empty',
              'File has a .json extension but its contents are not valid JSON'];
            const userMessage = known.includes(error?.message) || error instanceof RangeError
              ? safeText(error.message, 180)
              : 'Не удалось безопасно скачать или проиндексировать вложение. Проверь формат и попробуй ещё раз.';
            try {
              await interaction.editReply({ content: userMessage, allowedMentions: { parse: [] } });
            } catch {
              // Nothing was written to the index in this branch, so a failed reply
              // leaves no misleading state behind.
            }
            return;
          }

          // Only report stages that actually ran. `indexed` covers the lexical
          // index; embeddings are a separate stage and are named only when present.
          const stages = result.semantic
            ? 'лексический и семантический поиск готовы'
            : 'лексический поиск готов; семантический недоступен (эмбеддинги не настроены)';
          const content = result.duplicate
            ? `Этот документ уже проиндексирован как **${safeText(result.title, 100)}** (ID \`${safeText(result.id)}\`).\nПриватная область доступа сохранена.`
            : `Документ **${safeText(result.title, 100)}** проиндексирован: ${result.chunks} фрагм., ${file.sizeBytes} байт, область **private**. ${stages}. ID: \`${safeText(result.id)}\`.`;
          try {
            await interaction.editReply({ content, allowedMentions: { parse: [] } });
          } catch (error) {
            // The document IS indexed. Do not pretend the operation failed; keep the
            // reason out of the user's way but make it visible in the logs. The
            // reason stays on this call - it used to be written to a field on the
            // knowledge base, where the next user's command could read it.
            logger?.warn?.(`/knowledge add indexed the document but could not report it (${error?.code ?? 'edit-failed'}).`);
          }
          return;
        } finally {
          release();
        }
      }

      if (subcommand === 'list') {
        const documents = knowledgeBase.listDocuments({ userId, isOwner: isPrivileged });
        const lines = documents.slice(0, 15).map(formatDocument);
        await send(lines.length
          ? `Локальные документы, доступные тебе (до 15):\n${lines.join('\n')}`
          : 'Доступных документов пока нет. Добавь TXT, Markdown, JSON или исходный код командой `/knowledge add`.');
        return;
      }

      if (subcommand === 'search') {
        const query = String(interaction.options.getString('query', true)).trim();
        // Acknowledge before the work, not after. With embeddings configured this
        // call waits on Ollama, and a local model that needs seconds to load made
        // the first search fail with "interaction failed" while the search itself
        // was fine. The deferral is ephemeral, so the acknowledgement carries no
        // content into the channel either.
        try {
          await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        } catch (error) {
          logger?.warn?.(`/knowledge search could not acknowledge the interaction (${error?.code ?? 'defer-failed'}).`);
          return;
        }
        const detailed = await knowledgeBase.searchDetailed({ query, userId, isOwner: isPrivileged, publicOnly: false, limit: MAX_SEARCH_RESULTS });
        const results = detailed.results;
        if (detailed.error) {
          // The code is what the reply reasons about; the message is diagnostics
          // for the log and never reaches a chat.
          logger?.warn?.(`/knowledge search degraded (${detailed.error.code}): ${detailed.error.message}`);
        }
        if (!results.length) {
          // A broken index is not the same answer as "nothing matched".
          if (detailed.error) {
            await editSend('Поиск не выполнен: локальный индекс вернул ошибку. Это не значит, что совпадений нет — повтори запрос; если ошибка остаётся, индекс нужно пересобрать.');
            return;
          }
          await editSend('По доступным документам совпадений нет. Результаты поиска видны только тебе.');
          return;
        }
        const output = results.map((item, index) => `${index + 1}. **${safeText(item.title, 100)}** [${safeText(item.documentId, 100)}#${item.chunk}] — ${safeText(item.section, 120)}, строки ${item.startLine}-${item.endLine}\n${safeExcerpt(item.text)}`);
        const partial = detailed.error
          ? '\n\nЧасть индекса недоступна: результаты могут быть неполными. Повтори запрос позже.'
          : '';
        await editSend(`Приватные результаты локального поиска (не доказательство истинности):\n${output.join('\n\n')}${partial}`);
        return;
      }

      const id = String(interaction.options.getString('id', true)).trim();
      if (subcommand === 'delete') {
        let removed = false;
        try {
          removed = knowledgeBase.removeDocument(id, { userId, isOwner: owner });
        } catch (error) {
          // removeDocument verifies that chunks, FTS rows and the document row are
          // all gone before committing; if it could not, nothing was deleted.
          await send('Удаление не завершено: индекс не подтвердил удаление, изменений не внесено. Повтори попытку.');
          return;
        }
        await send(removed
          ? 'Документ удалён: запись документа, его FTS-чанки и embeddings удалены (проверено после удаления).'
          : 'Документ не найден или у тебя нет прав на его удаление.');
        return;
      }

      if (subcommand === 'publish') {
        if (!isPrivileged) {
          await send('Публикация доступна только владельцу бота или администратору сервера.');
          return;
        }
        // Defence in depth: the same decision the backend makes, made again here
        // before the write is requested. A guild administrator may publish their
        // own document; publishing somebody else's is reserved to the bot owner,
        // which is the only documented way to move another person's document.
        const record = typeof knowledgeBase.documentOwnership === 'function'
          ? knowledgeBase.documentOwnership(id)
          : null;
        const ownsDocument = Boolean(record?.ownerId) && String(record.ownerId) === userId;
        if (!record || (!ownsDocument && !owner)) {
          // The same answer for "missing" and "not yours": whether a document id
          // exists is itself information about another user's library.
          await send('Документ не найден или его нельзя опубликовать с твоими правами.');
          return;
        }
        const outcome = typeof knowledgeBase.setVisibilityResult === 'function'
          ? knowledgeBase.setVisibilityResult(id, 'public', { userId, isOwner: owner, canPublish: isPrivileged })
          : { ok: knowledgeBase.setVisibility(id, 'public', { userId, isOwner: owner, canPublish: isPrivileged }), code: 'LEGACY' };
        if (outcome.ok) {
          await send('Документ опубликован и теперь доступен в поиске общей базы знаний. Его содержимое может появляться в ответах в общих каналах.');
          return;
        }
        if (outcome.code === 'OWNERSHIP_UNKNOWN') {
          await send('У документа не записан владелец, поэтому публикация запрещена: подтвердить право на него невозможно.');
          return;
        }
        if (outcome.code === 'CONFLICT') {
          await send('Документ изменился во время публикации, поэтому ничего не изменено. Повтори попытку.');
          return;
        }
        await send('Документ не найден или его нельзя опубликовать с твоими правами.');
      }
    },
  };
}

module.exports = { MAX_SEARCH_RESULTS, buildData, createKnowledgeCommand, formatDocument, safeAttachmentName: require('../knowledge/discordAttachments').safeAttachmentName, safeText };
