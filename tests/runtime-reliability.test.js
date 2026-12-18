'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { OllamaClient, DEFAULT_TIMEOUT_MS } = require('../src/ai/ollama');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { loadSettings } = require('../src/config/settings');

function setup(chat, check = async (model) => ({ ok: true, model })) {
  const logs = [];
  const logger = Object.fromEntries(['info', 'warn', 'error'].map((key) => [key, (message) => logs.push(String(message))]));
  const bot = new ReplyEngine({ logger, generator: { generate: () => 'fallback' },
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b' }, client: { chat, check } });
  const ask = (text = 'кто такой Путин?') => bot.generate({ text, authorId: 'private-owner', channelId: 'private-channel' });
  return { bot, logs, ask };
}
const answer = 'Путин — российский политик, занимавший пост президента России.';
const fault = (code, extra = {}) => Object.assign(new Error('SECRET private memory .env token prompt'), { code, ...extra });

test('90s defaults agree; existing explicit timeout remains authoritative', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 90000);
  assert.equal(loadSettings({}).aiTimeoutMs, 90000);
  assert.equal(loadSettings({ AI_TIMEOUT_MS: '123456' }).aiTimeoutMs, 123456);
  assert.equal(setup(async () => answer).bot.settings.aiTimeoutMs, 90000);
});

test('server metrics retain only actual finite numeric Ollama fields', async () => {
  const client = new OllamaClient({ fetchImpl: async () => ({ ok: true, json: async () => ({
    message: { content: answer }, load_duration: 2500000, eval_duration: 4000000,
    total_duration: 'fake', prompt_eval_duration: -1, eval_count: 12, prompt_eval_count: 0,
    private_memory: 'SECRET',
  }) }) });
  const result = await client.chat([], { returnDetails: true });
  assert.deepEqual(result.metrics, { load_duration: 2500000, eval_duration: 4000000, prompt_eval_count: 0, eval_count: 12 });
});

test('runtime events separate queue/readiness/HTTP/total without prompt or identifiers', async () => {
  const { bot, logs, ask } = setup(async () => ({ text: answer, metrics: { load_duration: 2000000, eval_duration: 3000000, secret: 'SECRET' } }));
  await ask('кто такой Путин? SECRET private-message');
  const raw = logs.find((line) => line.startsWith('Ollama runtime '));
  const record = JSON.parse(raw.slice('Ollama runtime '.length));
  assert.equal(record.admission, 'admitted');
  for (const key of ['queueMs', 'readinessMs', 'totalMs']) assert.ok(record[key] >= 0);
  assert.ok(record.attempts[0].httpMs >= 0);
  assert.deepEqual(record.attempts[0].ollama, { load_duration: 2000000, eval_duration: 3000000 });
  assert.equal(bot.lastGeneratedModel, 'qwen3.5:4b');
  assert.doesNotMatch(logs.join('\n'), /SECRET|private-owner|private-channel|private-message|Путин/);
});

test('FIFO keeps one active generation and two waiters; full/expired entries never execute later', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { bot } = setup(async () => answer);
  assert.equal(await bot.acquireGeneration(), true);
  const secondAdmission = {}, thirdAdmission = {}, fourthAdmission = {};
  const second = bot.acquireGeneration(secondAdmission);
  const third = bot.acquireGeneration(thirdAdmission);
  assert.equal(await bot.acquireGeneration(fourthAdmission), false);
  assert.equal(fourthAdmission.outcome, 'queue-full');
  bot.releaseGeneration();
  assert.equal(await second, true);
  t.mock.timers.tick(30000);
  assert.equal(await third, false);
  assert.equal(thirdAdmission.outcome, 'queue-timeout');
  assert.equal(bot.generationQueue.length, 0);
  bot.releaseGeneration();
  assert.equal(await bot.acquireGeneration(), true);
  bot.releaseGeneration();
});

test('expired/full queue requests return busy and never call the model', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const { bot, ask, logs } = setup(async () => { calls++; return answer; });
  await bot.acquireGeneration();
  const a = ask(), b = ask();
  assert.match(await ask(), /заканчиваю другой ответ/);
  t.mock.timers.tick(30000);
  assert.match(await a, /заканчиваю другой ответ/);
  assert.match(await b, /заканчиваю другой ответ/);
  bot.releaseGeneration();
  assert.equal(calls, 0);
  assert.match(logs.join('\n'), /queue-full/);
  assert.match(logs.join('\n'), /queue-timeout/);
  assert.equal(await ask(), answer);
  assert.equal(calls, 1);
});

test('HTTP, invalid response and timeout release slot and recover without duplicate calls or leaking errors', async () => {
  for (const [code, extra, reason] of [
    ['OLLAMA_HTTP', { status: 503 }, 'http-error'],
    ['OLLAMA_INVALID_RESPONSE', {}, 'invalid-response'],
    ['OLLAMA_TIMEOUT', { path: '/api/chat', timeoutMs: 90000 }, 'chat-timeout'],
  ]) {
    let calls = 0;
    const { bot, ask, logs } = setup(async () => { if (++calls === 1) throw fault(code, extra); return answer; });
    await ask();
    assert.equal(bot.lastFailureReason, reason);
    assert.equal(bot.generationBusy, false);
    assert.equal(calls, 1);
    assert.equal(bot.lastGeneratedModel, null);
    assert.equal(await ask(), answer);
    assert.equal(calls, 2);
    assert.doesNotMatch(logs.join('\n'), /SECRET|private memory|\.env|token|prompt/);
  }
});

test('unavailable and missing models recover after bounded readiness cooldown, no retry loop', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  for (const missing of [false, true]) {
    let checks = 0, chats = 0;
    const { bot, ask, logs } = setup(async () => { chats++; return answer; }, async (model) => {
      if (++checks === 1) { if (missing) return { ok: false, error: 'SECRET' }; throw fault('OLLAMA_CONNECTION'); }
      return { ok: true, model };
    });
    await ask(); await ask();
    assert.equal(checks, 1); assert.equal(chats, 0);
    assert.equal(bot.lastGeneratedModel, null);
    t.mock.timers.tick(60001);
    assert.equal(await ask(), answer);
    assert.equal(checks, 2); assert.equal(chats, 1);
    assert.doesNotMatch(logs.join('\n'), /SECRET/);
  }
});

test('actual local HTTP malformed JSON and interrupted bodies are not swallowed as empty answers', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/broken') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
      res.write('{"message":');
      setImmediate(() => res.destroy());
    } else { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{invalid'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = new OllamaClient({ baseUrl: `http://127.0.0.1:${server.address().port}` });
    await assert.rejects(client.request('/invalid'), (e) => e.code === 'OLLAMA_INVALID_RESPONSE');
    await assert.rejects(client.request('/broken'), (e) => e.code === 'OLLAMA_CONNECTION');
  } finally { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); }
});

test('infrastructure failure is not replaced with a joke or absurdity template', async () => {
  const { ask } = setup(async () => { throw fault('OLLAMA_TIMEOUT', { path: '/api/chat' }); });
  assert.match(await ask('расскажи шутку'), /Истёк срок HTTP-запроса/);
});

test('connection loss after readiness uses cooldown and recovers without automatic retry', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  let calls = 0, checks = 0;
  const { bot, ask } = setup(async () => { if (++calls === 1) throw fault('OLLAMA_CONNECTION'); return answer; }, async (model) => { checks++; return { ok: true, model }; });
  await ask(); await ask();
  assert.equal(calls, 1); assert.equal(checks, 1);
  assert.equal(bot.lastFailureReason, 'ollama-unavailable');
  t.mock.timers.tick(30001);
  assert.equal(await ask(), answer);
  assert.equal(checks, 2); assert.equal(calls, 2);
});

test('startup warmup shares admission with real requests and releases after failure', async () => {
  const { bot, ask, logs } = setup(async () => answer);
  let finish, markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  bot.client.warmup = async () => { markStarted(); await new Promise((resolve) => { finish = resolve; }); throw fault('OLLAMA_TIMEOUT'); };
  const warming = bot.warmUp();
  await started;
  assert.equal(bot.generationBusy, true);
  assert.equal(await bot.warmUp(), false);
  const chat = ask();
  assert.equal(bot.generationQueue.length, 1);
  assert.equal(bot.lastGeneratedModel, null);
  finish();
  assert.equal(await warming, false);
  assert.equal(await chat, answer);
  assert.equal(bot.generationBusy, false);
  assert.doesNotMatch(logs.join('\n'), /SECRET|private memory/);
});

test('successful cold/preload check alone does not confirm an actual user answer', async () => {
  const { bot } = setup(async () => answer);
  bot.client.warmup = async () => {};
  assert.equal(await bot.warmUp(), true);
  assert.equal(bot.ready, true);
  assert.equal(bot.lastGeneratedModel, null);
  assert.equal(bot.generationBusy, false);
});
