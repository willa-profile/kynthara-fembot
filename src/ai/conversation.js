'use strict';

const { detectLanguage } = require('../generator/classifier');
const { fitCodingText, codeBlocks, codingRequest } = require('./coding');
const { memoryTerms } = require('../core/engines');
const { sanitizeInline } = require('../personality/systemPrompt');
const { identityLabel, speakerTag } = require('../personality/identity');

const DEFAULT_MAX_MESSAGES = 4;
const DEFAULT_TTL_MS = 30 * 60 * 1000;

function normalizeAuthorId(value) {
  return String(value ?? '').replace(/\D/g, '').slice(0, 20);
}

/**
 * Labels for one channel. Two participants who share a display name still
 * need to be told apart; a short suffix derived from the author ID does that
 * without printing the ID itself.
 */
function channelLabels(entries) {
  const byId = new Map();
  const nameOwners = new Map();
  for (const entry of entries) {
    const id = String(entry.authorId ?? '');
    if (!id || byId.has(id)) continue;
    const name = sanitizeInline(entry.authorName, 24);
    byId.set(id, name);
    if (name) {
      const key = name.toLowerCase();
      if (!nameOwners.has(key)) nameOwners.set(key, new Set());
      nameOwners.get(key).add(id);
    }
  }
  const labels = new Map();
  for (const [id, name] of byId) {
    const shared = name && nameOwners.get(name.toLowerCase())?.size > 1;
    labels.set(id, shared ? `${name}~${speakerTag(id)}` : (name || `guest-${speakerTag(id)}`));
  }
  return labels;
}

function formatUserMessage({ authorId, authorName, text, label = '' }) {
  return `${sanitizeInline(label, 28) || identityLabel({ authorId, authorName })}: ${String(text ?? '')}`;
}

function formatAssistantMessage({ authorId, authorName, text }) {
  return `FemBot → ${speakerLabel({ authorId, authorName })}: ${String(text ?? '')}`;
}

/**
 * Channel-indexed conversation memory. Production can filter by Discord author.
 *
 * Entries always carry the Discord author ID and display name. They are
 * formatted into the model transcript with speaker labels, so two people with
 * the same display name are still distinguishable by their internal IDs.
 */
class ConversationMemory {
  constructor({ maxMessages = DEFAULT_MAX_MESSAGES, ttlMs = DEFAULT_TTL_MS, now = Date.now } = {}) {
    this.maxMessages = Math.max(0, Math.floor(Number(maxMessages) || 0));
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
    this.now = typeof now === 'function' ? now : Date.now;
    this.channels = new Map();
  }

  getEntries(channelId, at = this.now()) {
    const key = String(channelId || 'default');
    const state = this.channels.get(key);
    if (!state) return [];

    if (this.ttlMs > 0 && at - state.at > this.ttlMs) {
      this.channels.delete(key);
      return [];
    }

    return state.messages;
  }

  getMessages(channelId, at = this.now()) {
    return this.getEntries(channelId, at).map((entry) => ({ ...entry }));
  }

  remember(channelId, { authorId, authorName, userText, replyText, privateMemory = false, at = this.now() } = {}) {
    if (this.maxMessages <= 0) return [];
    if (!userText || !replyText) return this.getEntries(channelId, at);

    const key = String(channelId || 'default');
    const timestamp = at instanceof Date ? at.getTime() : Number(at) || this.now();
    const messages = [
      ...this.getEntries(key, timestamp),
      {
        role: 'user',
        content: userText,
        authorId: String(authorId ?? ''),
        authorName: String(authorName ?? ''),
        at: timestamp,
        privateMemory,
      },
      {
        role: 'assistant',
        content: replyText,
        authorId: String(authorId ?? ''),
        authorName: String(authorName ?? ''),
        at: timestamp,
        privateMemory,
      },
    ];

    while (messages.length > this.maxMessages) messages.shift();
    while (messages.length > 0 && messages[0].role !== 'user') messages.shift();

    this.channels.set(key, { at: timestamp, messages });
    return messages;
  }

/**
 * Formats stored history for Ollama. It never contains the system prompt.
 * User turns are labelled with the Discord author's display name so a shared
 * channel cannot silently mix two participants. ReplyEngine scopes generated
 * prompts to the current author. Assistant turns stay natural text.
 */
  buildMessages(channelId, at = this.now(), { authorId = null, query = '', limit = this.maxMessages, charBudget = 6500, onlyAuthorId = null } = {}) {
    const visible = this.getEntries(channelId, at)
      .filter((entry) => !entry.privateMemory || entry.authorId === String(authorId))
      // A single-speaker scope. The local model sees the channel transcript with
      // every participant labelled; a cloud provider is given only the turns of
      // the person it is answering, because other people's messages are not that
      // person's to export.
      .filter((entry) => !onlyAuthorId || entry.authorId === String(onlyAuthorId));
    const labels = channelLabels(visible);
    const pairs = [];
    for (let i = 0; i < visible.length - 1; i += 2) {
      if (visible[i].role === 'user' && visible[i + 1].role === 'assistant') pairs.push(visible.slice(i, i + 2));
    }
    const terms = memoryTerms(query);
    const count = Math.max(0, Math.floor(limit / 2));
    const selected = new Set();
    const excerpts = new Map();
    let remaining = charBudget;
    const add = (index) => {
      const size = pairs[index].reduce((sum, entry) => sum + entry.content.length + 80, 0);
      if (selected.size >= count) return;
      if (size > remaining) {
        if (!pairs[index].some((entry) => codeBlocks(entry.content).length) || remaining < 900) return;
        const available = remaining - 160;
        const fitted = pairs[index].map((entry) => ({ ...entry, content: fitCodingText(entry.content, Math.floor(available / 2), query) }));
        if (fitted.some((entry) => !entry.content)) return;
        excerpts.set(index, fitted);
        remaining -= fitted.reduce((sum, entry) => sum + entry.content.length + 80, 0);
      } else remaining -= size;
      selected.add(index);
    };
    // Keep the immediate exchange intact, then recover relevant older topics.
    for (let i = pairs.length - 1; i >= Math.max(0, pairs.length - 2); i--) add(i);
    const codeQuery = codingRequest(query, visible).active;
    const older = pairs.map((pair, index) => ({ index, score: terms.filter((term) => pair.some((entry) => entry.content.toLowerCase().includes(term))).length + (codeQuery && pair.some((entry) => codeBlocks(entry.content).length) ? 2 : 0) }))
      .filter((item) => !selected.has(item.index)).sort((a, b) => b.score - a.score || b.index - a.index);
    for (const item of older) add(item.index);
    return [...selected].sort((a, b) => a - b).flatMap((index) => excerpts.get(index) ?? pairs[index])
      .map((entry) => {
        if (entry.role === 'assistant') {
          return { role: 'assistant', content: entry.content };
        }

        return {
          role: 'user',
          content: formatUserMessage({
            authorId: entry.authorId,
            authorName: entry.authorName,
            label: labels.get(String(entry.authorId)),
            text: entry.content,
          }),
        };
      });
  }

  /** The label the current speaker gets in this channel's transcript. */
  labelFor(channelId, authorId, authorName, at = this.now()) {
    const labels = channelLabels(this.getEntries(channelId, at));
    return labels.get(String(authorId ?? '')) || identityLabel({ authorId, authorName });
  }

  languageFor(channelId, text, authorId, at = this.now()) {
    const prose = String(text).replace(/^(?:фем|fem)[,\s]+/iu, '').replace(/```[\s\S]*?```|`[^`]*`|https?:\/\/\S+/g, '');
    if (/[а-яё]/iu.test(prose)) return detectLanguage(prose);
    if ((prose.match(/[a-zа-яё]/giu) ?? []).length > 3) return detectLanguage(prose);
    const previous = this.getEntries(channelId, at).slice().reverse().find((entry) => entry.role === 'user' && entry.authorId === String(authorId) && /[a-zа-яё]/iu.test(entry.content.replace(/^(?:фем|fem)[,\s]+/iu, '')));
    return previous ? detectLanguage(previous.content) : detectLanguage(prose);
  }

  forgetAuthor(authorId) {
    for (const [channelId, state] of this.channels) {
      state.messages = state.messages.filter((entry) => entry.authorId !== String(authorId));
      if (!state.messages.length) this.channels.delete(channelId);
    }
  }

  reset(channelId) {
    if (channelId === undefined) {
      this.channels.clear();
      return;
    }
    this.channels.delete(String(channelId || 'default'));
  }
}

module.exports = {
  ConversationMemory,
  channelLabels,
  DEFAULT_MAX_MESSAGES,
  DEFAULT_TTL_MS,
  formatAssistantMessage,
  formatUserMessage,
  normalizeAuthorId,
  speakerLabel: identityLabel,
};
