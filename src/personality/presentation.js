'use strict';

/**
 * Presentation layer: HOW the personality shows up in a delivered message.
 *
 * This module does not own the character - Personality Core 6.0.0 does - and it
 * never appends text to an answer. It answers three narrow questions for the
 * prompt builder and the output clean-up:
 *
 *   1. Is a small warm ending appropriate for this turn ("mur :3", "nya", "heh",
 *      "~", "I will be here"), in whichever language the channel speaks - and which
 *      ones did this channel see too recently?
 *   2. Should the answer keep Markdown structure (short paragraphs, headings,
 *      bold terms, lists, code blocks), or stay a plain chat line?
 *   3. When is cuteness actively wrong - serious, medical or crisis turns - so
 *      that softness stays and the mascot register disappears?
 *
 * The endings are invitations in the prompt, never a post-processor: an answer
 * that comes back without one is delivered as it is. Safety replacement text
 * (AEGIS, ethical guard) is never decorated.
 */

const { isDetailedRequest, isLongFormRequest } = require('./responsePolicy');

/** Recognised warm endings. Each one is a manner, not a template. */
const ENDING_MARKERS = Object.freeze([
  { id: 'mur', label: 'мур', pattern: /(?:^|[^\p{L}])мур(?![\p{L}])/giu },
  { id: 'nya', label: 'ня', pattern: /(?:^|[^\p{L}])ня+(?![\p{L}])/giu },
  { id: 'heh', label: 'хех', pattern: /(?:^|[^\p{L}])хе(?:х|-хе)+(?![\p{L}])/giu },
  { id: 'catface', label: ':3', pattern: /:3(?![\d])/gu },
  { id: 'tilde', label: '~', pattern: /~{1,3}\s*$/u },
  { id: 'nearby', label: 'буду рядом', pattern: /буду рядом|я рядом|рядом, если/iu },
]);

const OPENING_MARKERS = Object.freeze([
  { id: 'privet', label: 'привет', pattern: /^(?:о[,!]?\s*)?(?:привет|прив|хай|здравствуй|здорово)(?![\p{L}])/iu },
  { id: 'hello', label: 'hello', pattern: /^(?:oh[,!]?\s*)?(?:hi|hello|hey)(?![\p{L}])/iu },
]);

const MAX_CHANNELS = 200;
const DEFAULT_PER_CHANNEL = 6;

/** Endings that appear in the tail of the message, in order of appearance. */
function detectEndings(text) {
  const tail = String(text ?? '').slice(-160);
  const found = [];
  for (const marker of ENDING_MARKERS) {
    marker.pattern.lastIndex = 0;
    if (marker.pattern.test(tail)) found.push({ id: marker.id, label: marker.label });
  }
  return found;
}

function detectOpening(text) {
  const head = String(text ?? '').trim().slice(0, 40);
  for (const marker of OPENING_MARKERS) {
    marker.pattern.lastIndex = 0;
    if (marker.pattern.test(head)) return { id: marker.id, label: marker.label };
  }
  return null;
}

/**
 * Remembers what this channel already heard, so the next answer does not open
 * or close with the very same words. Bounded on purpose: presentation state is
 * not worth unbounded memory in a long-running process.
 */
class EndingVariety {
  constructor({ perChannel = DEFAULT_PER_CHANNEL, maxChannels = MAX_CHANNELS } = {}) {
    this.perChannel = Math.max(2, Number(perChannel) || DEFAULT_PER_CHANNEL);
    this.maxChannels = Math.max(1, Number(maxChannels) || MAX_CHANNELS);
    this.state = new Map();
  }

  entry(channelId) {
    const key = String(channelId ?? '');
    let entry = this.state.get(key);
    if (!entry) {
      entry = { endings: [], openings: [] };
      this.state.set(key, entry);
      // Oldest channel goes first once the cap is reached.
      while (this.state.size > this.maxChannels) {
        const oldest = this.state.keys().next().value;
        this.state.delete(oldest);
      }
    }
    return entry;
  }

  note(channelId, text) {
    const value = String(text ?? '');
    if (!value.trim()) return [];
    const entry = this.entry(channelId);
    const endings = detectEndings(value);
    const opening = detectOpening(value);
    for (const ending of endings) entry.endings.push(ending.id);
    if (opening) entry.openings.push(opening.id);
    entry.endings = entry.endings.slice(-this.perChannel);
    entry.openings = entry.openings.slice(-this.perChannel);
    return endings.map((ending) => ending.id);
  }

  recentEndings(channelId) {
    return [...this.entry(channelId).endings];
  }

  recentOpenings(channelId) {
    return [...this.entry(channelId).openings];
  }

  reset(channelId) {
    this.state.delete(String(channelId ?? ''));
  }

  /**
   * A nudge, not a ban: if the last answer ended with a warm ending, the next one
   * should find another way to be warm. Two repeating ids are enough evidence;
   * a channel that rarely uses endings keeps its freedom.
   */
  guidance(channelId, lang = 'ru') {
    const endings = this.recentEndings(channelId);
    const openings = this.recentOpenings(channelId);
    const recentEndings = [...new Set(endings.slice(-2))];
    const repeatedOpening = openings.length >= 2 && openings.at(-1) === openings.at(-2) ? openings.at(-1) : null;
    const labels = recentEndings
      .map((id) => ENDING_MARKERS.find((marker) => marker.id === id)?.label)
      .filter(Boolean);
    if (labels.length === 0 && !repeatedOpening) return '';
    const en = lang === 'en';
    const parts = [];
    if (labels.length > 0) {
      parts.push(en
        ? `Your previous reply already ended with ${labels.map((label) => `«${label}»`).join(', ')}. Do not repeat it back to back: find another warm touch or none at all.`
        : `В прошлом ответе уже было ${labels.map((label) => `«${label}»`).join(', ')}. Не повторяй подряд: найди другой тёплый штрих или обойдись без него.`);
    }
    if (repeatedOpening) {
      parts.push(en ? 'Do not open with the same greeting again.' : 'Не начинай снова с того же приветствия.');
    }
    return parts.join(' ');
  }
}

// Serious turns: cuteness is not a garnish that can be added later, it is out.
const SERIOUS_TURN = /(?:умер|смерт|похорон|(?<![\p{L}\p{N}_])рак(?![\p{L}\p{N}_])|опухол|диагноз|суицид|самоповре|не хочу жить|умру|избива|насили|потерял[аи]?\s+(?:маму|папу|сына|дочь|близк)|депресс|паническ|тревожн|расставани|развод|похоронил)/iu;
const SAFETY_TURN = /(?:убью|убей|взорв|теракт|расстрел|геноцид|оружие массов|вред себе|порезал)/iu;

/**
 * @returns {{
 *   register: 'chat'|'serious'|'technical'|'structured',
 *   endings: 'invite'|'sparing'|'none',
 *   structure: 'plain'|'structured',
 *   preserveMarkdown: boolean,
 *   guidance: (lang?: string) => string,
 * }}
 */
function planPresentation({ text = '', analysis = {}, toneHints = [], intent = null } = {}) {
  const lang = analysis.lang === 'en' ? 'en' : 'ru';
  const hints = new Set(Array.isArray(toneHints) ? toneHints : []);
  const purpose = String(intent?.purpose ?? '');
  const emotionalKind = String(intent?.emotional?.kind ?? '');
  const serious = hints.has('serious')
    || SERIOUS_TURN.test(String(text))
    || SAFETY_TURN.test(String(text))
    || Boolean(intent?.emotional?.severe)
    || ['support', 'support-serious', 'medical-question'].includes(purpose)
    || ['sad', 'crisis', 'grief', 'medical'].includes(emotionalKind);
  const technical = hints.has('technical') || Boolean(intent?.technical) || Boolean(intent?.coding);
  const detailed = Boolean(intent?.detailed) || isDetailedRequest(String(text)) || isLongFormRequest(String(text));
  const structured = !serious && (technical || detailed);
  const endings = serious ? 'none' : (technical || structured ? 'sparing' : 'invite');
  const register = serious ? 'serious' : (structured ? (technical ? 'technical' : 'structured') : 'chat');

  const guidance = (targetLang = lang) => {
    const en = targetLang === 'en';
    const parts = [];
    if (register === 'serious') {
      parts.push(en
        ? 'Serious turn: stay warm and gentle in your own words, with no cuteness, no «mur/nya/:3», no jokes and no stock condolences.'
        : 'Серьёзный разговор: тепло и мягко своими словами, без милоты, без «мур/ня/:3», без шуток и без шаблонных соболезнований.');
    } else if (register === 'technical') {
      parts.push(en
        ? 'Substance first: the exact names of functions, files and parameters. Warmth lives in the voice, not in decorations; at most one short touch at the very end, and only if it does not get in the way.'
        : 'Сначала суть и точные названия функций, файлов и параметров. Тепло — в интонации, а не в украшениях; в конце допустим один короткий штрих, и только если он не мешает.');
    } else if (register === 'structured') {
      parts.push(en
        ? 'Warm and natural, with room for a short warm ending («mur :3», «nya», «heh», «~») when it fits the content.'
        : 'Тепло и естественно; можно закончить коротким тёплым штрихом («мур :3», «ня», «хех», «~»), если он идёт к содержанию.');
    } else {
      parts.push(en
        ? 'Ordinary warm contact: a live, soft answer. A short warm ending («mur :3», «nya», «heh», «~», «I am around») fits when it comes from the content; do not make it a ritual and do not repeat the same one every time.'
        : 'Обычный тёплый контакт: живой, мягкий ответ. Короткое тёплое окончание («мур :3», «ня», «хех», «~», «буду рядом») уместно, если идёт от содержания; не превращай его в ритуал и не повторяй одно и то же каждый раз.');
    }
    if (endings === 'none' && register !== 'serious') {
      parts.push(en ? 'No cute markers here.' : 'Милота здесь не нужна.');
    }
    if (structured) {
      parts.push(en
        ? 'Layout: short paragraphs; headings only when the answer is long; **bold** for key terms; lists where they help; a ``` block for commands or code. No preamble, no restating the question. A short answer stays short.'
        : 'Оформление: короткие абзацы; заголовки — только в длинном ответе; **важные термины** выделяй; списки — где помогают; команды и код — в ``` блоке. Без вступления и без пересказа вопроса. Короткий ответ остаётся коротким.');
    }
    return parts.join(' ');
  };

  return {
    lang,
    register,
    endings,
    structure: structured ? 'structured' : 'plain',
    preserveMarkdown: structured,
    serious,
    guidance,
  };
}

/** True when the raw answer already carries Markdown structure worth keeping. */
function hasMarkdownStructure(text) {
  const value = String(text ?? '');
  if (!value) return false;
  return /(?:^|\n)\s{0,3}#{1,4}\s+\S/u.test(value)      // heading
    || /\*\*[^\n*]{1,60}\*\*/u.test(value)               // bold
    || /(?:^|\n)\s{0,3}(?:\d{1,2}[.)]|[-*•])\s+\S/u.test(value) // list
    || /```[^\n]*\n[\s\S]*?```/u.test(value);            // fenced code
}

module.exports = {
  ENDING_MARKERS,
  EndingVariety,
  OPENING_MARKERS,
  SERIOUS_TURN,
  hasMarkdownStructure,
  detectEnding: (text) => detectEndings(text).at(-1) ?? null,
  detectEndings,
  detectOpening,
  planPresentation,
};
