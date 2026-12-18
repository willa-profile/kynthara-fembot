'use strict';

const { neutralizeDiscordMarkdown } = require('../utils/discordMarkdown');

const { classify, detectLanguage } = require('./classifier');
const {
  KAOMOJI,
  GREETINGS,
  NICKNAMES,
  ENDINGS,
  FILLERS,
  HUGS,
  REACTIONS,
} = require('./dictionary');
const { TEMPLATES, PLACEHOLDERS } = require('./templates');
const { analyzeText, TOPIC_REACTIONS } = require('./understanding');

const MAX_MESSAGE_LENGTH = 1900;
const DEFAULT_HISTORY_SIZE = 12;
const DEFAULT_MAX_ATTEMPTS = 40;
const DEFAULT_MEMORY_AGE_MS = 10 * 60 * 1000;
const FALLBACK_SUFFIXES = ['~', ' ♡', ' ✨', ' :3', ' UwU', ' !', ' nya~'];

const FALLBACK_TEXT = {
  ru: {
    topic: 'эта тема',
    keyword: 'твоё сообщение',
    echo: 'твоё сообщение',
    previous: 'прошлая тема',
    math: 'пример',
  },
  en: {
    topic: 'that topic',
    keyword: 'your message',
    echo: 'your message',
    previous: 'the previous topic',
    math: 'the sum',
  },
};

const QUESTION_GROUPS = {
  identity: 'question_identity',
  wellbeing: 'question_wellbeing',
  capabilities: 'question_capabilities',
  feelings: 'question_feelings',
  time: 'question_time',
  date: 'question_date',
  weather: 'question_weather',
  location: 'question_location',
  why: 'question_why',
  math: 'math',
};

/**
 * Small deterministic PRNG for tests. Returns a function compatible with Math.random.
 */
function createSeededRandom(seed = 1) {
  let state = seed >>> 0;
  return function random() {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(pool, rng) {
  if (!Array.isArray(pool) || pool.length === 0) {
    throw new Error('Cannot pick from an empty phrase pool.');
  }
  const index = Math.min(pool.length - 1, Math.floor(rng() * pool.length));
  return pool[index];
}

/**
 * The rule-engine's version of a display name.
 *
 * It removed `< @ > \`` and nothing else, so `[click](https://evil.test)` and
 * `**bold**` both survived into a template reply. The shared neutraliser is the
 * one implementation of "this text is not markup".
 */
function sanitizeName(input) {
  return neutralizeDiscordMarkdown(input, { maxLength: 24 });
}

function normalize(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?…])/g, '$1')
    .replace(/([!?…])\1{2,}/g, '$1$1')
    .trim();
}

/**
 * Chooses a template group from the local text analysis.
 * The first matching group wins; everything falls back to the classifier label.
 */
function selectTemplateGroup(analysis) {
  if (analysis.math) return 'math';
  if (analysis.followUp) return 'memory';

  const questionGroup = QUESTION_GROUPS[analysis.questionType];
  const topicQuestion = analysis.questionType === 'generic' && analysis.topic;
  const sadOrHappyTopic =
    analysis.topic && (analysis.category === 'sad' || analysis.category === 'happy');

  if (questionGroup && !(analysis.questionType === 'generic' && sadOrHappyTopic)) {
    return questionGroup;
  }

  if (topicQuestion) return 'question_topic';
  if (analysis.category === 'sad' && analysis.topic) return 'sad_topic';
  if (analysis.category === 'happy' && analysis.topic) return 'happy_topic';
  if (analysis.category === 'question' && analysis.topic) return 'question_topic';
  if (analysis.topic) return 'topic';
  if (analysis.category === 'generic' && analysis.echo) return 'echo';

  return analysis.category;
}

function renderTemplate(template, analysis, authorName, rng) {
  const { category, lang } = analysis;
  const fallback = FALLBACK_TEXT[lang];

  let reactionPool = null;
  if (analysis.topic) {
    reactionPool = TOPIC_REACTIONS[analysis.topic.id]?.[lang];
  } else if (analysis.previousTopicId) {
    reactionPool = TOPIC_REACTIONS[analysis.previousTopicId]?.[lang];
  }

  const topicReaction = analysis.topic || analysis.previousTopicId
    ? pick(reactionPool ?? REACTIONS.generic[lang], rng)
    : pick(REACTIONS.generic[lang], rng);

  const context = {
    greeting: () => pick(GREETINGS[lang], rng),
    nick: () => pick(NICKNAMES[lang], rng),
    name: () => sanitizeName(authorName) || pick(NICKNAMES[lang], rng),
    reaction: () => pick(REACTIONS[category]?.[lang] ?? REACTIONS.generic[lang], rng),
    hug: () => pick(HUGS[lang], rng),
    kaomoji: () => pick(KAOMOJI, rng),
    ending: () => pick(ENDINGS[lang], rng),
    filler: () => pick(FILLERS[lang], rng),
    topic: () => analysis.topic?.label ?? fallback.topic,
    keyword: () => analysis.keyword ?? fallback.keyword,
    echo: () => analysis.echo ?? fallback.echo,
    topicReaction: () => topicReaction,
    previous: () => analysis.previousKeyword ?? fallback.previous,
    math: () => analysis.math?.display ?? fallback.math,
    time: () => analysis.time,
    date: () => analysis.date,
  };

  return template.replace(/\{(\w+)\}/g, (match, key) => {
    const resolve = context[key];
    if (!resolve) return match;
    return resolve();
  });
}

/**
 * Configuration-aware identity and capability lines.
 *
 * Only active when the caller passes an explicit `runtime` snapshot; when the
 * runtime configuration is unknown, the neutral template pool is used so we
 * never guess or make a false architectural claim.
 */
function buildRuntimePool(group, lang, runtime) {
  if (!runtime || typeof runtime !== 'object') return null;
  if (group !== 'question_identity' && group !== 'question_capabilities') return null;

  const local = Boolean(runtime.localConfigured);
  const cloud = Boolean(runtime.cloudConfigured);
  const web = Boolean(runtime.webConfigured);
  const localDown = local && Boolean(runtime.localUnavailable);
  const cloudDown = cloud && Boolean(runtime.cloudUnavailable);
  const en = lang === 'en';

  const parts = [];
  if (local && cloud) {
    parts.push(en
      ? 'I am configured with both a local AI model and a cloud AI provider'
      : 'у меня настроены и локальная AI-модель, и облачный AI-провайдер');
  } else if (local) {
    parts.push(en
      ? 'I am configured with a local AI model'
      : 'у меня настроена локальная AI-модель');
  } else if (cloud) {
    parts.push(en
      ? 'I am configured with a cloud AI provider'
      : 'у меня настроен облачный AI-провайдер');
  } else {
    parts.push(en
      ? 'I am running in local rule-based mode without an AI model configured'
      : 'я работаю в локальном режиме по правилам, без подключённой AI-модели');
  }

  if (web) {
    parts.push(en
      ? 'web search tools are enabled'
      : 'веб-поиск включён');
  } else if (!local && !cloud) {
    parts.push(en
      ? 'without external web search'
      : 'без внешнего веб-поиска');
  }

  if (localDown && cloudDown) {
    parts.push(en
      ? 'though both configured AI providers are currently unavailable'
      : 'правда, оба настроенных AI-провайдера сейчас недоступны');
  } else if (localDown) {
    parts.push(en
      ? 'though the local AI provider is currently unavailable'
      : 'правда, локальный AI-провайдер сейчас недоступен');
  } else if (cloudDown) {
    parts.push(en
      ? 'though the cloud AI provider is currently unavailable'
      : 'правда, облачный AI-провайдер сейчас недоступен');
  }

  const summary = parts.join(en ? ', and ' : ', ');

  if (group === 'question_identity') {
    return en
      ? [
        `I am FemBot, {name}! ${summary.charAt(0).toUpperCase()}${summary.slice(1)}. {kaomoji}`,
        `My name is FemBot, {nick} — right now ${summary}. {ending}`,
      ]
      : [
        `Я FemBot, {name}! Сейчас ${summary}. {kaomoji}`,
        `Меня зовут FemBot, {nick}: сейчас ${summary}. {ending}`,
      ];
  }

  return en
    ? [
      `I can chat, answer questions, tell the time and date, and do small math; right now ${summary}. {kaomoji}`,
      `I listen and help out in this channel — right now ${summary}. {ending}`,
    ]
    : [
      `Могу поддержать разговор, ответить на вопросы, подсказать время и посчитать примеры; сейчас ${summary}. {kaomoji}`,
      `Я слушаю и помогаю в этом канале — сейчас ${summary}. {ending}`,
    ];
}

/**
 * Local rule-based text engine with per-channel anti-repetition history
 * and a short per-channel memory for follow-up questions.
 */
class FembotGenerator {
  constructor({
    rng = Math.random,
    historySize = DEFAULT_HISTORY_SIZE,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    memoryAgeMs = DEFAULT_MEMORY_AGE_MS,
  } = {}) {
    if (typeof rng !== 'function') throw new TypeError('rng must be a function.');
    this.rng = rng;
    this.historySize = Math.max(1, Math.floor(historySize));
    this.maxAttempts = Math.max(1, Math.floor(maxAttempts));
    this.memoryAgeMs = Math.max(0, Number(memoryAgeMs) || 0);
    this.history = new Map();
    this.memories = new Map();
  }

  getMemory(channelId, now) {
    const memory = this.memories.get(channelId);
    if (!memory) return null;
    if (now.getTime() - memory.at > this.memoryAgeMs) {
      this.memories.delete(channelId);
      return null;
    }
    return memory;
  }

  remember(channelId, analysis, now) {
    if (analysis.followUp || !analysis.original) return;
    if (!analysis.topic && analysis.keywords.length === 0) {
      // The next message is no longer a follow-up of an older topic.
      this.memories.delete(channelId);
      return;
    }

    const keyword = analysis.topic?.keyword
      ?? (analysis.keywords.slice(0, 2).join(' ') || null);

    this.memories.set(channelId, {
      at: now.getTime(),
      topicId: analysis.topic?.id ?? null,
      topicLabel: analysis.topic?.label ?? null,
      keyword,
      echo: analysis.echo,
    });
  }

  /**
   * @param {{text?: string, authorName?: string, channelId?: string, now?: Date, runtime?: object}} options
   * @returns {string}
   */
  generate({ text = '', authorName = '', channelId = 'default', now = new Date(), runtime = null } = {}) {
    const cleanText = typeof text === 'string' ? text.trim() : '';
    const key = String(channelId || 'default');
    const currentTime = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
    const previous = this.getMemory(key, currentTime);
    const analysis = analyzeText(cleanText, { previous, now: currentTime });
    const group = selectTemplateGroup(analysis);
    const pool = buildRuntimePool(group, analysis.lang, runtime)
      ?? TEMPLATES[analysis.lang][group]
      ?? TEMPLATES[analysis.lang][analysis.category];
    const history = this.history.get(key) ?? [];

    let candidate = '';

    for (let attempt = 0; attempt < this.maxAttempts; attempt += 1) {
      const template = pick(pool, this.rng);
      const rendered = normalize(renderTemplate(template, analysis, authorName, this.rng));

      if (rendered && !history.includes(rendered)) {
        candidate = rendered;
        break;
      }

      candidate = rendered;
    }

    if (!candidate) {
      candidate = `${pick(REACTIONS.generic[analysis.lang], this.rng)} ${pick(KAOMOJI, this.rng)}`;
    }

    for (const suffix of FALLBACK_SUFFIXES) {
      if (!history.includes(candidate)) break;
      candidate += suffix;
    }

    let guard = 0;
    while (history.includes(candidate) && guard < 50) {
      candidate += ' ♡';
      guard += 1;
    }

    if (history.length > 0 && history[history.length - 1] === candidate) {
      candidate += ' ♡';
    }

    if (candidate.length > MAX_MESSAGE_LENGTH) {
      candidate = `${candidate.slice(0, MAX_MESSAGE_LENGTH - 1)}~`;
    }

    history.push(candidate);
    while (history.length > this.historySize) history.shift();
    this.history.set(key, history);

    this.remember(key, analysis, currentTime);

    return candidate;
  }

  reset(channelId) {
    if (channelId === undefined) {
      this.history.clear();
      this.memories.clear();
      return;
    }
    this.history.delete(String(channelId));
    this.memories.delete(String(channelId));
  }
}

module.exports = {
  FembotGenerator,
  createSeededRandom,
  sanitizeName,
  selectTemplateGroup,
  TEMPLATES,
  PLACEHOLDERS,
  MAX_MESSAGE_LENGTH,
};
