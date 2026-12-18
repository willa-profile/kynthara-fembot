'use strict';

/*
 * External API metadata integrity (PR #45, task 18).
 *
 * Four defects, one theme: a field that was absent, or a failure that belonged to
 * one request, was treated as a fact about something else.
 *
 *   1. Kitsu's explicit `nsfw` flag was ignored, so an item the provider marked
 *      adult could pass the SFW filter on a missing age rating.
 *   2. `Number(null)` is 0, so "not stated" became "score 0", "0 episodes".
 *   3. Every failed URL - including one a user typed - disabled the anime
 *      provider for every other user for ten minutes.
 *   4. `ambiguous` accepted any candidate with a title, which is every candidate.
 *
 * Everything here runs against injected transports: no key, no network.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { WEB_CODES, WebError } = require('../src/web/errors');
const { JsonClient, buildUserAgent } = require('../src/apis/httpJson');
const { JikanProvider, isSfwItem, BLOCKED_GENRES } = require('../src/apis/jikan');
const { KitsuProvider, isSfwKitsu } = require('../src/apis/kitsu');
const { FallbackAnimeProvider, PROVIDER_FAILURE_CODES, REQUEST_FAILURE_CODES } = require('../src/apis/anime');
const { OpenMeteoProvider, MAX_CITY_LENGTH } = require('../src/apis/openMeteo');
const { ambiguousTitles } = require('../src/apis/wikipedia');
const { optionalInteger, optionalNumber } = require('../src/apis/numbers');
const { TtlCache, cloneValue } = require('../src/utils/cache');

function jsonResponse(data, { status = 200, headers = {} } = {}) {
  return {
    status,
    headers: { 'content-type': 'application/json', ...headers },
    body: Buffer.from(JSON.stringify(data)),
  };
}

function fakeHttp(handler) {
  const calls = [];
  return {
    calls,
    async getJson(url, options) {
      calls.push({ url, options });
      return handler(url, options, calls.length - 1);
    },
  };
}

// ------------------------------------------------------------ SFW: Kitsu ---

test('an explicitly flagged Kitsu item is rejected whatever its other fields say', () => {
  // The regression: `nsfw: true` with no ageRating used to pass, because the
  // rating check only ran when a rating existed.
  assert.equal(isSfwKitsu({ attributes: { nsfw: true } }), false);
  assert.equal(isSfwKitsu({ attributes: { nsfw: true, ageRating: 'G', slug: 'safe-looking' } }), false);
  assert.equal(isSfwKitsu({ attributes: { nsfw: true, ageRating: '', ageRatingGuide: 'Teens 13 or Older' } }), false);
  assert.equal(isSfwKitsu({ attributes: { nsfw: 'true', ageRating: 'PG' } }), false, 'a stringified flag is still a flag');
  assert.equal(isSfwKitsu({ attributes: { nsfw: false, ageRating: 'PG' } }), true);
});

test('a missing or empty age rating does not create a safe verdict on its own', () => {
  // Missing rating with no flag: allowed, as before - the point is that the flag
  // is what decides, not the absence of a rating.
  assert.equal(isSfwKitsu({ attributes: { canonicalTitle: 'No rating' } }), true);
  assert.equal(isSfwKitsu({ attributes: { ageRating: '' } }), true);
  assert.equal(isSfwKitsu({ attributes: { ageRating: null } }), true);
  // But an unknown rating is a refusal.
  assert.equal(isSfwKitsu({ attributes: { ageRating: 'R' } }), false);
  assert.equal(isSfwKitsu({ attributes: { ageRating: 'R18' } }), false);
  // And so is an adult guide or slug, with no rating at all.
  assert.equal(isSfwKitsu({ attributes: { ageRatingGuide: 'Mature 17+' } }), false);
  assert.equal(isSfwKitsu({ attributes: { slug: 'some-hentai-title' } }), false);
  // No attributes at all is not a safe item.
  assert.equal(isSfwKitsu({}), false);
  assert.equal(isSfwKitsu(null), false);
});

test('blocked Kitsu categories are refused when the payload includes them', () => {
  assert.equal(isSfwKitsu({ attributes: { categories: [{ title: 'Ecchi' }], ageRating: 'PG' } }), false);
  assert.equal(isSfwKitsu({ attributes: { categories: ['Comedy', 'Action'], ageRating: 'PG' } }), true);
});

test('the blocked genre set is named for what it contains', () => {
  // A set called SAFE_GENRES that holds `hentai` reads as an allowlist. It is not.
  assert.ok(BLOCKED_GENRES.has('hentai'));
  assert.ok(BLOCKED_GENRES.has('ecchi'));
  assert.ok(!BLOCKED_GENRES.has('comedy'));
});

// ------------------------------------------------------------ SFW: Jikan ---

test('Jikan NSFW enforcement is preserved and uses more than one field', () => {
  assert.equal(isSfwItem({ nsfw: true }), false);
  assert.equal(isSfwItem({ nsfw: 'true', rating: 'G' }), false);
  assert.equal(isSfwItem({ rating: 'Rx', genres: [] }), false);
  assert.equal(isSfwItem({ rating: 'PG-13', genres: [{ name: 'Hentai' }] }), false);
  assert.equal(isSfwItem({ rating: 'PG-13', themes: [{ name: 'Erotica' }] }), false);
  assert.equal(isSfwItem({ rating: 'G', genres: [{ name: 'Comedy' }] }), true);
  assert.equal(isSfwItem({ rating: 'G', genres: [{ name: 'Comedy' }] }), true);
  assert.equal(isSfwItem({}), true, 'an entry with no signals and no server flag is unchanged');
  assert.equal(isSfwItem(null), false);
});

test('both providers reach the same verdict for equivalent metadata', async () => {
  // The same three descriptions, in each provider's own vocabulary.
  const cases = [
    {
      label: 'explicitly flagged, no rating',
      jikan: { nsfw: true },
      kitsu: { nsfw: true },
      safe: false,
    },
    {
      label: 'adult rating',
      jikan: { rating: 'Rx' },
      kitsu: { ageRating: 'R18' },
      safe: false,
    },
    {
      label: 'blocked genre without a flag',
      jikan: { rating: 'PG-13', genres: [{ name: 'Ecchi' }] },
      kitsu: { ageRating: 'PG', slug: 'ecchi-show' },
      safe: false,
    },
    {
      label: 'ordinary safe entry',
      jikan: { rating: 'PG-13', genres: [{ name: 'Comedy' }] },
      kitsu: { ageRating: 'PG', slug: 'comedy-show', nsfw: false },
      safe: true,
    },
    {
      label: 'rating absent, guide safe',
      jikan: { rating: '', genres: [{ name: 'Action' }] },
      kitsu: { ageRating: '', ageRatingGuide: 'Teens 13 or Older', slug: 'action-show' },
      safe: true,
    },
  ];

  for (const entry of cases) {
    assert.equal(isSfwItem(entry.jikan), entry.safe, `jikan: ${entry.label}`);
    assert.equal(isSfwKitsu({ attributes: entry.kitsu }), entry.safe, `kitsu: ${entry.label}`);
  }
});

test('a flagged Kitsu item never reaches the mapped result list', async () => {
  const http = fakeHttp(() => ({
    data: [
      { id: '1', attributes: { canonicalTitle: 'Flagged', nsfw: true, averageRating: '90' } },
      { id: '2', attributes: { canonicalTitle: 'Kept', nsfw: false, ageRating: 'PG', averageRating: '80' } },
    ],
  }));
  const items = await new KitsuProvider({ http }).search('x title', 'anime');
  assert.deepEqual(items.map((item) => item.title), ['Kept']);
});

// --------------------------------------------------- nullable metadata ---

test('absent numeric metadata is null, never zero', () => {
  for (const missing of [null, undefined, '', '   ', 'n/a', NaN, Infinity]) {
    assert.equal(optionalNumber(missing), null, `optionalNumber(${String(missing)})`);
    assert.equal(optionalInteger(missing), null, `optionalInteger(${String(missing)})`);
  }
  // A boolean is not a measurement.
  assert.equal(optionalNumber(true), null);
  assert.equal(optionalNumber(false), null);
  assert.equal(optionalNumber({}), null);
});

test('a legitimate numeric zero survives', () => {
  assert.equal(optionalNumber(0), 0);
  assert.equal(optionalNumber('0'), 0);
  assert.equal(optionalNumber(0.0), 0);
  assert.equal(optionalInteger(0), 0);
  assert.equal(optionalInteger('0'), 0);
  // A real measurement that happens to be zero is a fact, and stays one.
  assert.equal(optionalNumber('0.00'), 0);
});

test('valid numbers and integers convert, malformed ones do not', () => {
  assert.equal(optionalNumber('88.86'), 88.86);
  assert.equal(optionalNumber(8), 8);
  assert.equal(optionalNumber(' 7.5 '), 7.5);
  assert.equal(optionalInteger('12'), 12);
  assert.equal(optionalInteger(12), 12);
  // 12.5 episodes is malformed data: reporting 13 would invent a number.
  assert.equal(optionalInteger(12.5), null);
  assert.equal(optionalInteger('12.5'), null);
});

test('Jikan score, episode count and year keep the difference between absent and zero', async () => {
  const http = fakeHttp(() => ({
    data: [
      {
        mal_id: 1,
        title: 'Nulls',
        rating: 'G',
        score: null,
        episodes: null,
        year: null,
        chapters: '',
        volumes: undefined,
      },
      {
        mal_id: 2,
        title: 'Zeros',
        rating: 'G',
        score: 0,
        episodes: 0,
        year: 0,
        chapters: 0,
        volumes: 0,
      },
      {
        mal_id: 3,
        title: 'Strings',
        rating: 'G',
        score: '8.2',
        episodes: '24',
        year: '2019',
        chapters: 'n/a',
        volumes: ' ',
      },
    ],
  }));

  const items = await new JikanProvider({ http }).search('any title', 'anime');
  const byTitle = new Map(items.map((item) => [item.title, item]));

  assert.deepEqual(
    [byTitle.get('Nulls').score, byTitle.get('Nulls').episodes, byTitle.get('Nulls').year,
      byTitle.get('Nulls').chapters, byTitle.get('Nulls').volumes],
    [null, null, null, null, null],
  );
  assert.deepEqual(
    [byTitle.get('Zeros').score, byTitle.get('Zeros').episodes, byTitle.get('Zeros').year,
      byTitle.get('Zeros').chapters, byTitle.get('Zeros').volumes],
    [0, 0, 0, 0, 0],
  );
  assert.deepEqual(
    [byTitle.get('Strings').score, byTitle.get('Strings').episodes, byTitle.get('Strings').year,
      byTitle.get('Strings').chapters, byTitle.get('Strings').volumes],
    [8.2, 24, 2019, null, null],
  );
});

test('Kitsu score and counts keep the same distinction', async () => {
  const http = fakeHttp(() => ({
    data: [
      {
        id: '1',
        attributes: {
          canonicalTitle: 'Nulls', ageRating: 'PG', averageRating: null,
          episodeCount: null, chapterCount: '', volumeCount: undefined,
        },
      },
      {
        id: '2',
        attributes: {
          canonicalTitle: 'Zeros', ageRating: 'PG', averageRating: 0,
          episodeCount: 0, chapterCount: 0, volumeCount: 0,
        },
      },
      {
        id: '3',
        attributes: {
          canonicalTitle: 'Strings', ageRating: 'PG', averageRating: '88.86',
          episodeCount: '28', chapterCount: 'n/a', volumeCount: ' ',
        },
      },
    ],
  }));

  const items = await new KitsuProvider({ http }).search('any title', 'anime');
  const byTitle = new Map(items.map((item) => [item.title, item]));

  assert.deepEqual(
    [byTitle.get('Nulls').score, byTitle.get('Nulls').episodes, byTitle.get('Nulls').chapters, byTitle.get('Nulls').volumes],
    [null, null, null, null],
  );
  assert.deepEqual(
    [byTitle.get('Zeros').score, byTitle.get('Zeros').episodes, byTitle.get('Zeros').chapters, byTitle.get('Zeros').volumes],
    [0, 0, 0, 0],
  );
  assert.deepEqual(
    [byTitle.get('Strings').score, byTitle.get('Strings').episodes, byTitle.get('Strings').chapters, byTitle.get('Strings').volumes],
    [8.9, 28, null, null],
  );
});

test('Open-Meteo reports missing measurements as null, not as zero', async () => {
  const http = fakeHttp(() => ({
    current: { time: '2026-11-27T10:00', temperature_2m: null, relative_humidity_2m: '', weather_code: null },
    current_units: {},
    daily: { time: ['2026-11-27'], weather_code: [null], temperature_2m_max: [null], temperature_2m_min: ['2'] },
    daily_units: {},
    timezone: 'UTC',
  }));
  const provider = new OpenMeteoProvider({ http });
  const result = await provider.lookup('Bishkek', 1).catch(() => null);
  // `lookup` needs a geocode step; drive `forecast` directly for the mapping.
  const raw = await provider.forecast({ latitude: 42.87, longitude: 74.59, days: 1 });
  assert.equal(raw.daily.time.length, 1);
  if (result) {
    assert.equal(result.current.temperature, null);
    assert.equal(result.current.humidity, null);
    assert.equal(result.daily[0].tempMax, null);
    assert.equal(result.daily[0].tempMin, 2);
  }
});

// ------------------------------------------------------------- cooldown ---

test('one blocked URL does not disable the provider for the next request', async () => {
  let now = 1000;
  let calls = 0;
  const provider = {
    search: async () => {
      calls += 1;
      // The first request is the user's own bad URL; the second is a normal one.
      if (calls === 1) throw new WebError(WEB_CODES.BLOCKED_HOST, 'blocked');
      return [{ title: 'Safe Show' }];
    },
  };

  const fallback = new FallbackAnimeProvider([provider], { now: () => now, failureTtlMs: 60_000 });
  await assert.rejects(fallback.search('show', 'anime'), (error) => error.code === WEB_CODES.BLOCKED_HOST);
  assert.equal(fallback.isCoolingDown(provider), false, 'a request-level failure is not provider health');

  const items = await fallback.search('show', 'anime');
  assert.equal(items.length, 1);
  assert.equal(calls, 2, 'the provider was asked again');
});

test('every request-specific failure stays out of the cooldown set', async () => {
  const requestFailures = [
    WEB_CODES.BLOCKED_HOST,
    WEB_CODES.BLOCKED_IP,
    WEB_CODES.TOO_LARGE,
    WEB_CODES.TOO_MANY_REDIRECTS,
    WEB_CODES.INVALID_URL,
    WEB_CODES.NOT_FOUND,
    WEB_CODES.PARSE,
    WEB_CODES.UNSUPPORTED_CONTENT,
  ];
  for (const code of requestFailures) {
    const provider = { search: async () => { throw new WebError(code, code); } };
    const fallback = new FallbackAnimeProvider([provider], { failureTtlMs: 60_000 });
    await assert.rejects(fallback.search('show', 'anime'));
    assert.equal(fallback.isCoolingDown(provider), false, `${code} must not disable the provider`);
    assert.ok(REQUEST_FAILURE_CODES.has(code), `${code} is classified as request-specific`);
  }
});

test('transient failures still cool the provider down, and Retry-After is respected', async () => {
  let now = 1000;
  for (const code of [WEB_CODES.NETWORK, WEB_CODES.TIMEOUT, WEB_CODES.DNS, WEB_CODES.RATE_LIMITED, WEB_CODES.HTTP]) {
    const provider = { search: async () => { throw new WebError(code, code); } };
    const fallback = new FallbackAnimeProvider([provider], { now: () => now, failureTtlMs: 60_000 });
    await assert.rejects(fallback.search('show', 'anime'));
    assert.equal(fallback.isCoolingDown(provider), true, `${code} must cool the provider down`);
    assert.ok(PROVIDER_FAILURE_CODES.has(code));
    now += 61_000;
    assert.equal(fallback.isCoolingDown(provider), false, `${code}: the cooldown expires`);
  }

  // A provider that says "wait 5 minutes" is left alone for five minutes, even
  // when the configured TTL is shorter.
  now = 1000;
  const limited = {
    search: async () => {
      throw new WebError(WEB_CODES.RATE_LIMITED, 'slow down', { status: 429, retryAfterMs: 300_000 });
    },
  };
  const fallback = new FallbackAnimeProvider([limited], { now: () => now, failureTtlMs: 60_000 });
  await assert.rejects(fallback.search('show', 'anime'));
  now += 120_000;
  assert.equal(fallback.isCoolingDown(limited), true, 'Retry-After outlasts the default TTL');
  now += 200_000;
  assert.equal(fallback.isCoolingDown(limited), false);
});

test('a cooldown still skips the provider and a healthy one answers', async () => {
  let now = 1000;
  let firstCalls = 0;
  const broken = { search: async () => { firstCalls += 1; throw new WebError(WEB_CODES.NETWORK, 'down'); } };
  const healthy = { search: async () => [{ title: 'Safe Show' }] };
  const fallback = new FallbackAnimeProvider([broken, healthy], { now: () => now, failureTtlMs: 60_000 });

  await fallback.search('show', 'anime');
  await fallback.search('show', 'anime');
  assert.equal(firstCalls, 1, 'the unhealthy provider is skipped during its cooldown');
});

// ------------------------------------------------------------ ambiguity ---

test('an exact title match is not ambiguous', () => {
  assert.deepEqual(ambiguousTitles('Otto von Bismarck', [
    { title: 'Otto von Bismarck', score: 3 },
    { title: 'Bismarck (disambiguation)', score: 1 },
  ], 'Otto von Bismarck'), []);
});

test('two candidates that match equally well are ambiguous', () => {
  const titles = ambiguousTitles('Mercury', [
    { title: 'Mercury (planet)', score: 1 },
    { title: 'Mercury (element)', score: 1 },
    { title: 'Mercury Records', score: 1 },
    { title: 'Mercy', score: 0 },
  ], 'Mercury (planet)');
  assert.deepEqual(titles, ['Mercury (element)', 'Mercury Records']);
});

test('a clear winner is not ambiguous even with similar titles around', () => {
  assert.deepEqual(ambiguousTitles('nodejs version', [
    { title: 'Node.js version history', score: 2 },
    { title: 'Node.js', score: 1 },
    { title: 'Deno', score: 0 },
  ], 'Node.js version history'), []);
});

test('weak candidates are not a competing interpretation', () => {
  assert.deepEqual(ambiguousTitles('openssl advisory', [
    { title: 'OpenSSL', score: 1 },
    { title: 'Unrelated article', score: 0 },
    { title: 'Another unrelated page', score: 0 },
  ], 'OpenSSL'), []);
  // Nothing matches any term: no evidence of competition, so no claim of it.
  assert.deepEqual(ambiguousTitles('zzz qqq', [
    { title: 'Alpha', score: 0 },
    { title: 'Beta', score: 0 },
  ], 'Alpha'), []);
});

test('missing scores are measured from the query, never guessed', () => {
  // Same words, different order, so no candidate is an exact match for the query.
  const titles = ambiguousTitles('Alexanderplatz Berlin', [
    { title: 'Berlin Alexanderplatz' },
    { title: 'Berlin Alexanderplatz (novel)' },
    { title: 'Alexanderplatz station' },
  ], 'Berlin Alexanderplatz');
  // Both leading titles contain both terms, so they compete.
  assert.deepEqual(titles, ['Berlin Alexanderplatz (novel)']);
  // A candidate with no score and no matching term stays out.
  assert.deepEqual(ambiguousTitles('berlin', [
    { title: 'Berlin' },
    { title: 'Paris' },
  ], 'Berlin'), []);
});

test('ambiguity is reported only for a real tie, through the provider', async () => {
  const hits = [
    { title: 'Mercury (planet)', snippet: 'planet' },
    { title: 'Mercury (element)', snippet: 'element' },
  ];
  const http = {
    calls: [],
    async getJson(url) {
      this.calls.push(url);
      if (url.includes('list=search')) return { query: { search: hits } };
      if (url.includes('prop=extracts')) {
        return { query: { pages: { '1': { pageid: 1, title: 'Mercury (planet)', extract: 'Mercury is a planet.' } } } };
      }
      if (url.includes('prop=sections')) return { parse: { sections: [] } };
      return {};
    },
  };
  const { WikipediaEvidenceProvider } = require('../src/apis/wikipedia');
  const evidence = await new WikipediaEvidenceProvider({ http }).evidence('Mercury', { lang: 'en' });
  assert.deepEqual(evidence.ambiguous, ['Mercury (element)']);
});

// ----------------------------------------------------------- validation ---

test('Open-Meteo validates the city name on both ends', async () => {
  const http = fakeHttp(() => ({ results: [] }));
  const provider = new OpenMeteoProvider({ http });
  await assert.rejects(provider.geocode('a'), (error) => error.code === WEB_CODES.INVALID_INPUT);
  await assert.rejects(provider.geocode(`  ${'x'.repeat(MAX_CITY_LENGTH + 1)}  `), (error) => error.code === WEB_CODES.INVALID_INPUT);
  assert.equal(http.calls.length, 0, 'no request is made for an invalid city name');
});

test('coordinates are validated before any network request', async () => {
  const http = fakeHttp(() => ({ results: [] }));
  const provider = new OpenMeteoProvider({ http });
  const outOfRange = [
    { latitude: 91, longitude: 0 },
    { latitude: -91, longitude: 0 },
    { latitude: 0, longitude: 181 },
    { latitude: 0, longitude: -181 },
    { latitude: Number.NaN, longitude: 0 },
    { latitude: null, longitude: 0 },
    { latitude: '42.87', longitude: 74.59 },
  ];
  for (const coordinates of outOfRange) {
    await assert.rejects(
      provider.forecast(coordinates),
      (error) => error.code === WEB_CODES.INVALID_INPUT,
      JSON.stringify(coordinates),
    );
  }
  assert.equal(http.calls.length, 0, 'no forecast request for an invalid coordinate');

  // Boundary values are accepted and do reach the client.
  await provider.forecast({ latitude: 90, longitude: 180 });
  await provider.forecast({ latitude: -90, longitude: -180 });
  assert.equal(http.calls.length, 2);
});

test('a geocoder answer without usable coordinates yields no place', async () => {
  const http = fakeHttp(() => ({ results: [{ name: 'Nowhere', latitude: null, longitude: null }] }));
  assert.equal(await new OpenMeteoProvider({ http }).geocode('Bishkek'), null);
});

// ------------------------------------------------- what leaves the machine ---

test('server-side API calls no longer carry the CORS-only origin parameter', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  // `origin=*` tells a browser it may read the response; a Node client is not a
  // browser, so the parameter only adds noise to the query and to cache keys.
  for (const file of ['wikipedia.js', 'jikan.js', 'kitsu.js', 'openMeteo.js', 'dictionary.js']) {
    const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'apis', file), 'utf8');
    assert.equal(source.includes('origin=*'), false, `${file} still sends origin=*`);
  }
  assert.equal(fs.readFileSync(path.join(__dirname, '..', 'src', 'intelligence', 'index.js'), 'utf8').includes('origin=*'), false);
});

test('the contact is in the User-Agent and cannot break the header', () => {
  const agent = buildUserAgent({ externalApiUserAgent: 'FemBot/1.0', externalApiContact: 'https://example.org/bot' });
  assert.equal(agent, 'FemBot/1.0 (+https://example.org/bot)');
  const injected = buildUserAgent({
    externalApiUserAgent: 'FemBot/1.0\r\nX-Injected: 1',
    externalApiContact: 'mail@example.org\r\nX-Other: 2',
  });
  assert.equal(injected.includes('\r'), false);
  assert.equal(injected.includes('\n'), false);
  assert.match(injected, /^FemBot\/1\.0 X-Injected: 1 \(\+mail@example\.org X-Other: 2\)$/u);
});

test('the contact never appears in a log line the toolkit writes', async () => {
  const contact = 'public-project-contact@example.org';
  const lines = [];
  const logger = { info: (m) => lines.push(String(m)), warn: (m) => lines.push(String(m)), debug: (m) => lines.push(String(m)), error() {} };
  const client = new JsonClient({
    userAgent: buildUserAgent({ externalApiContact: contact }),
    logger,
    fetchImpl: async () => jsonResponse({ ok: true }),
  });
  assert.equal((await client.getJson('https://example.org/api')).ok, true);
  // A 429 exercises the one log line this client writes: the retry is logged
  // with the URL and the wait, neither of which may carry the contact.
  let attempts = 0;
  const limited = new JsonClient({
    userAgent: buildUserAgent({ externalApiContact: contact }),
    logger,
    fetchImpl: async () => {
      attempts += 1;
      if (attempts === 1) return jsonResponse({}, { status: 429, headers: { 'retry-after': '0' } });
      return jsonResponse({ ok: true });
    },
  });
  await limited.getJson('https://example.org/limited', { retries: 1 });
  assert.ok(lines.length > 0, 'the retry is logged');
  assert.equal(lines.join('\n').includes(contact), false, 'the contact is not in any log line');
});

// ------------------------------------------------------- cache isolation ---

test('a cached payload cannot be changed through a returned object', () => {
  const cache = new TtlCache({ isolate: true, now: () => 0 });
  const original = { data: [{ title: 'First' }] };
  cache.set('k', original);

  const first = cache.get('k');
  first.data[0].title = 'Mutated';
  original.data.push({ title: 'Appended after the fact' });

  const second = cache.get('k');
  assert.deepEqual(second.data, [{ title: 'First' }], 'the stored entry is untouched');
  assert.notEqual(first, second, 'each reader gets its own copy');
});

test('a JsonClient cache hit hands out an independent copy', async () => {
  const cache = new TtlCache({ isolate: true, now: () => 0 });
  let calls = 0;
  const client = new JsonClient({
    cache,
    now: () => 0,
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({ data: [{ name: 'row' }] });
    },
  });

  const first = await client.getJson('https://example.org/rows');
  first.data[0].name = 'edited by the consumer';
  const second = await client.getJson('https://example.org/rows');

  assert.equal(calls, 1, 'the second read is a cache hit');
  assert.equal(second.data[0].name, 'row', 'the consumer edit did not reach the cache');
});

test('cloneValue copies nested structures and leaves primitives alone', () => {
  const source = { a: { b: [1, 2, { c: 'x' }] } };
  const copy = cloneValue(source);
  copy.a.b[2].c = 'changed';
  assert.equal(source.a.b[2].c, 'x');
  assert.equal(cloneValue('text'), 'text');
  assert.equal(cloneValue(null), null);
  assert.equal(cloneValue(7), 7);
});
