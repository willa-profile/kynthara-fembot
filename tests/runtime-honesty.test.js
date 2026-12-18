'use strict';

/*
 * Regression suite for Task 23 (#1): runtime architecture honesty.
 *
 * Exercises the real ReplyEngine.generateReply() orchestration path for
 * identity and capability questions across all provider configurations, and
 * verifies that no static template makes a false architectural claim.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator } = require('../src/generator');
const { TEMPLATES } = require('../src/generator/templates');

const silent = { info() {}, warn() {}, debug() {}, error() {} };

const FALSE_CLAIMS = [
  /no llm/i,
  /no cloud/i,
  /no internet/i,
  /никаких облаков/i,
  /без llm/i,
  /без интернета/i,
  /только локальные правила/i,
];

function makeEngine({ aiEnabled = false, cloud = null, webIntelEnabled = false, webIntelMode = 'off' } = {}) {
  return new ReplyEngine({
    settings: {
      aiEnabled,
      aiTimeoutMs: 5000,
      aiNumPredict: 120,
      aiTemperature: 0.7,
      aiNumCtx: 2048,
      aiKeepAlive: '5m',
      aiHistoryMessages: 10,
      aiHistoryTtlMs: 600_000,
      ollamaUrl: 'http://127.0.0.1:11434',
      ollamaModel: 'test-model',
      cloudEnabled: Boolean(cloud),
      webIntelEnabled,
      webIntelMode,
      memoryEnabled: false,
      knowledgeEnabled: false,
      truthCheckEnabled: false,
    },
    logger: silent,
    generator: new FembotGenerator({ rng: () => 0 }),
    client: aiEnabled ? { isReady: async () => true, chat: async () => 'ok' } : null,
    cloudClient: cloud,
    webIntelligence: webIntelEnabled ? { enabled: true } : null,
  });
}

test('no static identity or capabilities template makes a false architectural claim', () => {
  for (const lang of ['ru', 'en']) {
    for (const group of ['question_identity', 'question_capabilities']) {
      for (const line of TEMPLATES[lang][group]) {
        for (const pattern of FALSE_CLAIMS) {
          assert.equal(pattern.test(line), false, `false architectural claim in ${lang}.${group}: ${line}`);
        }
      }
    }
  }
});

test('identity question with local Ollama enabled reflects local AI and makes no false claim', async () => {
  const engine = makeEngine({ aiEnabled: true });
  const reply = await engine.generateReply({
    text: 'who are you?',
    authorName: 'Alice',
    authorId: 'u1',
    channelId: 'c1',
  });
  assert.match(reply, /local AI model/i);
  for (const pattern of FALSE_CLAIMS) assert.equal(pattern.test(reply), false, reply);
});

test('identity question with Gemini/cloud enabled reflects cloud AI and makes no false claim', async () => {
  const engine = makeEngine({
    aiEnabled: false,
    cloud: { enabled: true, chat: async () => 'ok' },
  });
  const reply = await engine.generateReply({
    text: 'who are you?',
    authorName: 'Alice',
    authorId: 'u1',
    channelId: 'c2',
  });
  assert.match(reply, /cloud AI provider/i);
  for (const pattern of FALSE_CLAIMS) assert.equal(pattern.test(reply), false, reply);
});

test('identity question with both local and cloud providers enabled mentions both', async () => {
  const engine = makeEngine({
    aiEnabled: true,
    cloud: { enabled: true, chat: async () => 'ok' },
  });
  const reply = await engine.generateReply({
    text: 'кто ты?',
    authorName: 'Alice',
    authorId: 'u1',
    channelId: 'c3',
  });
  assert.match(reply, /локальная AI-модель.*облачный AI-провайдер/i);
  for (const pattern of FALSE_CLAIMS) assert.equal(pattern.test(reply), false, reply);
});

test('identity and capabilities questions with web tools enabled reflect web search', async () => {
  const engine = makeEngine({
    aiEnabled: true,
    webIntelEnabled: true,
    webIntelMode: 'auto',
  });
  const reply = await engine.generateReply({
    text: 'what can you do?',
    authorName: 'Alice',
    authorId: 'u1',
    channelId: 'c4',
  });
  assert.match(reply, /web search tools are enabled/i);
  for (const pattern of FALSE_CLAIMS) assert.equal(pattern.test(reply), false, reply);
});

test('genuine local-only offline configuration reports rule-based mode without external web search', async () => {
  const engine = makeEngine({ aiEnabled: false, cloud: null, webIntelEnabled: false, webIntelMode: 'off' });
  const reply = await engine.generateReply({
    text: 'who are you?',
    authorName: 'Alice',
    authorId: 'u1',
    channelId: 'c5',
  });
  assert.match(reply, /local rule-based mode/i);
  assert.match(reply, /without external web search/i);
});

test('provider configured but unavailable reports unavailability honestly', async () => {
  const engine = makeEngine({
    aiEnabled: true,
    cloud: { enabled: true, chat: async () => 'ok' },
  });
  engine.cloudState = { checkedAt: Date.now(), available: false, reason: 'cloud-unavailable' };
  const reply = await engine.generateReply({
    text: 'who are you?',
    authorName: 'Alice',
    authorId: 'u1',
    channelId: 'c6',
  });
  assert.match(reply, /cloud AI provider is currently unavailable/i);
  assert.doesNotMatch(reply, /11434|http:\/\//i, 'must not expose internal endpoints');
});
