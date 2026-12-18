'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const zlib = require('node:zlib');

const { WEB_CODES, WebError } = require('../src/web/errors');
const {
  assertAllowedUrl,
  isPrivateAddress,
  isPrivateIpv4,
  isPrivateIpv6,
  resolvePublicAddress,
} = require('../src/web/ssrfGuard');
const { safeFetch } = require('../src/web/safeFetch');
const { decodeBuffer, parseHtml, stripHtml } = require('../src/web/htmlParser');
const { parseFeed } = require('../src/web/feedParser');
const {
  RobotsPolicy,
  isPathAllowed,
  parseRobots,
  selectGroup,
} = require('../src/web/robots');
const { crawlSite } = require('../src/web/crawler');
const {
  createWebCommand,
  formatCrawl,
  formatFeed,
  formatParse,
  isInteractionAdmin,
  resolveCrawlLimits,
} = require('../src/commands/web');

function createFakeTransport(handler) {
  const calls = [];
  const requestImpl = (options, callback) => {
    calls.push(options);
    const request = new EventEmitter();
    let destroyed = false;

    request.destroy = () => {
      destroyed = true;
    };

    request.end = () => {
      setImmediate(() => {
        if (destroyed) return;
        const result = handler(options, calls.length - 1);
        if (!result || result === 'hang') return;

        const response = new EventEmitter();
        response.statusCode = result.status ?? 200;
        response.headers = result.headers ?? {};
        response.resume = () => {};
        response.destroy = () => {
          destroyed = true;
        };

        callback(response);

        setImmediate(() => {
          if (destroyed) return;
          for (const chunk of result.chunks ?? []) {
            response.emit('data', Buffer.from(chunk));
          }
          response.emit('end');
        });
      });
    };

    return request;
  };

  return { calls, requestImpl };
}

const publicResolver = async () => ({ address: '93.184.216.34', family: 4 });

test('SSRF guard rejects private addresses, blocked hosts and unsafe URLs', () => {
  for (const url of [
    'http://localhost/',
    'http://127.0.0.1/',
    'http://10.0.0.5/',
    'http://192.168.1.1/',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]/',
    'http://[fe80::1]/',
    'file:///etc/passwd',
    'ftp://example.com/',
    'http://user:pass@example.com/',
    'http://example.com:8080/',
  ]) {
    assert.throws(() => assertAllowedUrl(url), (error) => {
      assert.ok(error instanceof WebError);
      assert.ok([WEB_CODES.BLOCKED_HOST, WEB_CODES.BLOCKED_IP, WEB_CODES.INVALID_URL].includes(error.code));
      return true;
    }, url);
  }

  assert.equal(assertAllowedUrl('https://example.com/path?q=1').hostname, 'example.com');
});

test('private address helpers cover IPv4 and IPv6 edge cases', () => {
  assert.equal(isPrivateIpv4('8.8.8.8'), false);
  assert.equal(isPrivateIpv4('10.1.2.3'), true);
  assert.equal(isPrivateIpv4('172.20.0.1'), true);
  assert.equal(isPrivateIpv4('172.32.0.1'), false);
  assert.equal(isPrivateIpv4('127.1.1.1'), true);

  assert.equal(isPrivateIpv6('::1'), true);
  assert.equal(isPrivateIpv6('fc00::1'), true);
  assert.equal(isPrivateIpv6('fe80::1'), true);
  assert.equal(isPrivateIpv6('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateIpv6('2001:4860:4860::8888'), false);

  assert.equal(isPrivateAddress('1.1.1.1'), false);
  assert.equal(isPrivateAddress('not-an-address'), true);
});

test('resolvePublicAddress rejects a hostname when any DNS answer is private', async () => {
  await assert.rejects(
    resolvePublicAddress('evil.example', {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '127.0.0.1', family: 4 },
      ],
    }),
    (error) => error.code === WEB_CODES.BLOCKED_IP,
  );

  const resolved = await resolvePublicAddress('example.com', {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.deepEqual(resolved, { address: '93.184.216.34', family: 4 });

  const dualStack = await resolvePublicAddress('example.com', {
    lookup: async () => [
      { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
      { address: '93.184.216.34', family: 4 },
    ],
  });
  assert.deepEqual(dualStack, { address: '93.184.216.34', family: 4 });
});

test('safeFetch follows redirects, decompresses gzip and re-validates targets', async () => {
  const transport = createFakeTransport((options) => {
    if (options.path === '/') {
      return { status: 302, headers: { location: '/final' } };
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/html', 'content-encoding': 'gzip' },
      chunks: [zlib.gzipSync('<html><title>ok</title></html>')],
    };
  });

  const response = await safeFetch('https://example.com/', {
    requestImpl: transport.requestImpl,
    resolveHost: publicResolver,
    timeoutMs: 2000,
  });

  assert.equal(response.status, 200);
  assert.equal(response.url, 'https://example.com/final');
  assert.equal(response.redirects, 1);
  assert.match(response.body.toString('utf8'), /<title>ok<\/title>/);
  assert.equal(transport.calls.length, 2);
});

test('safeFetch blocks a redirect to a private address', async () => {
  const transport = createFakeTransport((options) => {
    if (options.path === '/') {
      return { status: 302, headers: { location: 'http://127.0.0.1/secret' } };
    }
    return { status: 200, chunks: ['should not happen'] };
  });

  await assert.rejects(
    safeFetch('https://example.com/', {
      requestImpl: transport.requestImpl,
      resolveHost: publicResolver,
    }),
    (error) => error.code === WEB_CODES.BLOCKED_IP || error.code === WEB_CODES.BLOCKED_HOST,
  );
});

test('safeFetch enforces size limits and request timeouts', async () => {
  const large = createFakeTransport(() => ({
    status: 200,
    headers: { 'content-type': 'text/html', 'content-length': '5000' },
    chunks: [],
  }));

  await assert.rejects(
    safeFetch('https://example.com/', {
      requestImpl: large.requestImpl,
      resolveHost: publicResolver,
      maxBytes: 2000,
    }),
    (error) => error.code === WEB_CODES.TOO_LARGE,
  );

  const hang = createFakeTransport(() => 'hang');
  await assert.rejects(
    safeFetch('https://example.com/', {
      requestImpl: hang.requestImpl,
      resolveHost: publicResolver,
      timeoutMs: 100,
    }),
    (error) => error.code === WEB_CODES.TIMEOUT,
  );
});

test('HTML parser extracts metadata, readable text and resolved links', () => {
  const html = `
    <!doctype html>
    <html lang="ru">
      <head>
        <title>  Тестовая страница </title>
        <meta name="description" content="Описание страницы">
        <meta property="og:site_name" content="Example">
        <link rel="canonical" href="/canonical">
        <style>body { color: red }</style>
        <script>alert('x')</script>
      </head>
      <body>
        <nav>меню</nav>
        <article>
          <h1>Заголовок</h1>
          <p>${'Очень полезный текст. '.repeat(20)}</p>
          <a href="/a">Ссылка A</a>
          <a href="/a">Дубликат</a>
          <a href="javascript:alert(1)">JS</a>
          <a href="https://other.example/b">Другая</a>
        </article>
      </body>
    </html>`;

  const parsed = parseHtml(html, { baseUrl: 'https://example.com/page' });

  assert.equal(parsed.title, 'Тестовая страница');
  assert.equal(parsed.description, 'Описание страницы');
  assert.equal(parsed.siteName, 'Example');
  assert.equal(parsed.lang, 'ru');
  assert.equal(parsed.canonical, 'https://example.com/canonical');
  assert.equal(parsed.headings[0].text, 'Заголовок');
  assert.ok(parsed.links.some((link) => link.url === 'https://example.com/a'));
  assert.ok(parsed.links.some((link) => link.url === 'https://other.example/b'));
  assert.equal(parsed.links.filter((link) => link.url.endsWith('/a')).length, 1);
  assert.ok(parsed.fullText.includes('Очень полезный текст'));
  assert.ok(!parsed.fullText.includes('alert'));
  assert.ok(!parsed.fullText.includes('меню'));
});

test('stripHtml removes markup and decodeBuffer honours charset headers', () => {
  assert.equal(stripHtml('<p>Привет <b>мир</b></p>'), 'Привет мир');
  const latin = Buffer.from('<p>caf\xe9</p>', 'latin1');
  assert.equal(decodeBuffer(latin, 'text/html; charset=iso-8859-1'), '<p>café</p>');
});

test('feed parser handles RSS, Atom and JSON Feed', () => {
  const rss = `<?xml version="1.0"?>
    <rss version="2.0"><channel>
      <title>RSS лента</title>
      <link>https://example.com/</link>
      <description>Описание ленты</description>
      <item>
        <title>Первая</title>
        <link>https://example.com/1</link>
        <pubDate>Mon, 09 Nov 2026 10:00:00 GMT</pubDate>
        <description><![CDATA[<p>Текст <b>записи</b></p>]]></description>
      </item>
    </channel></rss>`;

  const parsedRss = parseFeed(rss, { baseUrl: 'https://example.com/feed.xml' });
  assert.equal(parsedRss.format, 'rss');
  assert.equal(parsedRss.title, 'RSS лента');
  assert.equal(parsedRss.items.length, 1);
  assert.equal(parsedRss.items[0].link, 'https://example.com/1');
  assert.equal(parsedRss.items[0].summary, 'Текст записи');

  const atom = `<?xml version="1.0"?>
    <feed xmlns="http://www.w3.org/2005/Atom">
      <title>Atom лента</title>
      <link rel="alternate" href="https://example.com/"/>
      <entry>
        <title>Запись</title>
        <link href="/entry/1"/>
        <updated>2026-11-09T10:00:00Z</updated>
        <summary>Кратко</summary>
        <author><name>Автор</name></author>
      </entry>
    </feed>`;

  const parsedAtom = parseFeed(atom, { baseUrl: 'https://example.com/feed' });
  assert.equal(parsedAtom.format, 'atom');
  assert.equal(parsedAtom.items[0].link, 'https://example.com/entry/1');
  assert.equal(parsedAtom.items[0].author, 'Автор');

  const jsonFeed = JSON.stringify({
    version: 'https://jsonfeed.org/version/1.1',
    title: 'JSON лента',
    home_page_url: 'https://example.com/',
    items: [{ id: '1', title: 'JSON запись', url: 'https://example.com/json/1' }],
  });
  const parsedJson = parseFeed(jsonFeed);
  assert.equal(parsedJson.format, 'json');
  assert.equal(parsedJson.items[0].title, 'JSON запись');
});

test('robots.txt parsing selects groups and honours longest matching rule', () => {
  const groups = parseRobots([
    'User-agent: *',
    'Disallow: /private',
    'Allow: /private/public',
    'Crawl-delay: 2',
    '',
    'User-agent: FemBot',
    'Disallow: /bot-only',
  ].join('\n'));

  const specific = selectGroup(groups, 'uwu_fembot');
  assert.equal(isPathAllowed('/bot-only/x', specific.rules), false);
  assert.equal(isPathAllowed('/private/x', specific.rules), true);

  const wildcard = selectGroup(groups, 'SomeBot');
  assert.equal(wildcard.crawlDelay, 2);
  assert.equal(isPathAllowed('/private/x', wildcard.rules), false);
  assert.equal(isPathAllowed('/private/public/x', wildcard.rules), true);
  assert.equal(isPathAllowed('/other', wildcard.rules), true);
});

test('RobotsPolicy caches robots.txt and fails closed on 403/5xx', async () => {
  const calls = [];
  const policy = new RobotsPolicy({
    fetchRobots: async (origin) => {
      calls.push(origin);
      return { status: 200, text: 'User-agent: *\nDisallow: /secret\nCrawl-delay: 1' };
    },
  });

  const blocked = await policy.check('https://example.com/secret/page');
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.crawlDelayMs, 1000);

  const allowed = await policy.check('https://example.com/open');
  assert.equal(allowed.allowed, true);
  assert.equal(calls.length, 1, 'robots.txt must be cached per origin');

  const forbidden = new RobotsPolicy({ fetchRobots: async () => ({ status: 403, text: '' }) });
  assert.equal((await forbidden.check('https://example.com/')).allowed, false);

  const broken = new RobotsPolicy({ fetchRobots: async () => ({ status: 503, text: '' }) });
  assert.equal((await broken.check('https://example.com/')).allowed, false);

  const missing = new RobotsPolicy({ fetchRobots: async () => ({ status: 404, text: '' }) });
  assert.equal((await missing.check('https://example.com/')).allowed, true);
});

test('crawler stays on one host, respects limits and skips unsafe paths', async () => {
  const pages = new Map([
    ['https://example.com/', `
      <html><head><title>Главная</title></head><body>
        <a href="/a">A</a>
        <a href="/logout">Выйти</a>
        <a href="https://other.example/x">Чужой сайт</a>
      </body></html>`],
    ['https://example.com/a', `
      <html><head><title>A</title></head><body>
        <a href="/b">B</a>
      </body></html>`],
    ['https://example.com/b', '<html><head><title>B</title></head><body>B</body></html>'],
  ]);

  const requested = [];
  const result = await crawlSite({
    url: 'https://example.com/',
    maxDepth: 2,
    maxPages: 2,
    timeoutMs: 5000,
    minDelayMs: 0,
    safeFetchImpl: async (url) => {
      requested.push(url);
      const html = pages.get(url);
      if (!html) return { status: 404, headers: {}, body: Buffer.alloc(0), url };
      return {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: Buffer.from(html),
        url,
      };
    },
    robots: { check: async () => ({ allowed: true, crawlDelayMs: 0 }) },
  });

  assert.equal(result.pages.length, 2);
  assert.equal(result.truncated, true);
  assert.deepEqual(result.pages.map((page) => page.title), ['Главная', 'A']);
  assert.ok(!requested.some((url) => url.includes('other.example')));
  assert.ok(result.skipped.some((item) => item.reason === 'unsafe-path'));
});

test('crawler refuses to start on a private address', async () => {
  await assert.rejects(
    crawlSite({
      url: 'http://127.0.0.1/',
      safeFetchImpl: async () => ({ status: 200, headers: {}, body: Buffer.from('') }),
    }),
    (error) => error.code === WEB_CODES.BLOCKED_IP,
  );
});

test('crawl limits are strict for users and generous for admins', () => {
  const settings = {
    webCrawlAdminMaxPages: 25,
    webCrawlAdminMaxDepth: 3,
    webCrawlUserMaxPages: 3,
    webCrawlUserMaxDepth: 1,
    webCrawlTimeoutMs: 30_000,
    webCrawlAdminTimeoutMs: 90_000,
  };

  const user = resolveCrawlLimits({ admin: false, settings, requestedDepth: 3, requestedPages: 25 });
  assert.equal(user.depth, 1);
  assert.equal(user.pages, 3);
  assert.equal(user.timeoutMs, 30_000);

  const admin = resolveCrawlLimits({ admin: true, settings, requestedDepth: 3, requestedPages: 25 });
  assert.equal(admin.depth, 3);
  assert.equal(admin.pages, 25);
  assert.equal(admin.timeoutMs, 90_000);
});

test('admin detection accepts owners and administrators only', () => {
  const owner = { user: { id: '111' }, memberPermissions: null };
  assert.equal(isInteractionAdmin(owner, () => ['111']), true);

  const admin = {
    user: { id: '222' },
    memberPermissions: { has: (flag) => flag === 'Administrator' },
  };
  assert.equal(isInteractionAdmin(admin, () => []), true);

  const regular = {
    user: { id: '333' },
    memberPermissions: { has: () => false },
  };
  assert.equal(isInteractionAdmin(regular, () => []), false);
});

test('command formatters produce readable Russian output', () => {
  const feed = formatFeed({
    title: 'Лента',
    description: 'Описание',
    siteUrl: 'https://example.com/',
    format: 'rss',
    items: [{ title: 'Запись', link: 'https://example.com/1', date: '2026-11-09', summary: 'Кратко' }],
  }, 'https://example.com/feed.xml', 5);

  assert.match(feed, /Лента/);
  assert.match(feed, /Запись/);
  assert.match(feed, /example\.com\/1/);

  const parsed = formatParse({
    responseUrl: 'https://example.com/',
    what: 'summary',
    parsed: {
      title: 'Страница',
      description: 'Описание',
      lang: 'ru',
      wordCount: 10,
      headings: [{ level: 'h1', text: 'Заголовок' }],
      links: [],
      meta: {},
    },
  });
  assert.match(parsed, /Страница/);
  assert.match(parsed, /Заголовок/);

  const crawl = formatCrawl({
    startUrl: 'https://example.com/',
    pages: [{ status: 200, title: 'Главная', url: 'https://example.com/' }],
    skipped: [],
    errors: [],
    truncated: false,
    elapsedMs: 1200,
    maxPages: 3,
    maxDepth: 1,
  }, { admin: false });
  assert.match(crawl, /Краулер/);
  assert.match(crawl, /обычный/);
});

function fakeInteraction({ subcommand, strings = {}, integers = {}, userId = '1', admin = false }) {
  return {
    user: { id: userId },
    memberPermissions: admin ? { has: (flag) => flag === 'Administrator' } : { has: () => false },
    options: {
      getSubcommand: () => subcommand,
      getString: (name) => strings[name] ?? null,
      getInteger: (name) => integers[name] ?? null,
    },
    deferred: false,
    replied: false,
    async deferReply() {
      this.deferred = true;
    },
    async editReply(payload) {
      this.last = payload;
      return payload;
    },
    async reply(payload) {
      this.replied = true;
      this.last = payload;
      return payload;
    },
  };
}

test('the /web parse command fetches, parses and replies ephemerally', async () => {
  const tools = {
    safeFetch: async () => ({
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from('<html><head><title>Example</title></head><body><p>Текст страницы</p></body></html>'),
      url: 'https://example.com/',
    }),
    decodeBuffer,
    parseHtml,
    crawlSite: async () => { throw new Error('not used'); },
  };

  const command = createWebCommand({
    tools,
    settings: { webUserCooldownMs: 0 },
    getOwnerIds: () => [],
  });
  const interaction = fakeInteraction({
    subcommand: 'parse',
    strings: { url: 'https://example.com/', what: 'summary' },
  });

  await command.execute(interaction);

  assert.equal(interaction.deferred, true);
  assert.match(interaction.last.content, /Example/);
  assert.match(interaction.last.content, /example\.com/);
});

test('the /web crawl command applies user limits and admin mode', async () => {
  const result = {
    startUrl: 'https://example.com/',
    pages: [{ status: 200, title: 'Главная', url: 'https://example.com/' }],
    skipped: [],
    errors: [],
    truncated: false,
    elapsedMs: 500,
    maxPages: 3,
    maxDepth: 1,
  };
  const calls = [];
  const tools = {
    safeFetch: async () => { throw new Error('not used'); },
    decodeBuffer,
    parseHtml,
    crawlSite: async (options) => {
      calls.push(options);
      return result;
    },
  };
  const settings = {
    webCrawlAdminMaxPages: 25,
    webCrawlAdminMaxDepth: 3,
    webCrawlAdminTimeoutMs: 90_000,
    webCrawlUserMaxPages: 3,
    webCrawlUserMaxDepth: 1,
    webCrawlTimeoutMs: 30_000,
    webCrawlUserCooldownMs: 0,
    webCrawlGlobalLimit: 2,
    webCrawlGlobalWindowMs: 60_000,
    webFetchMaxBytes: 2_000_000,
  };

  const userCommand = createWebCommand({ tools, settings, getOwnerIds: () => [] });
  const userInteraction = fakeInteraction({
    subcommand: 'crawl',
    strings: { url: 'https://example.com/' },
    integers: { depth: 3, pages: 25 },
  });
  await userCommand.execute(userInteraction);
  assert.equal(calls[0].maxDepth, 1);
  assert.equal(calls[0].maxPages, 3);
  assert.match(userInteraction.last.content, /обычный/);

  const adminCommand = createWebCommand({ tools, settings, getOwnerIds: () => ['42'] });
  const adminInteraction = fakeInteraction({
    subcommand: 'crawl',
    strings: { url: 'https://example.com/' },
    integers: { depth: 3, pages: 25 },
    userId: '42',
    admin: true,
  });
  await adminCommand.execute(adminInteraction);
  assert.equal(calls[1].maxDepth, 3);
  assert.equal(calls[1].maxPages, 25);
  assert.match(adminInteraction.last.content, /admin/);
});

// ---- regression: the generic TTL cache lives outside the HTTP fetcher ----
(() => {
const assert = require('node:assert/strict');
const { test } = require('node:test');

const { TtlCache } = require('../src/utils/cache');

test('the shared TTL cache expires values and evicts the oldest entry', () => {
  let now = 1_000;
  const cache = new TtlCache({ ttlMs: 100, maxEntries: 2, now: () => now });

  cache.set('a', 1);
  assert.equal(cache.get('a'), 1);

  now += 100;
  assert.equal(cache.get('a'), undefined);

  cache.set('b', 2);
  cache.set('c', 3);
  cache.set('d', 4);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 3);
  assert.equal(cache.get('d'), 4);
});
})();
