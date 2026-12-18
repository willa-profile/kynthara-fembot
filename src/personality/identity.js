'use strict';

/**
 * Identity boundaries for user-facing generation.
 *
 * The Discord author ID stays in memory for ACL, privacy scoping and
 * per-user recall. It must never reach the model transcript, the system
 * prompt or a user-visible answer: a small local model reproduces such
 * tokens verbatim and a "user id 1234…" line reads as leaked internals.
 * Stable per-channel speaker labels are enough to keep two participants
 * apart inside one transcript.
 */

const crypto = require('node:crypto');

// Discord snowflakes are 17–20 digits. Matching exactly that length range
// avoids eating ordinary numbers, ports or timestamps from a technical log.
const DISCORD_ID_SOURCE = '(?<!\\d)\\d{17,20}(?!\\d)';
const DISCORD_ID = new RegExp(DISCORD_ID_SOURCE, 'gu');
const DISCORD_ID_TEST = new RegExp(DISCORD_ID_SOURCE, 'u');
const MENTION_ID = /<@[!&]?\d{17,20}>|<#\d{17,20}>/gu;

function speakerTag(authorId) {
  const id = String(authorId ?? '');
  if (!id) return '';
  // Deterministic and non-reversible: the same person keeps one label inside
  // a channel without the numeric ID becoming visible.
  return crypto.createHash('sha256').update(id).digest('hex').slice(0, 4);
}

/**
 * Speaker labels identify a participant inside one transcript and nothing
 * else. The numeric Discord ID stays on the stored entry for ACL, privacy
 * scoping and per-user recall, but it never becomes text the model reads:
 * small local models copy such tokens into answers.
 */
function identityLabel({ authorId, authorName } = {}) {
  const name = String(authorName ?? '').trim();
  if (name) return name;
  const tag = speakerTag(authorId);
  return tag ? `guest-${tag}` : 'пользователь';
}

/** Removes Discord snowflakes and mentions from text sent to a user. */
function scrubIdentifiers(text) {
  return String(text ?? '')
    .replace(MENTION_ID, ' ')
    .replace(DISCORD_ID, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .trim();
}

/** True when the answer repeats an identifier the user must not see. */
function leaksIdentifier(text) {
  return DISCORD_ID_TEST.test(String(text ?? ''));
}

module.exports = { DISCORD_ID, DISCORD_ID_SOURCE, MENTION_ID, identityLabel, leaksIdentifier, scrubIdentifiers, speakerTag };
