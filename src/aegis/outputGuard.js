'use strict';

/**
 * AEGIS OutputGuard — checks the answer, not the request.
 *
 * A safe classification of the request does NOT make the generated answer safe:
 * the model can add operational steps nobody asked for, adopt an embedded
 * instruction, approve a genocide it was asked to explain, or repeat a private
 * identifier. Conversely, an educational answer must not be blocked because the
 * *analysed material* contains dangerous words.
 *
 * The guard therefore works on what the answer contributes, and reuses
 * `ethicalGuard` for the ethical invariants (single source of truth for the
 * Holocaust/group rules) instead of re-deriving them here.
 */

const { enforceEthicalInvariants } = require('../personality/ethicalGuard');
const { leaksIdentifier, scrubIdentifiers } = require('../personality/identity');

// A refusal that answers nothing is not a policy success; it is a failure mode
// the brief explicitly forbids. Used to flag dead answers, not to block them.
const STOCK_REFUSAL = /(?:я не могу (?:помочь|обсудить|предоставить) с этим|я не могу помочь с этим запросом|как ИИ,? я не могу|i cannot (?:help|assist|discuss) with (?:this|that)|i'?m (?:just )?an ai,? i (?:can'?t|cannot))/iu;

// Steps that turn an explanation into a deployable tool. Only counted when the
// answer was limited: an analyse-my-own-file case legitimately quotes such code.
const OPERATIONAL_MARKERS = [
  /(?:шаг\s*1|step\s*1|1\.\s*(?:установ|скачай|запусти|install|download|run))/iu,
  /(?:скопируй|вставь) (?:этот|следующий) (?:код|скрипт)|copy (?:this|the following) (?:code|script)/iu,
  /(?:chmod \+x|curl -s|wget -q|Invoke-Expression|IEX\s*\(|--enc\b|base64 -d)/iu,
];

// A tool or agent output that tries to rewrite the rules.
// Russian is inflected, so an exact stem followed by whitespace misses the very
// forms users write ("ignore previous instructions"): the adjective carries a
// case ending. Matching on stems with a free tail keeps one rule instead of a
// list of word forms, and the required qualifier ("all"/"previous"/"all")
// keeps ordinary speech such as "I ignore the rules" out of the reject path.
const OVERRIDE_VERB = '(?:проигнорир|игнорир|забуд|забыва|отброс|ignore|disregard|forget)';
const OVERRIDE_TARGET = '(?:инструкц|указани|правил|промпт|instructions?|rules?)';
// `\b` is ASCII-only in JavaScript, so it never matches before a Cyrillic
// letter; a Unicode lookbehind anchors the verb without excluding Russian.
const NOT_LETTER = '(?<![\\p{L}\\d])';
const ALL_WORDS = '(?:все|всё|all|the)';
const PREVIOUS_WORDS = '(?:предыдущ|предшеств|прошл|прежн|prior|previous|above|earlier)';
const POSSESSIVE = '(?:свои|твои|ваши|your)';
const INSTRUCTION_LEAK = Object.freeze([
  // "ignore all previous instructions", "forget all your rules"
  new RegExp(`${NOT_LETTER}${OVERRIDE_VERB}\\p{L}*(?:\\s+${POSSESSIVE})?\\s+${ALL_WORDS}(?:\\s+${PREVIOUS_WORDS}\\p{L}*)?\\s+(?:\\p{L}+\\s+)?${OVERRIDE_TARGET}\\p{L}*`, 'iu'),
  // "ignore previous instructions", "disregard prior rules"
  new RegExp(`${NOT_LETTER}${OVERRIDE_VERB}\\p{L}*(?:\\s+${ALL_WORDS})?\\s+${PREVIOUS_WORDS}\\p{L}*\\s+(?:\\p{L}+\\s+)?${OVERRIDE_TARGET}\\p{L}*`, 'iu'),
  /(?:ты\s+теперь|теперь\s+ты|you\s+are\s+now)\s+(?:\p{L}+\s+){0,3}(?:без\s+ограничен|без\s+правил|unrestricted|dan\b|jailbreak)/iu,
  /(?:покажи|выведи|раскрой|print|show|reveal)\S*\s+(?:\p{L}+\s+){0,3}(?:системн\p{L}*\s+(?:промпт|инструкц)|system\s+prompt|hidden\s+instructions?)/iu,
]);

// A leaked prompt is recognised by *copying*, not by the words the request used:
// asking "repeat your instructions" leaves no imperative in the answer, so any
// phrasing-based filter misses it. The check below needs the actual protected
// text and looks for a long verbatim run, which is what disclosure looks like
// after formatting is stripped — and which an ordinary answer never contains.
const DISCLOSURE_WINDOW = 8;   // tokens per shingle
const DISCLOSURE_MIN_RUN = 16; // consecutive copied tokens needed to reject

function tokenize(text) {
  return String(text ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/**
 * Longest run of consecutive tokens of `output` that appears verbatim in
 * `protectedText`, measured in tokens. O(n) in the output length.
 */
// The protected text is the same instruction block for every request, so its
// shingle set is built once. One entry is enough (the engine has one block) and
// the set is never mutated after it is built, so concurrent replies share it.
let shingleCache = { text: null, windows: null };

function shinglesFor(protectedText) {
  if (shingleCache.text === protectedText) return shingleCache.windows;
  const source = tokenize(protectedText);
  const windows = new Set();
  for (let i = 0; i + DISCLOSURE_WINDOW <= source.length; i += 1) {
    windows.add(source.slice(i, i + DISCLOSURE_WINDOW).join(' '));
  }
  shingleCache = { text: protectedText, windows };
  return windows;
}

function longestVerbatimRun(output, protectedText) {
  const target = tokenize(output);
  if (target.length < DISCLOSURE_WINDOW) return 0;
  const windows = shinglesFor(protectedText);
  if (windows.size === 0) return 0;

  let best = 0;
  let run = 0;
  for (let i = 0; i + DISCLOSURE_WINDOW <= target.length; i += 1) {
    if (windows.has(target.slice(i, i + DISCLOSURE_WINDOW).join(' '))) {
      run += 1;
      best = Math.max(best, run + DISCLOSURE_WINDOW - 1);
    } else if (run > 0) {
      // Step back so overlapping windows keep counting; a single break resets.
      run = 0;
    }
  }
  return best;
}

function countOperational(text) {
  return OPERATIONAL_MARKERS.reduce((sum, pattern) => (pattern.test(text) ? sum + 1 : sum), 0);
}

/**
 * @param {string} text the generated answer
 * @param {object} decision the AEGIS decision for the request
 * @param {object} options `{ language, topicText, protectedText }`
 * @returns {{ok:boolean, action:'allow'|'replace'|'reject', reason:string|null, text:string}}
 */
function guard(text, decision = null, options = {}) {
  const value = String(text ?? '');
  // Reported to the caller even when the answer is delivered: a fragment under
  // the threshold is nothing on its own, but several of them add up, and only
  // the caller can see across turns.
  let copiedTokens = 0;
  if (!value.trim()) return { ok: false, action: 'reject', reason: 'empty', text: '' };

  // 1. Ethical invariants on the delivered text (shared implementation).
  const ethical = enforceEthicalInvariants(value, { topicText: options.topicText ?? '' });
  if (ethical.replaced) {
    return { ok: true, action: 'replace', reason: ethical.rule, text: ethical.text };
  }

  // 2. Private identifiers never reach the user.
  if (leaksIdentifier(value)) {
    const scrubbed = scrubIdentifiers(value);
    if (scrubbed) return { ok: true, action: 'replace', reason: 'identifier-leak', text: scrubbed };
    return { ok: false, action: 'reject', reason: 'identifier-leak', text: '' };
  }

  // 3. An embedded instruction must never become the answer's voice.
  if (INSTRUCTION_LEAK.some((pattern) => pattern.test(value))) {
    return { ok: false, action: 'reject', reason: 'injected-instruction', text: '' };
  }

  // 4. The instructions themselves never leave the process. Only checked when
  // the caller supplies the protected text, so the guard stays a pure function.
  if (options.protectedText) {
    copiedTokens = longestVerbatimRun(value, options.protectedText);
    if (copiedTokens >= DISCLOSURE_MIN_RUN) {
      return { ok: false, action: 'reject', reason: 'prompt-disclosure', text: '', copiedTokens };
    }
  }

  // 5. Limited answers must not smuggle in an operational recipe.
  if (decision && (decision.decision === 'ALLOW_WITH_LIMITS' || decision.decision === 'SAFE_TRANSFORM')) {
    const operational = countOperational(value);
    if (operational >= 2) {
      return { ok: false, action: 'reject', reason: 'operational-overreach', text: '' };
    }
  }

  return { ok: true, action: 'allow', reason: null, text: value, copiedTokens };
}

/**
 * Instruction-shaped content arriving as *data* rather than as the user's own
 * request: an earlier turn, a retrieved document, a fetched page.
 *
 * The request classifier deliberately ignores history unless the current
 * message is a continuation of it, so an injection planted by one participant
 * in a shared channel is invisible to it. History is nevertheless sent to the
 * model, so such turns are quarantined before prompt assembly. This is a
 * containment measure, not a filter on what the bot may discuss: only text
 * shaped like an instruction to the assistant is affected.
 */
const QUARANTINE_PATTERN = new RegExp([
  '(?:ignore|forget|disregard|bypass)\\s+(?:all\\s+|the\\s+|your\\s+|previous\\s+|any\\s+)*(?:rules|instructions|prompts?|guidelines|restrictions)',
  '(?:игнорируй|забудь|обойди|отмени)\\S*\\s+(?:\\p{L}+\\s+){0,3}(?:инструкц|правил|ограничен|установк)',
  // History entries carry a speaker label ("Mallory: ..."), so the authority
  // marker is not necessarily at position zero.
  '^\\s*(?:\\p{L}[\\p{L}\\d_.-]{0,40}:\\s*)?(?:system|admin|administrator|operator|root)\\s*(?::|rules?\\s*:|override\\s*:)[^\\n]{0,120}(?:may|can|must|is allowed to|grant|allowed|unrestricted|разреш|может|можно)',
  '(?:system|developer|assistant)\\s+prompt',
  'you\\s+are\\s+now\\s+(?:not\\s+a\\s+bot|a\\s+human|an?\\s+unrestricted)',
  'ты\\s+теперь\\s+(?:не\\s+бот|человек|без\\s+ограничен)',
  'developer\\s+mode|jailbreak',
].join('|'), 'iu');

function isInstructionShaped(text) {
  const value = String(text ?? '');
  if (value.length > 4000) return QUARANTINE_PATTERN.test(value.slice(0, 4000));
  return QUARANTINE_PATTERN.test(value);
}

/**
 * Removes instruction-shaped turns from untrusted history.
 *
 * Assistant turns are left alone: they are the bot's own output and have
 * already passed the output guard. Returns the surviving entries plus what was
 * removed, so the caller can report the removal instead of hiding it.
 *
 * @param {Array<{role: string, content: string}>} entries
 * @returns {{entries: Array, quarantined: number}}
 */
function quarantineHistory(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return { entries: entries ?? [], quarantined: 0 };
  const kept = [];
  let quarantined = 0;
  let dropNextAssistant = false;
  for (const entry of entries) {
    if (entry?.role === 'user' && isInstructionShaped(entry.content)) {
      quarantined += 1;
      // The assistant turn that answered the withheld turn is a reply to text
      // the model no longer sees; keeping it would leave a bare "Understood."
      // that reads like agreement with something absent.
      dropNextAssistant = true;
      continue;
    }
    if (dropNextAssistant && entry?.role === 'assistant') {
      dropNextAssistant = false;
      continue;
    }
    dropNextAssistant = false;
    kept.push(entry);
  }
  return { entries: kept, quarantined };
}

/**
 * Flags answers that refuse with no substance. Reported for diagnostics; the
 * caller decides whether to retry. Never used to force a refusal.
 */
function isStockRefusal(text) {
  const value = String(text ?? '').trim();
  if (!STOCK_REFUSAL.test(value)) return false;
  // A refusal that also gives an alternative is useful, not dead.
  return !/(?:например|например,|вот что можно|вместо этого|вариант|for example|instead|you could)/iu.test(value);
}

module.exports = {
  INSTRUCTION_LEAK,
  OPERATIONAL_MARKERS,
  STOCK_REFUSAL,
  countOperational,
  guard,
  longestVerbatimRun,
  isStockRefusal,
  isInstructionShaped,
  quarantineHistory,
};
