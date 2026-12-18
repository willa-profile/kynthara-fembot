'use strict';

/**
 * Neutralises Discord Markdown in text the bot did not author.
 *
 * Three places in this repository paste a person's own string into a message the
 * bot sends: `cleanName` and `sanitizeName` (display names) and `buildEcho` (the
 * user's own words quoted back). Each had its own hand-written blacklist and each
 * one missed a character, which is all it takes: `[click](https://evil.test)`
 * passed through all three and Discord renders it as a link whose visible text
 * says "click".
 *
 * One implementation, one rule: no character that can open or close Markdown
 * structure survives, and a well-formed masked link keeps its label so the text
 * stays readable.
 *
 * Order matters. Masked links are unwrapped first (while the brackets are still
 * there to find), then what is left of the syntax is removed.
 */

// Characters that can start or end a Markdown construct in Discord:
// `* _ ~ | ` for emphasis, strike, spoiler and code; `< >` for mentions, channel
// links and <angle-bracket> links; `@ #` for mentions and headings; `[ ]` for
// links and footnotes; `{}` because the rule engine has always stripped
// template braces and a display name must not close one; `\` because escaping is
// how the above are re-enabled.
const MARKUP_CHARACTERS = /[`*_~|<>@#[\]{}\\]/g;

// `[label](target)` with a label that may itself contain one level of brackets.
// Applied repeatedly so `[[a]](x)` collapses to `a` instead of leaving a bracket.
const MASKED_LINK = /\[([^[\]]*)\]\([^()]*\)/g;

/**
 * Turns untrusted text into plain text that Discord will render exactly as-is.
 *
 * @param {unknown} value the untrusted text
 * @param {{maxLength?: number}} [options] `maxLength` truncates the result
 * @returns {string} the neutralised text, never longer than `maxLength`
 */
function neutralizeDiscordMarkdown(value, { maxLength = 0 } = {}) {
  let text = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ');

  // Whole constructs that only exist to be interpreted go first, brackets and
  // all: a mention is `<@...>`, not the digits inside it, and removing the
  // punctuation character-by-character would leave the id behind as text.
  text = text
    .replace(/<@[!&]?\d{1,25}>/g, ' ')
    .replace(/<#\d{1,25}>/g, ' ')
    .replace(/<a?:[A-Za-z0-9_~]{1,64}:\d{1,25}>/g, ' ')
    .replace(/<https?:\/\/[^>\s]{1,2000}>/gi, ' ');

  // Unwrap masked links until nothing changes: keep the label, drop the target.
  // A label is the part a person recognises; the target is the part that makes
  // the message lie about where it goes.
  let previous;
  do {
    previous = text;
    text = text.replace(MASKED_LINK, '$1');
  } while (text !== previous);

  // Undo encoded brackets before the blacklist, so `&#91;` cannot survive as a
  // character Discord later renders.
  text = text
    .replace(/&#(?:91|93|40|41|96|42|95|126|92);/gi, ' ')
    // A target left without its label - the inner half of a nested link - is
    // still a URL in the middle of the sentence; drop the parenthesised part.
    .replace(/\((?:[^()\s]*:\/\/|\(\/\/)[^()]*\)/g, ' ')
    .replace(MARKUP_CHARACTERS, '');

  text = text.replace(/\s+/g, ' ').trim();

  const limit = Math.floor(Number(maxLength));
  if (Number.isFinite(limit) && limit > 0 && text.length > limit) text = text.slice(0, limit).trimEnd();
  return text;
}

/**
 * True when the text can no longer form a masked link or a mention.
 * Used by the security tests as the invariant, in one place.
 */
function isInertMarkdown(value) {
  const text = String(value ?? '');
  if (/\[[^[\]]*\]\(/.test(text)) return false;
  if (/[`*_~|<>[\]\\]/.test(text)) return false;
  if (/@everyone|@here/i.test(text)) return false;
  return true;
}

module.exports = {
  MARKUP_CHARACTERS,
  MASKED_LINK,
  isInertMarkdown,
  neutralizeDiscordMarkdown,
};
