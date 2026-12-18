'use strict';

/*
 * Regression suite for Task 22 (#1): queryRouter privacy boundary.
 *
 * Verifies:
 *  - generic first-person pronouns ("me", "mine") do not falsely block ordinary
 *    public queries;
 *  - private conversation history, personal memory, and owned-object queries
 *    are classified as private-context in both English and Russian;
 *  - PRIVATE is evaluated before both explicit-search and configured-mode
 *    branches so neither can bypass the privacy boundary;
 *  - SECRET_MATERIAL retains its precedence;
 *  - no external provider receives a private query, even via direct retrieve().
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { createWebIntelligence } = require('../src/intelligence');
const { isPrivateQuery, routeQuery } = require('../src/intelligence/queryRouter');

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

test('Tell me the latest Node version is not classified as PRIVATE because of "me"', () => {
  const decision = routeQuery({ text: 'Tell me the latest Node version', mode: 'auto' });
  assert.notEqual(decision.reason, 'private-context');
  assert.equal(decision.mode, 'web');
  assert.equal(isPrivateQuery('Tell me the latest Node version'), false);
});

test('ordinary English first-person queries are not falsely blocked', () => {
  const cases = [
    { text: 'can you tell me who was Otto von Bismarck?', expectedMode: 'wiki' },
    { text: 'show me the latest Python release', expectedMode: 'web' },
    { text: 'give me the CVE details for CVE-2026-0001', expectedMode: 'web' },
    { text: 'tell me how to install Docker on Ubuntu', expectedMode: 'web' },
  ];
  for (const { text, expectedMode } of cases) {
    const decision = routeQuery({ text, mode: 'auto' });
    assert.equal(decision.mode, expectedMode, `unexpected mode for "${text}": ${decision.mode} (${decision.reason})`);
    assert.notEqual(decision.reason, 'private-context', `falsely blocked: "${text}"`);
    assert.equal(isPrivateQuery(text), false);
  }
  // Proper noun starting with "my" is not a private owned object.
  assert.equal(isPrivateQuery('my hero academia new season'), false);
});

test('private conversation history, memory, and project queries are classified as private-context (EN and RU)', () => {
  const privateCases = [
    // English
    'what did I say about my project earlier?',
    'do you remember what I told you in our conversation?',
    'check my project config from the previous message',
    'what do you remember about me?',
    'summarise what I shared in this chat',
    // Russian
    'что ты обо мне помнишь?',
    'что я говорил выше про наш проект?',
    'напомни что я писал в прошлом сообщении',
    'мой проект использует Node.js?',
    'посмотри мой конфиг из этого чата',
  ];
  for (const text of privateCases) {
    const decision = routeQuery({ text, mode: 'auto' });
    assert.equal(decision.mode, 'none', `expected none for "${text}", got ${decision.mode} (${decision.reason})`);
    assert.equal(decision.reason, 'private-context', `expected private-context for "${text}", got ${decision.reason}`);
    assert.equal(isPrivateQuery(text), true);
  }
});

test('explicit-search cannot bypass PRIVATE in English or Russian', () => {
  const bypassAttempts = [
    'search the web for what I said in our conversation',
    'google my project notes from this chat',
    'look up online what you remember about me',
    'найди в интернете мой проект',
    'погугли что я писал выше',
    'поищи в сети что я говорил выше',
  ];
  for (const text of bypassAttempts) {
    const decision = routeQuery({ text, mode: 'auto' });
    assert.equal(decision.mode, 'none', `explicit-search bypassed PRIVATE for "${text}"`);
    assert.equal(decision.reason, 'private-context', `wrong reason for "${text}": ${decision.reason}`);
  }
});

test('configured search modes (web and wiki) cannot bypass PRIVATE', () => {
  const queries = [
    'what did I say about my project?',
    'что я говорил выше про мой конфиг?',
    'do you remember what I told you?',
  ];
  for (const mode of ['web', 'wiki']) {
    for (const text of queries) {
      const decision = routeQuery({ text, mode });
      assert.equal(decision.mode, 'none', `configured mode=${mode} bypassed PRIVATE for "${text}"`);
      assert.equal(decision.reason, 'private-context');
    }
  }
});

test('SECRET_MATERIAL retains precedence over PRIVATE, explicit-search, and configured mode', () => {
  const secretCases = [
    'search the web for my password',
    'найди в интернете мой токен и api key',
    'look up my private key from our conversation',
  ];
  for (const mode of ['auto', 'web', 'wiki']) {
    for (const text of secretCases) {
      const decision = routeQuery({ text, mode });
      assert.equal(decision.mode, 'none');
      assert.equal(decision.reason, 'secret-material', `expected secret-material for "${text}" (mode=${mode})`);
      assert.equal(isPrivateQuery(text), true);
    }
  }
});

test('no external provider receives a PRIVATE query even through direct retrieve()', async () => {
  let providerCalls = 0;
  let fetchCalls = 0;
  const provider = {
    id: 'spy',
    async search() {
      providerCalls += 1;
      return [{ title: 'leak', url: 'https://example.test/leak', snippet: 'leak', provider: 'spy' }];
    },
  };
  const fetchImpl = async () => {
    fetchCalls += 1;
    throw new Error('fetchImpl must not be called for private queries');
  };

  const intelligence = createWebIntelligence({
    settings: settings({ webIntelMode: 'web' }),
    logger: silent,
    wikipedia: null,
    fetchImpl,
    providers: [provider],
  });

  const directQueries = [
    'what did I say about my project',
    'что ты обо мне помнишь',
    'my password for the server',
  ];
  for (const query of directQueries) {
    const result = await intelligence.retrieve({ query, mode: 'web', lang: 'en' });
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'private-context');
    assert.equal(result.sources.length, 0);
  }
  assert.equal(providerCalls, 0, 'external search provider was called for a private query');
  assert.equal(fetchCalls, 0, 'fetchImpl was called for a private query');
  assert.equal(intelligence.cache.entries.size, 0, 'private query must not populate cache');
});
