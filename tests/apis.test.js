'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { WEB_CODES, WebError } = require('../src/web/errors');
const { JsonClient, buildUserAgent, parseRetryAfter } = require('../src/apis/httpJson');
const { WikipediaProvider, normalizeLang } = require('../src/apis/wikipedia');
const { OpenMeteoProvider, describeWeather } = require('../src/apis/openMeteo');
const { JikanProvider, isSfwItem } = require('../src/apis/jikan');
const { KitsuProvider, isSfwKitsu } = require('../src/apis/kitsu');
const { FallbackAnimeProvider } = require('../src/apis/anime');
const { DictionaryProvider } = require('../src/apis/dictionary');
const { createWebTools } = require('../src/web');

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

test('buildUserAgent keeps a contact and strips newlines', () => {
  assert.equal(buildUserAgent({}), 'FemBot/1.0');
  assert.equal(
    buildUserAgent({ externalApiUserAgent: 'MyBot/2.0\r\n', externalApiContact: 'me@example.com' }),
    'MyBot/2.0 (+me@example.com)',
  );
});

test('parseRetryAfter handles seconds, dates and defaults', () => {
  assert.equal(parseRetryAfter({ 'retry-after': '3' }), 3000);
  assert.equal(parseRetryAfter({ 'retry-after': '999' }), 60_000);
  assert.equal(parseRetryAfter({}, 1500), 1500);
  const future = new Date(Date.now() + 2000).toUTCString();
  const parsed = parseRetryAfter({ 'retry-after': future });
  assert.ok(parsed >= 0 && parsed <= 60_000);
});

test('JsonClient caches successful responses and retries 429', async () => {
  let now = 1_000;
  let calls = 0;
  const client = new JsonClient({
    now: () => now,
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: 'slow down' }, { status: 429, headers: { 'retry-after': '0' } });
      }
      return jsonResponse({ ok: true });
    },
  });

  const first = await client.getJson('https://api.example.com/data', { retries: 1, ttlMs: 5000 });
  assert.deepEqual(first, { ok: true });
  assert.equal(calls, 2);

  const second = await client.getJson('https://api.example.com/data', { ttlMs: 5000 });
  assert.deepEqual(second, { ok: true });
  assert.equal(calls, 2, 'second call must come from the cache');

  now += 6000;
  await client.getJson('https://api.example.com/data', { ttlMs: 5000 });
  assert.equal(calls, 3, 'expired cache entries are refetched');
});

test('JsonClient maps HTTP, 404, rate-limit and parse errors', async () => {
  const makeClient = (response) => new JsonClient({ fetchImpl: async () => response });

  await assert.rejects(
    makeClient(jsonResponse({}, { status: 404 })).getJson('https://api.example.com/x'),
    (error) => error.code === WEB_CODES.NOT_FOUND,
  );
  await assert.rejects(
    makeClient(jsonResponse({}, { status: 500 })).getJson('https://api.example.com/x'),
    (error) => error.code === WEB_CODES.HTTP && error.status === 500,
  );
  await assert.rejects(
    makeClient({
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('not json'),
    }).getJson('https://api.example.com/x'),
    (error) => error.code === WEB_CODES.PARSE,
  );
  await assert.rejects(
    makeClient(jsonResponse({}, { status: 429, headers: { 'retry-after': '1' } }))
      .getJson('https://api.example.com/x'),
    (error) => error.code === WEB_CODES.RATE_LIMITED && error.retryAfterMs === 1000,
  );
});

test('Wikipedia provider selects the first search hit and returns source metadata', async () => {
  const http = fakeHttp((url) => {
    if (url.includes('list=search')) {
      return {
        query: {
          search: [
            { title: 'Фембой', snippet: 'Описание <b>фембоя</b>' },
            { title: 'Другое', snippet: '...' },
          ],
        },
      };
    }
    return {
      title: 'Фембой',
      description: 'Понятие',
      extract: 'Фембой — это...',
      content_urls: { desktop: { page: 'https://ru.wikipedia.org/wiki/Фембой' } },
      thumbnail: { source: 'https://upload.example/image.png' },
    };
  });

  const provider = new WikipediaProvider({ http });
  const result = await provider.lookup('фембой', 'RU');

  assert.equal(result.title, 'Фембой');
  assert.equal(result.extract, 'Фембой — это...');
  assert.equal(result.lang, 'ru');
  assert.equal(result.license, 'CC BY-SA');
  assert.deepEqual(result.alternatives, ['Другое']);
  assert.ok(http.calls[0].url.includes('ru.wikipedia.org'));
});

test('Wikipedia provider returns null without hits and normalizes unknown languages', async () => {
  const empty = fakeHttp(() => ({ query: { search: [] } }));
  assert.equal(await new WikipediaProvider({ http: empty }).lookup('ничего'), null);
  assert.equal(normalizeLang('xx'), 'ru');
  assert.equal(normalizeLang('EN'), 'en');
});

test('Open-Meteo provider formats current weather and multi-day forecast', async () => {
  const http = fakeHttp((url) => {
    if (url.includes('geocoding-api')) {
      return {
        results: [{
          name: 'Москва',
          country: 'Россия',
          admin1: 'Москва',
          latitude: 55.75,
          longitude: 37.62,
          timezone: 'Europe/Moscow',
        }],
      };
    }
    return {
      timezone: 'Europe/Moscow',
      current_units: {
        temperature_2m: '°C',
        wind_speed_10m: 'km/h',
        precipitation: 'mm',
        relative_humidity_2m: '%',
      },
      current: {
        time: '2026-11-09T12:00',
        temperature_2m: -2.4,
        apparent_temperature: -6.1,
        relative_humidity_2m: 80,
        precipitation: 0,
        weather_code: 71,
        wind_speed_10m: 12,
        wind_direction_10m: 180,
        is_day: 1,
      },
      daily_units: {
        temperature_2m_max: '°C',
        precipitation_probability_max: '%',
      },
      daily: {
        time: ['2026-11-09'],
        weather_code: [71],
        temperature_2m_max: [-1],
        temperature_2m_min: [-5],
        precipitation_probability_max: [60],
      },
    };
  });

  const result = await new OpenMeteoProvider({ http }).lookup('Москва', 1);
  assert.equal(result.place.name, 'Москва');
  assert.equal(result.current.description, 'Небольшой снег');
  assert.equal(result.current.temperature, -2.4);
  assert.equal(result.daily[0].description, 'Небольшой снег');
  assert.equal(result.daily[0].precipitationProbability, 60);
  assert.equal(describeWeather(999), 'Неизвестные условия');
});

test('Jikan provider filters explicit ratings and genres', async () => {
  const http = fakeHttp(() => ({
    data: [
      {
        mal_id: 1,
        title: 'Safe Show',
        title_english: 'Safe Show',
        rating: 'PG-13',
        genres: [{ name: 'Comedy' }],
        score: 8.1,
        episodes: 12,
        year: 2020,
        status: 'Finished Airing',
        type: 'TV',
        url: 'https://myanimelist.net/anime/1',
      },
      {
        mal_id: 2,
        title: 'Explicit Show',
        rating: 'Rx',
        genres: [{ name: 'Hentai' }],
      },
      {
        mal_id: 3,
        title: 'Ecchi Show',
        rating: 'PG-13',
        genres: [{ name: 'Ecchi' }],
      },
    ],
  }));

  const items = await new JikanProvider({ http }).search('show', 'anime');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Safe Show');
  assert.equal(items[0].score, 8.1);
  assert.equal(isSfwItem({ rating: 'G', genres: [] }), true);
  assert.equal(isSfwItem({ nsfw: true }), false);
});

test('Dictionary provider maps meanings and handles unknown words', async () => {  const http = fakeHttp(() => [{
    word: 'serendipity',
    phonetic: '/ˌserənˈdɪpɪti/',
    origin: 'English',
    meanings: [{
      partOfSpeech: 'noun',
      definitions: [{
        definition: 'The occurrence of happy accidents.',
        example: 'A moment of serendipity.',
      }],
    }],
  }]);

  const result = await new DictionaryProvider({ http }).define('Serendipity');
  assert.equal(result.word, 'serendipity');
  assert.equal(result.phonetic, '/ˌserənˈdɪpɪti/');
  assert.equal(result.meanings[0].partOfSpeech, 'noun');
  assert.equal(result.meanings[0].definitions[0].definition, 'The occurrence of happy accidents.');

  await assert.rejects(
    new DictionaryProvider({ http }).define('два слова'),
    (error) => error.code === WEB_CODES.INVALID_INPUT,
  );

  const missing = new DictionaryProvider({
    http: fakeHttp(() => { throw new WebError(WEB_CODES.NOT_FOUND, 'missing'); }),
  });
  assert.equal(await missing.define('unknownword'), null);
});

test('Kitsu provider maps JSON:API results and rejects R/R18 ratings', async () => {
  const http = fakeHttp(() => ({
    data: [
      {
        id: '46474',
        attributes: {
          canonicalTitle: 'Sousou no Frieren',
          titles: { en: 'Frieren: Beyond Journey’s End' },
          ageRating: 'PG',
          ageRatingGuide: 'Teens 13 or Older',
          averageRating: '88.86',
          episodeCount: 28,
          status: 'finished',
          startDate: '2023-09-29',
          synopsis: 'After the party of heroes defeated the Demon King...',
          slug: 'sousou-no-frieren',
          posterImage: { medium: 'https://media.kitsu.io/anime/poster.png' },
        },
      },
      {
        id: '1',
        attributes: { canonicalTitle: 'Adult Show', ageRating: 'R18', slug: 'adult-show' },
      },
      {
        id: '2',
        attributes: { canonicalTitle: 'Ecchi Show', ageRating: 'PG', slug: 'ecchi-show' },
      },
    ],
  }));

  const items = await new KitsuProvider({ http }).search('Frieren', 'anime');
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Sousou no Frieren');
  assert.equal(items[0].titleEnglish, 'Frieren: Beyond Journey’s End');
  assert.equal(items[0].score, 8.9);
  assert.equal(items[0].status, 'Завершено');
  assert.equal(items[0].source, 'Kitsu');
  assert.equal(items[0].url, 'https://kitsu.io/anime/sousou-no-frieren');

  assert.equal(isSfwKitsu({ attributes: { ageRating: 'G' } }), true);
  assert.equal(isSfwKitsu({ attributes: { ageRating: 'R' } }), false);
  assert.equal(isSfwKitsu({ attributes: { ageRating: 'PG', slug: 'hentai-show' } }), false);
});

test('fallback anime provider uses the next source and preserves invalid input', async () => {
  const networkError = new WebError(WEB_CODES.NETWORK, 'blocked');
  let now = 1000;
  let firstCalls = 0;
  const first = {
    search: async () => {
      firstCalls += 1;
      throw networkError;
    },
  };
  const second = {
    search: async () => [{ title: 'Safe Show', source: 'Kitsu' }],
  };

  const provider = new FallbackAnimeProvider([first, second], {
    now: () => now,
    failureTtlMs: 60_000,
  });
  const items = await provider.search('show', 'anime');
  assert.equal(items[0].title, 'Safe Show');
  assert.equal(firstCalls, 1);

  await provider.search('show', 'anime');
  assert.equal(firstCalls, 1, 'a failed provider is skipped during its cooldown');

  const emptySecond = { search: async () => [] };
  const thrower = { search: async () => { throw networkError; } };
  const emptyResult = await new FallbackAnimeProvider([thrower, emptySecond], {
    now: () => now,
    failureTtlMs: 60_000,
  }).search('show', 'anime');
  assert.deepEqual(emptyResult, [], 'an empty successful source is not reported as an error');

  now += 61_000;
  await provider.search('show', 'anime');
  assert.equal(firstCalls, 2, 'the provider is retried after the cooldown');

  const invalid = {
    search: async () => { throw new WebError(WEB_CODES.INVALID_INPUT, 'too short'); },
  };
  await assert.rejects(
    new FallbackAnimeProvider([invalid, second]).search('x', 'anime'),
    (error) => error.code === WEB_CODES.INVALID_INPUT,
  );

  await assert.rejects(
    new FallbackAnimeProvider([first, first]).search('show', 'anime'),
    (error) => error.code === WEB_CODES.NETWORK,
  );
});

test('createWebTools wires providers, a shared user agent and the crawler', async () => {
  const calls = [];
  const tools = createWebTools({
    settings: {
      webFetchTimeoutMs: 2000,
      webFetchMaxBytes: 100_000,
      externalApiUserAgent: 'TestBot/1.0',
      externalApiContact: 'test@example.com',
    },
    fetchImpl: async (url) => {
      calls.push(url);
      if (url.endsWith('/robots.txt')) {
        return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('') };
      }
      return {
        status: 200,
        headers: { 'content-type': 'text/html' },
        body: Buffer.from('<html><head><title>Главная</title></head><body><a href="/a">A</a></body></html>'),
        url,
      };
    },
  });

  assert.ok(tools.safeFetch);
  assert.ok(tools.crawlSite);
  assert.ok(tools.providers.wikipedia);
  assert.ok(tools.providers.openMeteo);
  assert.ok(tools.providers.jikan);
  assert.ok(tools.providers.anime);
  assert.ok(tools.providers.dictionary);
  assert.equal(tools.userAgent, 'TestBot/1.0 (+test@example.com)');

  const result = await tools.crawlSite({
    url: 'https://example.com/',
    maxDepth: 1,
    maxPages: 1,
    timeoutMs: 5000,
    minDelayMs: 0,
  });

  assert.equal(result.pages.length, 1);
  assert.equal(result.truncated, true);
  assert.ok(calls.some((url) => url === 'https://example.com/robots.txt'));
});
