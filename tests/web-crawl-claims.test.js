'use strict';

/**
 * What /web crawl is allowed to claim, and the cooldown it applies.
 *
 * The command ended every crawl with "robots.txt соблюдается, приватные и
 * служебные адреса заблокированы" whether or not a robots policy had been passed
 * in and whatever transport was used. This suite checks the output against what
 * the run actually did.
 *
 * The cooldown half is the "implicit zero" defect: `Math.max(0, Number(value) ||
 * 0)` meant an unset, empty, negative or unparseable value all disabled rate
 * limiting instead of falling back to the documented default.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { crawlSite } = require('../src/web/crawler');
const { createWebCommand, DEFAULT_CRAWL_COOLDOWN_MS, DEFAULT_WEB_COOLDOWN_MS, formatCrawl } = require('../src/commands/web');
const { CooldownStore, resolveCooldownMs } = require('../src/utils/limits');
const { WEB_CODES, WebError } = require('../src/web/errors');

const silent = { info() {}, warn() {}, error() {}, debug() {} };

function htmlResponse(url) {
  return {
    status: 200,
    url,
    headers: { 'content-type': 'text/html; charset=utf-8' },
    body: Buffer.from('<html><head><title>Page</title></head><body><p>Text</p><a href="/next">n</a></body></html>'),
  };
}

function baseResult(overrides = {}) {
  return {
    startUrl: 'https://example.com/',
    pages: [],
    skipped: [],
    errors: [],
    truncated: false,
    elapsedMs: 10,
    maxDepth: 1,
    maxPages: 5,
    robots: { enforced: false, checked: 0, denied: 0, errors: 0 },
    blockedRequests: 0,
    ...overrides,
  };
}

// --- crawl claims ---------------------------------------------------------

test('the crawl reports whether robots.txt was consulted, and how often', async () => {
  const checked = [];
  const result = await crawlSite({
    url: 'https://example.com/',
    maxPages: 2,
    safeFetchImpl: async (url) => htmlResponse(url),
    robots: { check: async (url) => { checked.push(url); return { allowed: true, crawlDelayMs: 0 }; } },
    minDelayMs: 0,
    parseHtmlImpl: () => ({ title: 'Page', description: '', links: [], headings: [], wordCount: 1, text: 'Text' }),
    now: () => Date.now(),
  });

  assert.equal(result.robots.enforced, true);
  assert.equal(result.robots.checked, checked.length);
  assert.ok(result.robots.checked >= 1);

  const text = formatCrawl(result, { admin: false, ssrfGuarded: true });
  assert.match(text, /robots\.txt: проверялся/);
  assert.doesNotMatch(text, /соблюдается/);
});

test('a crawl without a robots policy says so instead of claiming compliance', async () => {
  const result = await crawlSite({
    url: 'https://example.com/',
    maxPages: 1,
    safeFetchImpl: async (url) => htmlResponse(url),
    parseHtmlImpl: () => ({ title: 'Page', description: '', links: [], headings: [], wordCount: 1, text: 'Text' }),
    minDelayMs: 0,
    now: () => Date.now(),
  });
  assert.equal(result.robots.enforced, false);
  const text = formatCrawl(result, { admin: false, ssrfGuarded: true });
  assert.match(text, /robots\.txt: не проверялся/);
  assert.doesNotMatch(text, /соблюдается/);
  // The private-address claim is only made when the real transport is in use.
  const injected = formatCrawl(result, { admin: false, ssrfGuarded: false });
  assert.match(injected, /не проверялись: транспорт подменён/);
});

test('a robots refusal is counted and the page is skipped', async () => {
  const result = await crawlSite({
    url: 'https://example.com/private',
    maxPages: 1,
    safeFetchImpl: async () => { throw new Error('must not be fetched'); },
    robots: { check: async () => ({ allowed: false, reason: 'robots', crawlDelayMs: 0 }) },
    minDelayMs: 0,
    now: () => Date.now(),
  });
  assert.equal(result.pages.length, 0);
  assert.equal(result.robots.denied, 1);
  assert.equal(result.skipped[0].reason, 'robots');
});

test('blocked destinations are counted as such, and the transport error is preserved', async () => {
  const result = await crawlSite({
    url: 'https://example.com/',
    maxPages: 1,
    safeFetchImpl: async () => { throw new WebError(WEB_CODES.BLOCKED_IP, 'Blocked private address.'); },
    minDelayMs: 0,
    now: () => Date.now(),
  });
  assert.equal(result.blockedRequests, 1);
  assert.equal(result.errors[0].code, WEB_CODES.BLOCKED_IP);
  const text = formatCrawl(result, { admin: false, ssrfGuarded: true });
  assert.match(text, /блокируются до подключения; заблокировано попыток: 1/);
});

test('formatCrawl never claims a protection the run did not have', () => {
  const text = formatCrawl(baseResult(), { admin: false, ssrfGuarded: false });
  assert.doesNotMatch(text, /соблюдается/);
  assert.doesNotMatch(text, /блокируются/);
});

// --- cooldown resolution --------------------------------------------------

test('an unset or broken cooldown falls back to the non-zero default', () => {
  for (const value of [undefined, null, '', 'abc', -1, -1000, Number.NaN, Number.POSITIVE_INFINITY, {}]) {
    assert.equal(resolveCooldownMs(value, { defaultMs: DEFAULT_WEB_COOLDOWN_MS }), DEFAULT_WEB_COOLDOWN_MS, `value: ${String(value)}`);
  }
  assert.ok(DEFAULT_WEB_COOLDOWN_MS > 0);
  assert.equal(DEFAULT_WEB_COOLDOWN_MS, 5_000, 'the same default /agent applies to its own command');
  assert.ok(DEFAULT_CRAWL_COOLDOWN_MS > 0);
});

test('only an explicit zero disables a cooldown', () => {
  assert.equal(resolveCooldownMs(0, { defaultMs: 5_000 }), 0);
  assert.equal(resolveCooldownMs('0', { defaultMs: 5_000 }), 0);
  assert.equal(resolveCooldownMs(0, { defaultMs: 5_000, allowZero: false }), 5_000);
  assert.equal(resolveCooldownMs(2500, { defaultMs: 5_000 }), 2500);
  assert.equal(resolveCooldownMs('2500', { defaultMs: 5_000 }), 2500);
});

function fakeInteraction(subcommand = 'parse', userId = 'user-1') {
  const replies = [];
  return {
    user: { id: userId },
    deferred: false,
    replied: false,
    replies,
    options: {
      getSubcommand: () => subcommand,
      getString: () => 'https://example.com/',
      getInteger: () => null,
    },
    memberPermissions: { has: () => false },
    async reply(payload) { this.replied = true; replies.push(payload); return payload; },
    async deferReply() { this.deferred = true; },
    async editReply(payload) { replies.push(payload); return payload; },
  };
}

function tools() {
  return {
    safeFetch: async () => { throw new WebError(WEB_CODES.NETWORK, 'offline in test'); },
    crawlSite: async () => baseResult(),
    userAgent: 'test',
    ssrfGuarded: true,
    decodeBuffer: () => '',
    parseHtml: () => ({ title: '', description: '', links: [], headings: [], wordCount: 0, text: '' }),
    parseFeed: () => ({ items: [] }),
  };
}

test('a command built without a cooldown setting still rate-limits', async () => {
  let clock = 1_000;
  const cooldowns = new CooldownStore({ now: () => clock });
  const command = createWebCommand({ tools: tools(), settings: {}, logger: silent, userCooldowns: cooldowns });
  assert.equal(command.resolvedCooldowns().user, DEFAULT_WEB_COOLDOWN_MS);
  assert.equal(command.resolvedCooldowns().crawl, DEFAULT_CRAWL_COOLDOWN_MS);

  const first = fakeInteraction();
  await command.execute(first);
  assert.ok(first.deferred, 'the first request went through to the fetch');

  clock += 100;
  const second = fakeInteraction();
  await command.execute(second);
  assert.match(second.replies[0].content, /не так быстро/);
  assert.equal(second.deferred, false, 'a rate-limited request does no work');

  clock += DEFAULT_WEB_COOLDOWN_MS;
  const third = fakeInteraction();
  await command.execute(third);
  assert.ok(third.deferred, 'after the window the command works again');
});

test('an invalid cooldown value does not silently disable rate limiting', async () => {
  for (const value of ['abc', -5, Number.POSITIVE_INFINITY]) {
    let clock = 0;
    const cooldowns = new CooldownStore({ now: () => clock });
    const command = createWebCommand({
      tools: tools(),
      settings: { webUserCooldownMs: value },
      logger: silent,
      userCooldowns: cooldowns,
    });
    assert.equal(command.resolvedCooldowns().user, DEFAULT_WEB_COOLDOWN_MS, `value: ${String(value)}`);
    await command.execute(fakeInteraction());
    clock += 10;
    const second = fakeInteraction();
    await command.execute(second);
    assert.match(second.replies[0].content, /не так быстро/, `value: ${String(value)}`);
  }
});

test('an explicitly disabled cooldown stays disabled', async () => {
  const command = createWebCommand({
    tools: tools(),
    settings: { webUserCooldownMs: 0 },
    logger: silent,
    userCooldowns: new CooldownStore({ now: () => 0 }),
  });
  assert.equal(command.resolvedCooldowns().user, 0);
  const first = fakeInteraction();
  const second = fakeInteraction();
  await command.execute(first);
  await command.execute(second);
  assert.ok(first.deferred && second.deferred);
});
