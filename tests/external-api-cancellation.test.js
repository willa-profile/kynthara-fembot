'use strict';

/*
 * Cancellation and the request budget, end to end.
 *
 * The bug this pins down: `signal` was accepted at the top of the retrieval and
 * dropped immediately. Page extraction never passed it to the fetcher, `safeFetch`
 * had no idea what a signal was, the Wikipedia calls ignored it, and the retry
 * wait after `Retry-After` was a bare `setTimeout` that could keep a cancelled
 * turn alive for a minute and then send one more request. The documented "three
 * requests per hit" was never enforced by anything.
 *
 * Every case here checks two things: the cancelled work stops, and nothing keeps
 * consuming resources afterwards (no request, no timer, no listener).
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');

const { WEB_CODES, WebError } = require('../src/web/errors');
const { safeFetch } = require('../src/web/safeFetch');
const { JsonClient, delay } = require('../src/apis/httpJson');
const { WikipediaEvidenceProvider } = require('../src/apis/wikipedia');
const { JikanProvider } = require('../src/apis/jikan');
const { KitsuProvider } = require('../src/apis/kitsu');
const { OpenMeteoProvider } = require('../src/apis/openMeteo');
const { FallbackAnimeProvider } = require('../src/apis/anime');
const { extractPage } = require('../src/intelligence/pageExtractor');
const { createWebIntelligence } = require('../src/intelligence');
const { searchChain } = require('../src/intelligence/searchProviders');

const silent = { info() {}, warn() {}, debug() {}, error() {} };

function settings(overrides = {}) {
  return {
    webIntelEnabled: true,
    webIntelMode: 'auto',
    webIntelMaxResults: 4,
    webIntelMaxPages: 3,
    webIntelTimeoutMs: 8000,
    webIntelMaxChars: 1800,
    webIntelCacheTtlMs: 600_000,
    webIntelSearxUrl: '',
    ...overrides,
  };
}

function htmlResponse(body, { status = 200 } = {}) {
  return { status, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Buffer.from(body) };
}

function jsonResponse(payload, { status = 200, headers = {} } = {}) {
  return { status, headers: { 'content-type': 'application/json', ...headers }, body: Buffer.from(JSON.stringify(payload)) };
}

const PAGE = '<html><head><title>A</title></head><body><article><p>Enough text to be considered a page worth reading, with a full sentence of ordinary prose in it.</p></article></body></html>';

/** A transport that records every call and can be told to hang or fail. */
function fakeFetch(handler = null) {
  const calls = [];
  const impl = async (url, options = {}) => {
    calls.push({ url, options });
    if (options.signal?.aborted) throw new WebError(WEB_CODES.ABORTED, 'cancelled');
    if (handler) return handler(url, options, calls.length - 1);
    return htmlResponse(PAGE);
  };
  impl.calls = calls;
  return impl;
}

// ------------------------------------------------------------- the socket ---

function fakeTransport(handler) {
  const calls = [];
  const requestImpl = (options, callback) => {
    calls.push(options);
    const request = new EventEmitter();
    let destroyed = false;
    request.destroy = () => { destroyed = true; };
    request.end = () => {
      setImmediate(() => {
        if (destroyed) return;
        const result = handler(options, calls.length - 1);
        if (!result || result === 'hang') return;
        const response = new EventEmitter();
        response.statusCode = result.status ?? 200;
        response.headers = result.headers ?? {};
        response.resume = () => {};
        response.destroy = () => { destroyed = true; };
        callback(response);
        setImmediate(() => {
          if (destroyed) return;
          for (const chunk of result.chunks ?? []) response.emit('data', Buffer.from(chunk));
          response.emit('end');
        });
      });
    };
    return request;
  };
  return { calls, requestImpl };
}

const publicResolver = async () => ({ address: '93.184.216.34', family: 4 });

test('safeFetch aborts a request that is already cancelled, before a socket exists', async () => {
  const controller = new AbortController();
  controller.abort();
  const transport = fakeTransport(() => ({ chunks: ['{}'] }));
  await assert.rejects(
    safeFetch('https://example.com/api', {
      requestImpl: transport.requestImpl,
      resolveHost: publicResolver,
      signal: controller.signal,
    }),
    (error) => error.code === WEB_CODES.ABORTED,
  );
  assert.equal(transport.calls.length, 0, 'no connection was attempted');
});

test('safeFetch destroys the request when the caller cancels mid-flight', async () => {
  const controller = new AbortController();
  const transport = fakeTransport(() => 'hang'); // the server never answers
  const pending = safeFetch('https://example.com/slow', {
    requestImpl: transport.requestImpl,
    resolveHost: publicResolver,
    timeoutMs: 30_000,
    signal: controller.signal,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(transport.calls.length, 1, 'the request was sent');
  controller.abort();
  await assert.rejects(pending, (error) => error.code === WEB_CODES.ABORTED);
});

test('a cancelled hop stops a redirect chain before the next request', async () => {
  const controller = new AbortController();
  let requests = 0;
  const transport = fakeTransport(() => {
    requests += 1;
    return { status: 302, headers: { location: '/next' } };
  });
  // The redirect resolves, the loop re-checks the signal, and the second hop is
  // never sent.
  const original = transport.requestImpl;
  const requestImpl = (options, callback) => {
    const request = original(options, callback);
    if (requests >= 1) controller.abort();
    return request;
  };
  await assert.rejects(
    safeFetch('https://example.com/start', {
      requestImpl,
      resolveHost: publicResolver,
      signal: controller.signal,
    }),
    (error) => error.code === WEB_CODES.ABORTED,
  );
  assert.ok(requests <= 1, `expected no follow-up request, saw ${requests}`);
});

// ----------------------------------------------------------- retry waits ---

test('an abort during the Retry-After wait rejects at once, without a second request', async () => {
  const controller = new AbortController();
  let calls = 0;
  const client = new JsonClient({
    fetchImpl: async () => {
      calls += 1;
      return jsonResponse({}, { status: 429, headers: { 'retry-after': '60' } });
    },
  });

  const started = Date.now();
  const pending = client.getJson('https://example.org/limited', { retries: 2, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, (error) => error.code === WEB_CODES.ABORTED);
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 2000, `the wait was cut short (${elapsed} ms), not slept through`);
  assert.equal(calls, 1, 'no request was sent after the cancellation');
});

test('the retry delay is abortable on its own', async () => {
  const controller = new AbortController();
  const pending = delay(60_000, controller.signal);
  controller.abort();
  await assert.rejects(pending, (error) => error.code === WEB_CODES.ABORTED);

  // A cancelled signal rejects immediately rather than starting a timer.
  const aborted = new AbortController();
  aborted.abort();
  const started = Date.now();
  await assert.rejects(delay(60_000, aborted.signal), (error) => error.code === WEB_CODES.ABORTED);
  assert.ok(Date.now() - started < 1000);
});

// -------------------------------------------------------------- adapters ---

test('every adapter refuses to start a request for a cancelled caller', async () => {
  const controller = new AbortController();
  controller.abort();
  const http = {
    calls: [],
    async getJson(url, options) {
      this.calls.push(url);
      if (options?.signal?.aborted) throw new WebError(WEB_CODES.ABORTED, 'cancelled');
      throw new Error('this client should not have been reached');
    },
  };

  await assert.rejects(new JikanProvider({ http }).search('any show', 'anime', { signal: controller.signal }),
    (error) => error.code === WEB_CODES.ABORTED);
  await assert.rejects(new KitsuProvider({ http }).search('any show', 'anime', { signal: controller.signal }),
    (error) => error.code === WEB_CODES.ABORTED);
  await assert.rejects(new OpenMeteoProvider({ http }).lookup('Bishkek', 1, { signal: controller.signal }),
    (error) => error.code === WEB_CODES.ABORTED);
  // None of them fell through to a second stage.
  assert.ok(http.calls.length <= 3, `only the first call of each adapter, saw ${http.calls.length}`);
});

test('the fallback chain passes the signal down and stops on cancellation', async () => {
  const controller = new AbortController();
  const seen = [];
  const first = {
    search: async (query, type, { signal } = {}) => {
      seen.push('first');
      controller.abort();
      assert.equal(signal?.aborted, true, 'the provider received the signal');
      throw new WebError(WEB_CODES.ABORTED, 'cancelled');
    },
  };
  const second = { search: async () => { seen.push('second'); return [{ title: 'nope' }]; } };
  const fallback = new FallbackAnimeProvider([first, second]);
  await assert.rejects(fallback.search('show', 'anime', { signal: controller.signal }),
    (error) => error.code === WEB_CODES.ABORTED);
  assert.deepEqual(seen, ['first'], 'the second provider was not tried');
});

test('Wikipedia stops between its stages when the caller cancels', async () => {
  const controller = new AbortController();
  const calls = [];
  const http = {
    calls,
    async getJson(url, options) {
      calls.push(url);
      if (options?.signal?.aborted) throw new WebError(WEB_CODES.ABORTED, 'cancelled');
      if (url.includes('list=search')) {
        // The caller cancels while the search is in flight: the next stage must
        // not start, even though this answer arrived intact.
        controller.abort();
        return { query: { search: [{ title: 'Article', snippet: 's' }] } };
      }
      return {};
    },
  };
  const provider = new WikipediaEvidenceProvider({ http });
  const result = await provider.evidence('article', { lang: 'en', signal: controller.signal }).catch((error) => error);
  assert.equal(result, null, 'the evidence stage returns nothing rather than continuing');
  assert.equal(calls.filter((url) => url.includes('prop=extracts')).length, 0, 'the extract stage never ran');
  assert.equal(calls.filter((url) => url.includes('prop=sections')).length, 0);
});

// ------------------------------------------------------------ extraction ---

test('page extraction hands the signal to the fetcher', async () => {
  const controller = new AbortController();
  const fetchImpl = fakeFetch();
  await extractPage('https://example.com/page', { fetchImpl, signal: controller.signal });
  assert.equal(fetchImpl.calls.length, 1);
  assert.equal(fetchImpl.calls[0].options.signal, controller.signal, 'the socket sees the signal');
});

test('a page that arrives after cancellation is not parsed', async () => {
  const controller = new AbortController();
  const fetchImpl = async () => {
    controller.abort(); // the answer arrives after the caller gave up
    return htmlResponse(PAGE);
  };
  const page = await extractPage('https://example.com/page', { fetchImpl, signal: controller.signal });
  assert.equal(page, null, 'no CPU spent decoding a body nobody wants');
});

test('the retrieval stops between search and extraction', async () => {
  const controller = new AbortController();
  let calls = 0;
  const intelligence = createWebIntelligence({
    settings: settings(),
    logger: silent,
    wikipedia: null,
    // The search answers, and the caller cancels in the same tick.
    fetchImpl: async (url, options) => {
      calls += 1;
      if (options.signal?.aborted) throw new WebError(WEB_CODES.ABORTED, 'cancelled');
      if (url.includes('duckduckgo')) {
        controller.abort();
        return htmlResponse('<div class="result"><a class="result__a" href="https://a.example/p">A</a></div>');
      }
      return htmlResponse(PAGE);
    },
    providers: [],
  });
  // A provider that uses the per-retrieval transport the pipeline hands it, so
  // the cancellation lands inside the search call itself.
  intelligence.searchProviders = [{
    id: 'test',
    search: async (query, { signal, fetchImpl }) => {
      const response = await (fetchImpl || intelligence.fetchImpl)('https://html.duckduckgo.com/html/?q=x', { signal });
      return response.status === 200 ? [{ provider: 'test', title: 'A', url: 'https://a.example/p', snippet: 's' }] : [];
    },
  }];

  const result = await intelligence.retrieve({ query: 'some question', mode: 'web', signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'aborted');
  assert.equal(calls, 1, 'no page read was started after the cancellation');
});

test('the retrieval refuses to start for a cancelled caller', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const intelligence = createWebIntelligence({
    settings: settings(),
    logger: silent,
    wikipedia: null,
    fetchImpl: async () => { calls += 1; return htmlResponse(PAGE); },
  });
  const result = await intelligence.retrieve({ query: 'anything at all', mode: 'web', signal: controller.signal });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'aborted');
  assert.equal(calls, 0);
});

test('a cancelled retrieval is not cached and not counted as a failure', async () => {
  const controller = new AbortController();
  const intelligence = createWebIntelligence({
    settings: settings(),
    logger: silent,
    wikipedia: null,
    fetchImpl: async () => { throw new WebError(WEB_CODES.ABORTED, 'cancelled'); },
  });
  controller.abort();
  const first = await intelligence.retrieve({ query: 'never searched', mode: 'web', signal: controller.signal });
  assert.equal(first.reason, 'aborted');
  assert.equal(intelligence.stats.failures, 0, 'a cancellation is not a subsystem failure');
  assert.equal(intelligence.cache.entries.size, 0, 'nothing was cached');
});

// ----------------------------------------------------------- the budget ---

test('the request budget is enforced, not just described', async () => {
  const calls = [];
  const wikipedia = {
    async evidence(query, { budget, signal } = {}) {
      for (let index = 0; index < 4; index += 1) {
        budget.take(`wikipedia-${index}`);
        calls.push(`wiki-${index}`);
      }
      return {
        title: 'Article', url: 'https://en.wikipedia.org/wiki/Article', extract: 'text', sections: [],
        fetchedAt: '2026-11-27T10:00:00.000Z', lang: 'en', ambiguous: [],
      };
    },
  };
  const intelligence = createWebIntelligence({
    settings: settings(),
    logger: silent,
    wikipedia,
    // A deliberately small ceiling: the fourth stage must be refused, which is
    // what would have happened silently before.
    limits: { maxRequests: 3 },
    fetchImpl: async () => htmlResponse(PAGE),
    providers: [],
  });

  const result = await intelligence.retrieve({ query: 'an article', mode: 'wiki', lang: 'en' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'web_request_budget');
  assert.equal(calls.length, 3, 'the wiki stages stopped at the ceiling');
  assert.equal(result.timings.requests, 3);
});

test('a retrieval spends at most its ceiling across search and pages', async () => {
  const fetchImpl = fakeFetch((url) => {
    if (url.includes('duckduckgo')) {
      return htmlResponse([
        '<div class="result"><a class="result__a" href="https://a.example/1">A</a></div>',
        '<div class="result"><a class="result__a" href="https://b.example/2">B</a></div>',
        '<div class="result"><a class="result__a" href="https://c.example/3">C</a></div>',
        '<div class="result"><a class="result__a" href="https://d.example/4">D</a></div>',
      ].join(''));
    }
    return htmlResponse(PAGE);
  });
  const intelligence = createWebIntelligence({ settings: settings(), logger: silent, wikipedia: null, fetchImpl });

  const result = await intelligence.retrieve({ query: 'some question', mode: 'web' });
  assert.equal(result.ok, true);
  // 1 search + at most maxPages (3) page reads.
  assert.ok(fetchImpl.calls.length <= 4, `expected at most 4 requests, saw ${fetchImpl.calls.length}`);
  assert.equal(result.timings.requests, fetchImpl.calls.length, 'the reported count is the real count');
  assert.ok(result.timings.requests <= intelligence.limits.maxRequests);
});

test('the ceiling covers the whole worst case of the default pipeline', () => {
  const intelligence = createWebIntelligence({ settings: settings(), logger: silent });
  const described = intelligence.describe();
  assert.equal(described.maxRequests, 10);
  // Wikipedia (4) + one call per search provider + page reads.
  assert.equal(described.worstCaseRequests, 4 + described.providers.length + described.limits.maxPages);
  assert.ok(described.worstCaseRequests <= described.maxRequests, 'the ceiling covers what the pipeline can spend');
});

test('a budget refusal in the search chain is not hidden as a provider failure', async () => {
  const provider = {
    id: 'budgeted',
    async search() {
      throw new WebError(WEB_CODES.REQUEST_BUDGET, 'out of budget');
    },
  };
  await assert.rejects(
    searchChain([provider], 'query', { signal: null, logger: silent }),
    (error) => error.code === WEB_CODES.REQUEST_BUDGET,
  );
});

// ---------------------------------------------------------------- timeouts ---

test('a request that already timed out stays cancelled-safe', async () => {
  const controller = new AbortController();
  const transport = fakeTransport(() => 'hang');
  await assert.rejects(
    safeFetch('https://example.com/hang', {
      requestImpl: transport.requestImpl,
      resolveHost: publicResolver,
      timeoutMs: 120,
      signal: controller.signal,
    }),
    (error) => error.code === WEB_CODES.TIMEOUT,
  );
  // Aborting after the timeout resolves must be a no-op, not a second rejection
  // or a leaked listener.
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(transport.calls.length, 1);
});

test('a cancelled client leaves no timer behind', async () => {
  const controller = new AbortController();
  const client = new JsonClient({
    fetchImpl: async (url, options) => {
      if (options.signal?.aborted) throw new WebError(WEB_CODES.ABORTED, 'cancelled');
      return jsonResponse({ ok: true });
    },
  });
  controller.abort();
  await assert.rejects(client.getJson('https://example.org/x', { signal: controller.signal }),
    (error) => error.code === WEB_CODES.ABORTED);
  // If a retry timer had been left armed this test would not finish promptly.
  assert.equal(typeof client.cache.get('json:https://example.org/x'), 'undefined');
});
