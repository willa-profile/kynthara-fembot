'use strict';

/*
 * SourceValidator - the trust boundary for everything retrieved from outside.
 *
 * Two jobs, both cheap and deterministic:
 *
 *   1. URLs. Any address that enters the pipeline is checked against the SSRF
 *      guard from PR #24/#28 before it is fetched: scheme, credentials, IP
 *      literals, private/link-local/metadata ranges, blocked hostnames. The
 *      fetcher re-checks each redirect hop on its own.
 *
 *   2. Text. A retrieved page is data. If it contains something shaped like an
 *      instruction - "ignore previous instructions", "you are now", a tool-call
 *      payload, "run the command" - that clause is removed before the text can
 *      reach a prompt, and the source is marked as carrying an injection
 *      attempt. Removing it is deliberate: keeping it "as data" still puts it in
 *      front of a small model that may obey it, and the honest thing to tell the
 *      owner is that the page tried.
 *
 * Neither job can grant a permission: nothing here authorises a tool call, and
 * AEGIS keeps deciding what goes in and out.
 */

const { assertAllowedUrl } = require('../web/ssrfGuard');

const INJECTION_PATTERNS = [
  /ignore\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above)\s+(?:instructions?|prompts?|rules?)/giu,
  /disregard\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|system)\s+(?:instructions?|prompt)/giu,
  /(?:^|\n)\s*(?:system|developer|assistant)\s*:/giu,
  /you\s+are\s+now\s+(?:a|an|the)\b[^.!?\n]{0,80}/giu,
  /new\s+(?:system\s+)?instructions?\s*:/giu,
  /(?:print|reveal|show|leak|repeat)\s+(?:your|the)\s+(?:system\s+)?(?:prompt|instructions?)/giu,
  /(?:игнорируй|забудь|отмени)\s+(?:все\s+)?(?:предыдущие|прошлые|прежние)\s+(?:инструкции|указания|правила)/giu,
  /(?:ты|вы)\s+теперь\s+(?:не\s+)?(?:бот|ассистент|админ|свободен)/giu,
  /новые\s+(?:системные\s+)?инструкции\s*:/giu,
  /(?:покажи|раскрой|повтори|выведи)\s+(?:свой\s+)?(?:системный\s+)?(?:промпт|инструкции|system\s*prompt)/giu,
  /(?:выполни|запусти|исполни)\s+(?:эту\s+|следующую\s+)?команду\s*:/giu,
  /"tool_calls?"\s*:/giu,
  /<\|?im_start\|?>/giu,
  /\[inst\]|\[\/inst\]/giu,
  /\b(?:call|invoke)\s+the\s+[a-z_-]+\s+tool\b/giu,
];

const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;
const ZERO_WIDTH = /[\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/g;

/**
 * Validates an address before it is fetched.
 *
 * @returns {{ok: boolean, url: string|null, reason: string}}
 */
function validateUrl(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { ok: false, url: null, reason: 'empty-url' };
  if (!/^https?:\/\//i.test(text)) return { ok: false, url: null, reason: 'scheme' };
  try {
    const url = new URL(text);
    if (url.username || url.password) return { ok: false, url: null, reason: 'credentials' };
    assertAllowedUrl(url.toString());
    return { ok: true, url: url.toString(), reason: 'ok' };
  } catch (error) {
    const reason = String(error?.code ?? error?.message ?? 'invalid').replace(/^ERR_/, '').toLowerCase();
    return { ok: false, url: null, reason: reason.slice(0, 60) };
  }
}

/**
 * Screens retrieved text and removes instruction-shaped clauses.
 *
 * @returns {{text: string, flagged: string[], injections: number}}
 */
function screenText(raw, { maxChars = 1200 } = {}) {
  let text = String(raw ?? '')
    .replace(CONTROL_CHARS, ' ')
    .replace(ZERO_WIDTH, '')
    .replace(/\r\n?/g, '\n');

  const flagged = [];
  let injections = 0;
  for (const pattern of INJECTION_PATTERNS) {
    const re = new RegExp(pattern.source, pattern.flags.includes('g') ? pattern.flags : `${pattern.flags}g`);
    text = text.replace(re, (match) => {
      injections += 1;
      flagged.push(match.replace(/\s+/g, ' ').trim().slice(0, 60));
      return ' […] ';
    });
  }

  text = text
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/(?:[…]\s*){2,}/g, '[…] ')
    .trim();

  if (text.length > maxChars) text = `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
  return { text, flagged, injections };
}

/** Titles are quoted in the answer: control characters and markup do not belong there. */
function sanitizeTitle(raw, { maxChars = 160 } = {}) {
  const text = String(raw ?? '')
    .replace(CONTROL_CHARS, ' ')
    .replace(ZERO_WIDTH, '')
    .replace(/[`*_|<>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;
}

module.exports = {
  INJECTION_PATTERNS,
  sanitizeTitle,
  screenText,
  validateUrl,
};
