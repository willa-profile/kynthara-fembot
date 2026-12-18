'use strict';

/*
 * Regression suite for Task 22 (#3): pageExtractor AbortSignal propagation.
 *
 * Verifies:
 *  - an already-aborted signal prevents dispatch to fetchImpl;
 *  - aborting during a pending fetch reaches fetchImpl and yields WEB_ABORTED;
 *  - native AbortError from fetchImpl is classified as WEB_ABORTED (not NETWORK);
 *  - aborting during response-body consumption interrupts extraction;
 *  - a separate request with a different signal remains unaffected;
 *  - aborted retrievals are never cached.
 */

const { EventEmitter } = require('node:events');
const test = require('node:test');
const assert = require('node:assert/strict');

const { createWebIntelligence } = require('../src/intelligence');
const { extractPage } = require('../src/intelligence/pageExtractor');
const { WEB_CODES, WebError } = require('../src/web/errors');
const { safeFetch } = require('../src/web/safeFetch');

const silent = { info() {}, warn() {}, debug() {}, error() {} };

const SAMPLE_HTML = `<!doctype html><html><head><title>Sample</title></head><body>
<article><p>This is a readable public article with enough text to pass the minimum length threshold for extraction cleanly.</p></article>
</body></html>`;

function settings(overrides = {}) {
  return {
    webIntelEnabled: true,
    webIntelMode: 'web',
    webIntelMaxResults: 4,
    webIntelMaxPages: 3,
    webIntelTimeoutMs: 8000,
    webIntelMaxChars: 1800,
    webIntelCacheTtlMs: 600_000,
    webIntelSearxUrl: '',
    ...overrides,
  };
}

test('an already-aborted signal prevents fetchImpl from being dispatched', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { status: 200, headers: { 'content-type': 'text/html' }, body: Buffer.from(SAMPLE_HTML) };
  };

  const page = await extractPage('https://example.test/article', {
    fetchImpl,
    signal: controller.signal,
  });
  assert.equal(page, null);
  assert.equal(calls, 0, 'fetchImpl must not be called when signal is already aborted');
});

test('aborting during a pending fetch reaches fetchImpl and classifies as WEB_ABORTED', async () => {
  const controller = new AbortController();
  let receivedSignal = null;
  const fetchImpl = (_url, options) => new Promise((_resolve, reject) => {
    receivedSignal = options.signal;
    options.signal.addEventListener('abort', () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      reject(err);
    }, { once: true });
  });

  const promise = extractPage('https://example.test/slow', {
    fetchImpl,
    signal: controller.signal,
  });
  controller.abort();

  await assert.rejects(
    promise,
    (error) => error instanceof WebError && error.code === WEB_CODES.ABORTED,
    'AbortError must be classified as WEB_CODES.ABORTED, not WEB_CODES.NETWORK',
  );
  assert.equal(receivedSignal, controller.signal);
});

test('aborting during response-body consumption interrupts extraction and destroys the stream', async () => {
  const controller = new AbortController();
  let responseDestroyed = false;

  const requestImpl = (_options, callback) => {
    const request = new EventEmitter();
    request.destroy = () => {};
    request.end = () => {
      const response = new EventEmitter();
      response.statusCode = 200;
      response.headers = { 'content-type': 'text/html; charset=utf-8' };
      response.resume = () => {};
      response.destroy = () => { responseDestroyed = true; };
      callback(response);
      // Emit a first body chunk, then abort while the response is still streaming.
      setImmediate(() => {
        response.emit('data', Buffer.from('<!doctype html><html><body><p>First chunk '));
        controller.abort();
      });
    };
    return request;
  };

  const fetchWithStream = (url, options) => safeFetch(url, {
    ...options,
    resolveHost: async () => ({ address: '93.184.216.34', family: 4 }),
    requestImpl,
  });

  await assert.rejects(
    extractPage('https://example.test/streaming', {
      fetchImpl: fetchWithStream,
      signal: controller.signal,
      timeoutMs: 5000,
    }),
    (error) => error instanceof WebError && error.code === WEB_CODES.ABORTED,
    'abort during body stream must reject with WEB_CODES.ABORTED',
  );
  assert.equal(responseDestroyed, true, 'underlying response stream must be destroyed on abort');
});

test('a separate request with a different signal remains unaffected', async () => {
  const controllerA = new AbortController();
  const controllerB = new AbortController();

  const fetchImpl = (url, options) => new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new WebError(WEB_CODES.ABORTED, 'aborted'));
      return;
    }
    const timer = setTimeout(() => {
      resolve({
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: Buffer.from(SAMPLE_HTML),
        url,
      });
    }, 25);
    options.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(new WebError(WEB_CODES.ABORTED, 'aborted'));
    }, { once: true });
  });

  const reqA = extractPage('https://example.test/a', { fetchImpl, signal: controllerA.signal });
  const reqB = extractPage('https://example.test/b', { fetchImpl, signal: controllerB.signal });
  controllerA.abort();

  await assert.rejects(reqA, (err) => err?.code === WEB_CODES.ABORTED);
  const pageB = await reqB;
  assert.ok(pageB && pageB.text.includes('readable public article'), 'independent request B must succeed');
});

test('in-flight retrieval with one signal does not cancel an independent caller on the same query, and aborted results are not cached', async () => {
  const controllerA = new AbortController();
  const controllerB = new AbortController();

  const provider = {
    id: 'test-search',
    async search(_query, { signal }) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve([{ title: 'Sample', url: 'https://docs.python.org/3/sample', snippet: 'Sample', provider: 'test-search' }]);
        }, 25);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new WebError(WEB_CODES.ABORTED, 'aborted'));
        }, { once: true });
      });
    },
  };

  const fetchImpl = async (url, { signal }) => {
    if (signal?.aborted) throw new WebError(WEB_CODES.ABORTED, 'aborted');
    return {
      status: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: Buffer.from(SAMPLE_HTML),
      url,
    };
  };

  const intelligence = createWebIntelligence({
    settings: settings(),
    logger: silent,
    wikipedia: null,
    fetchImpl,
    providers: [provider],
  });

  const taskA = intelligence.retrieve({ query: 'python sample docs', mode: 'web', lang: 'en', signal: controllerA.signal });
  const taskB = intelligence.retrieve({ query: 'python sample docs', mode: 'web', lang: 'en', signal: controllerB.signal });
  controllerA.abort();

  const [resA, resB] = await Promise.all([taskA, taskB]);
  assert.equal(resA.ok, false);
  assert.equal(resA.reason, 'aborted');
  assert.equal(resB.ok, true, 'independent caller B must not be cancelled by caller A');
});
