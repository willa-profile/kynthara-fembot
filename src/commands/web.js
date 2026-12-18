'use strict';

const { SlashCommandBuilder } = require('discord.js');

const { CooldownStore, resolveCooldownMs } = require('../utils/limits');
const { SlidingWindowLimiter } = require('../utils/limits');
const { isAdministrator, isOwner } = require('./auth');
const { WEB_CODES, WebError, friendlyWebError } = require('../web/errors');
const { contentTypeOf, isHtmlType, isJsonType, isTextType } = require('../web/safeFetch');
const { clip, codeBlock, deferEphemeral, respond, respondLong } = require('./ui');

// A non-zero default, in line with the per-user cooldown `/agent` applies to its
// own command. The old code defaulted to zero, and `Number(value) || 0` mapped
// every unusable configuration value to zero as well, so a missing or mistyped
// setting removed rate limiting instead of falling back to a sane one. Zero now
// has to be written explicitly (see `resolveCooldownMs`).
const DEFAULT_WEB_COOLDOWN_MS = 5_000;
const DEFAULT_CRAWL_COOLDOWN_MS = 600_000;

function buildData() {
  return new SlashCommandBuilder()
    .setName('web')
    .setDescription('Парсер страниц, RSS/Atom-лент и ограниченный краулер')
    .addSubcommand((subcommand) => subcommand
      .setName('parse')
      .setDescription('Разобрать одну страницу: заголовок, meta, ссылки или текст')
      .addStringOption((option) => option
        .setName('url')
        .setDescription('Полная http(s)-ссылка')
        .setRequired(true)
        .setMinLength(8)
        .setMaxLength(2000))
      .addStringOption((option) => option
        .setName('what')
        .setDescription('Что показать')
        .addChoices(
          { name: 'Кратко (summary)', value: 'summary' },
          { name: 'Meta-теги', value: 'meta' },
          { name: 'Ссылки', value: 'links' },
          { name: 'Текст', value: 'text' },
        )))
    .addSubcommand((subcommand) => subcommand
      .setName('feed')
      .setDescription('Прочитать RSS, Atom или JSON Feed')
      .addStringOption((option) => option
        .setName('url')
        .setDescription('Полная http(s)-ссылка на ленту')
        .setRequired(true)
        .setMinLength(8)
        .setMaxLength(2000))
      .addIntegerOption((option) => option
        .setName('limit')
        .setDescription('Сколько записей показать (1-10)')
        .setMinValue(1)
        .setMaxValue(10)))
    .addSubcommand((subcommand) => subcommand
      .setName('crawl')
      .setDescription('Ограниченный обход сайта в пределах одного хоста')
      .addStringOption((option) => option
        .setName('url')
        .setDescription('Стартовая http(s)-ссылка')
        .setRequired(true)
        .setMinLength(8)
        .setMaxLength(2000))
      .addIntegerOption((option) => option
        .setName('depth')
        .setDescription('Глубина обхода (1-3; обычным пользователям доступна только 1)')
        .setMinValue(1)
        .setMaxValue(3))
      .addIntegerOption((option) => option
        .setName('pages')
        .setDescription('Сколько страниц проверить (1-25; обычным пользователям до 3)')
        .setMinValue(1)
        .setMaxValue(25)));
}

const data = buildData();

function originOf(url) {
  try {
    return new URL(url).origin;
  } catch {
    return url;
  }
}

function formatParse({ parsed, responseUrl, what = 'summary' }) {
  const title = parsed.title || '(без заголовка)';
  const source = `Источник: ${responseUrl}`;

  if (what === 'meta') {
    const entries = Object.entries(parsed.meta || {}).slice(0, 40);
    const lines = [`🏷 **${title}**`, `Сайт: ${originOf(responseUrl)}`];
    if (parsed.canonical) lines.push(`Canonical: ${parsed.canonical}`);
    if (parsed.lang) lines.push(`Язык: ${parsed.lang}`);
    lines.push('', '**Meta:**');
    if (entries.length === 0) lines.push('• meta-теги не найдены');
    else for (const [key, value] of entries) lines.push(`• \`${key}\`: ${clip(value, 220)}`);
    lines.push('', source);
    return lines.join('\n');
  }

  if (what === 'links') {
    const links = Array.isArray(parsed.links) ? parsed.links : [];
    const lines = [`🔗 **Ссылки: ${title}**`, `Найдено: ${links.length}`];
    if (links.length === 0) lines.push('', 'ссылок не найдено');
    else {
      lines.push('');
      links.forEach((link, index) => {
        lines.push(`${index + 1}. ${link.text ? `${clip(link.text, 100)} — ` : ''}${link.url}`);
      });
    }
    lines.push('', source);
    return lines.join('\n');
  }

  if (what === 'text') {
    const text = clip(parsed.text || '', 3600);
    return [
      `📄 **${title}**`,
      `Слов: ${parsed.wordCount || 0} · Язык: ${parsed.lang || '—'}`,
      '',
      codeBlock(text || 'текст не найден', 'text'),
      '',
      source,
    ].join('\n');
  }

  const lines = [`🔎 **${title}**`];
  if (parsed.description) lines.push(parsed.description);
  lines.push(
    `Сайт: ${originOf(responseUrl)} · Язык: ${parsed.lang || '—'} · Слов: ${parsed.wordCount || 0}`,
  );

  if (parsed.headings.length > 0) {
    lines.push('', '**Заголовки:**');
    for (const heading of parsed.headings.slice(0, 8)) {
      lines.push(`• ${heading.level.toUpperCase()}: ${clip(heading.text, 140)}`);
    }
  }

  if (parsed.links.length > 0) {
    lines.push('', '**Ссылки (первые 5):**');
    for (const link of parsed.links.slice(0, 5)) {
      lines.push(`• ${link.text ? `${clip(link.text, 80)} — ` : ''}${link.url}`);
    }
  }

  lines.push('', source);
  return lines.join('\n');
}

function formatRawPage({ text, responseUrl, type }) {
  if (isJsonType(type)) {
    let pretty = text;
    try {
      pretty = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // Keep the raw body when it is not valid JSON.
    }
    return [
      '📦 **JSON-ответ**',
      `Сайт: ${originOf(responseUrl)}`,
      '',
      codeBlock(clip(pretty, 3600), 'json'),
      '',
      `Источник: ${responseUrl}`,
    ].join('\n');
  }

  return [
    '📄 **Текстовый ответ**',
    `Сайт: ${originOf(responseUrl)}`,
    '',
    codeBlock(clip(text, 3600), 'text'),
    '',
    `Источник: ${responseUrl}`,
  ].join('\n');
}

function formatFeed(feed, sourceUrl, limit = 5) {
  const lines = [`📰 **${feed.title || 'Лента'}**`];
  if (feed.description) lines.push(clip(feed.description, 500));
  if (feed.siteUrl) lines.push(`Сайт: ${feed.siteUrl}`);
  lines.push(`Формат: ${String(feed.format || 'feed').toUpperCase()}`);

  const items = Array.isArray(feed.items) ? feed.items.slice(0, limit) : [];
  if (items.length === 0) {
    lines.push('', 'в ленте не нашлось записей со ссылками.');
  } else {
    lines.push('');
    items.forEach((item, index) => {
      lines.push(`${index + 1}. **${item.title || 'Без заголовка'}**${item.date ? ` — ${clip(item.date, 80)}` : ''}`);
      if (item.summary) lines.push(`   ${clip(item.summary, 240)}`);
      lines.push(`   🔗 ${item.link}`);
    });
  }

  lines.push('', `Источник: ${sourceUrl}`);
  return lines.join('\n');
}

function formatCrawl(result, options = {}) {
  const { admin = false } = options;
  const lines = [
    '🕷 **Краулер**',
    `Старт: ${result.startUrl}`,
    `Страниц: ${result.pages.length}/${result.maxPages} · глубина: ${result.maxDepth} · `
      + `время: ${(result.elapsedMs / 1000).toFixed(1)} с`,
    `Режим: ${admin ? 'admin (без рейт-лимитов)' : 'обычный (жёсткие лимиты)'}`,
  ];

  if (result.pages.length > 0) {
    lines.push('', '**Страницы:**');
    for (const page of result.pages) {
      lines.push(`• [${page.status}] ${clip(page.title || '(без заголовка)', 120)} — ${page.url}`);
    }
  } else {
    lines.push('', 'не удалось успешно разобрать ни одну страницу.');
  }

  if (result.skipped.length > 0) {
    const reasons = new Map();
    for (const item of result.skipped) {
      const reason = item.reason || 'skipped';
      reasons.set(reason, (reasons.get(reason) || 0) + 1);
    }
    lines.push('', `Пропущено: ${result.skipped.length} (${[...reasons.entries()].map(([reason, count]) => `${reason}: ${count}`).join(', ')})`);
  }

  if (result.errors.length > 0) {
    lines.push('', `**Ошибки: ${result.errors.length}**`);
    for (const error of result.errors.slice(0, 10)) {
      lines.push(`• ${error.code || 'ERROR'}${error.status ? ` ${error.status}` : ''}: ${clip(error.url, 140)}`);
    }
  }

  if (result.truncated) {
    lines.push('', 'Обход остановлен по лимиту страниц/глубины/времени.');
  }

  // Only what this run can prove. The old line claimed both protections
  // unconditionally, which was untrue whenever the crawler ran without a robots
  // policy or with an injected transport.
  const robots = result.robots ?? null;
  if (robots?.enforced) {
    lines.push('', `robots.txt: проверялся перед каждым запросом (${robots.checked} проверок, запрещено ${robots.denied}${robots.errors ? `, ошибок ${robots.errors}` : ''}).`);
  } else {
    lines.push('', 'robots.txt: не проверялся — для этого запуска политика robots отключена.');
  }
  if (options.ssrfGuarded) {
    lines.push(result.blockedRequests > 0
      ? `Приватные и служебные адреса блокируются до подключения; заблокировано попыток: ${result.blockedRequests}.`
      : 'Приватные и служебные адреса блокируются до подключения.');
  } else {
    lines.push('Приватные адреса в этом запуске не проверялись: транспорт подменён.');
  }
  return lines.join('\n');
}

function resolveCrawlLimits({ admin = false, settings = {}, requestedDepth = 1, requestedPages = 5 } = {}) {
  const maxDepth = admin
    ? Math.max(1, Number(settings.webCrawlAdminMaxDepth) || 3)
    : Math.max(1, Number(settings.webCrawlUserMaxDepth) || 1);
  const maxPages = admin
    ? Math.max(1, Number(settings.webCrawlAdminMaxPages) || 25)
    : Math.max(1, Number(settings.webCrawlUserMaxPages) || 3);
  const timeoutMs = admin
    ? Math.max(1000, Number(settings.webCrawlAdminTimeoutMs) || 90_000)
    : Math.max(1000, Number(settings.webCrawlTimeoutMs) || 30_000);

  return {
    admin,
    depth: Math.min(Math.max(1, Number(requestedDepth) || 1), maxDepth),
    pages: Math.min(Math.max(1, Number(requestedPages) || 5), maxPages),
    maxDepth,
    maxPages,
    timeoutMs,
  };
}

function isInteractionAdmin(interaction, getOwnerIds) {
  let ownerIds = [];
  try {
    ownerIds = typeof getOwnerIds === 'function' ? getOwnerIds() : [];
  } catch {
    ownerIds = [];
  }
  return isOwner(interaction, ownerIds) || isAdministrator(interaction);
}

async function handleParse(interaction, tools, settings, logger) {
  const url = String(interaction.options.getString('url', true) ?? '').trim();
  const what = interaction.options.getString('what') || 'summary';

  const response = await tools.safeFetch(url, {
    timeoutMs: settings.webFetchTimeoutMs,
    maxBytes: settings.webFetchMaxBytes,
    userAgent: tools.userAgent,
    headers: {
      Accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.8,*/*;q=0.5',
    },
  });

  if (response.status === 404) {
    throw new WebError(WEB_CODES.NOT_FOUND, 'The page returned 404.', { status: 404 });
  }
  if (response.status === 429) {
    throw new WebError(WEB_CODES.RATE_LIMITED, 'The page is rate limited.', { status: 429 });
  }
  if (response.status < 200 || response.status >= 300) {
    throw new WebError(WEB_CODES.HTTP, 'The page returned an error.', { status: response.status });
  }

  const type = contentTypeOf(response.headers);
  const text = tools.decodeBuffer(response.body, response.headers?.['content-type']);

  if (isJsonType(type) || isTextType(type) && !isHtmlType(type)) {
    await respondLong(interaction, formatRawPage({ text, responseUrl: response.url, type }), 'page.txt');
    return;
  }

  if (!isHtmlType(type)) {
    throw new WebError(WEB_CODES.UNSUPPORTED_CONTENT, `Unsupported content type: ${type || 'unknown'}.`);
  }

  const parsed = tools.parseHtml(text, {
    baseUrl: response.url,
    maxTextChars: what === 'text' ? 4000 : 800,
    maxLinks: what === 'links' ? 80 : 30,
    maxHeadings: what === 'summary' ? 10 : 30,
  });

  await respondLong(interaction, formatParse({ parsed, responseUrl: response.url, what }), 'page.md');
}

async function handleFeed(interaction, tools, settings, logger) {
  const url = String(interaction.options.getString('url', true) ?? '').trim();
  const limit = Math.min(10, Math.max(1, Number(interaction.options.getInteger('limit')) || 5));

  const response = await tools.safeFetch(url, {
    timeoutMs: settings.webFetchTimeoutMs,
    maxBytes: settings.webFetchMaxBytes,
    userAgent: tools.userAgent,
    headers: {
      Accept: 'application/rss+xml, application/atom+xml, application/feed+json, application/json, application/xml, text/xml, */*;q=0.5',
    },
  });

  if (response.status === 404) {
    throw new WebError(WEB_CODES.NOT_FOUND, 'The feed returned 404.', { status: 404 });
  }
  if (response.status === 429) {
    throw new WebError(WEB_CODES.RATE_LIMITED, 'The feed is rate limited.', { status: 429 });
  }
  if (response.status < 200 || response.status >= 300) {
    throw new WebError(WEB_CODES.HTTP, 'The feed returned an error.', { status: response.status });
  }

  const text = tools.decodeBuffer(response.body, response.headers?.['content-type']);
  const feed = tools.parseFeed(text, { baseUrl: response.url });

  if (!Array.isArray(feed.items) || feed.items.length === 0) {
    await respond(interaction, 'в ленте не нашлось записей со ссылками~');
    return;
  }

  await respondLong(interaction, formatFeed(feed, response.url, limit), 'feed.md');
}

async function handleCrawl(interaction, tools, settings, getOwnerIds, logger, userCooldowns, globalLimiter) {
  const admin = isInteractionAdmin(interaction, getOwnerIds);
  const url = String(interaction.options.getString('url', true) ?? '').trim();
  const requestedDepth = Number(interaction.options.getInteger('depth')) || 1;
  const requestedPages = Number(interaction.options.getInteger('pages')) || 5;
  const limits = resolveCrawlLimits({ admin, settings, requestedDepth, requestedPages });

  const userKey = `web:crawl:user:${interaction.user?.id ?? 'unknown'}`;
  const crawlCooldownMs = resolveCooldownMs(settings.webCrawlUserCooldownMs, { defaultMs: DEFAULT_CRAWL_COOLDOWN_MS });
  if (!admin) {
    if (!userCooldowns.tryConsume(userKey, crawlCooldownMs)) {
      await respond(interaction, 'краулер для обычных пользователей ограничен: одна попытка раз в 10 минут. Попробуй позже~');
      return;
    }
    if (!globalLimiter.tryConsume('web:crawl:global')) {
      await respond(interaction, 'сейчас слишком много запусков краулера. Попробуй позже~');
      return;
    }
  }

  await deferEphemeral(interaction);

  let lastProgressAt = 0;
  const onProgress = async ({ pages, queued, page }) => {
    const now = Date.now();
    if (now - lastProgressAt < 2500) return;
    lastProgressAt = now;
    await respond(interaction, [
      '🕷 Краулер работает...',
      `Страниц: ${pages}/${limits.pages} · в очереди: ${queued}`,
      `Последняя: ${clip(page.title || page.url, 140)}`,
    ].join('\n'));
  };

  try {
    const result = await tools.crawlSite({
      url,
      maxDepth: limits.depth,
      maxPages: limits.pages,
      timeoutMs: limits.timeoutMs,
      maxBytes: settings.webFetchMaxBytes,
      userAgent: tools.userAgent,
      onProgress,
    });

    if (result.pages.length === 0) {
      await respond(interaction, [
        'не удалось обойти ни одну страницу.',
        result.errors.length > 0 ? `Ошибок: ${result.errors.length}. Первая: ${result.errors[0].code || 'ERROR'}.` : '',
        'Проверь ссылку или попробуй позже.',
      ].filter(Boolean).join('\n'));
      return;
    }

    await respondLong(interaction, formatCrawl(result, { admin, ssrfGuarded: tools.ssrfGuarded }), 'crawl.md');
  } catch (error) {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(`/web crawl failed: ${error?.message ?? error}`);
    }
    await respond(interaction, friendlyWebError(error));
  }
}

function createWebCommand({
  tools,
  settings = {},
  getOwnerIds = () => [],
  logger = null,
  userCooldowns = new CooldownStore(),
  globalLimiter = null,
} = {}) {
  if (!tools || typeof tools.safeFetch !== 'function' || typeof tools.crawlSite !== 'function') {
    throw new TypeError('The /web command requires web tools.');
  }

  const cooldownMs = resolveCooldownMs(settings.webUserCooldownMs, { defaultMs: DEFAULT_WEB_COOLDOWN_MS });
  const limiter = globalLimiter || new SlidingWindowLimiter({
    limit: Math.max(1, Number(settings.webCrawlGlobalLimit) || 2),
    windowMs: Math.max(1000, Number(settings.webCrawlGlobalWindowMs) || 3_600_000),
    now: Date.now,
  });

  return {
    data,
    /** The cooldowns actually applied, for diagnostics and tests. */
    resolvedCooldowns: () => ({
      user: cooldownMs,
      crawl: resolveCooldownMs(settings.webCrawlUserCooldownMs, { defaultMs: DEFAULT_CRAWL_COOLDOWN_MS }),
    }),
    async execute(interaction) {
      const subcommand = interaction.options.getSubcommand();

      if (subcommand === 'crawl') {
        await handleCrawl(
          interaction,
          tools,
          settings,
          getOwnerIds,
          logger,
          userCooldowns,
          limiter,
        );
        return;
      }

      const userKey = `web:${subcommand}:user:${interaction.user?.id ?? 'unknown'}`;
      if (!userCooldowns.tryConsume(userKey, cooldownMs)) {
        await respond(interaction, 'ой, не так быстро~ подожди пару секунд перед следующим запросом. :3');
        return;
      }

      await deferEphemeral(interaction);

      try {
        if (subcommand === 'parse') await handleParse(interaction, tools, settings, logger);
        else if (subcommand === 'feed') await handleFeed(interaction, tools, settings, logger);
      } catch (error) {
        if (logger && typeof logger.warn === 'function') {
          logger.warn(`/web ${subcommand} failed: ${error?.message ?? error}`);
        }
        await respond(interaction, friendlyWebError(error));
      }
    },
  };
}

module.exports = {
  DEFAULT_CRAWL_COOLDOWN_MS,
  DEFAULT_WEB_COOLDOWN_MS,
  buildData,
  createWebCommand,
  formatCrawl,
  formatFeed,
  formatParse,
  formatRawPage,
  isInteractionAdmin,
  resolveCrawlLimits,
};
