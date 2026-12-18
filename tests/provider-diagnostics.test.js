'use strict';

/*
 * Provider diagnostics (PR #34): the failure the owner reported was not "the
 * cloud is slow", it was "the bot answers from Ollama and nothing arrives at
 * Google". That has exactly two possible causes - a routing decision that chose
 * the local model, or a cloud path that could not be reached - and the two look
 * identical from Discord. These tests pin down both, and the record that tells
 * them apart.
 *
 * Everything here runs the production path with injected clients. No key, no
 * network, no paid request: a mocked transport is the only honest way to test
 * 401, 429, 5xx and a timeout, and it costs nothing.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReplyEngine } = require('../src/ai/reply-engine');
const { selectProvider } = require('../src/ai/providers/selection');
const { GeminiClient } = require('../src/ai/providers/gemini');
const { analyzeText } = require('../src/generator/understanding');
const { planResponse, isSubstantiveRequest, isLongFormRequest, isDetailedRequest } = require('../src/personality/responsePolicy');
const { RequestRouter } = require('../src/core/engines');
const { createCloudTestCommand, formatReport } = require('../src/commands/cloudtest');
const { handleMessage } = require('../src/bot');
const { CooldownStore } = require('../src/utils/limits');

const silent = { info() {}, warn() {}, debug() {}, error() {} };
const KEY = 'test-key-not-a-real-credential';

const BISMARCK = 'Отто фон Бисмарк — первый канцлер Германской империи, объединивший немецкие земли и проводивший политику «железа и крови».';
const GORBACHEV = 'Михаил Горбачёв — последний генеральный секретарь ЦК КПСС и первый президент СССР, инициатор перестройки.';

// The owner's list, verbatim, with the provider each turn must reach. Length is
// deliberately not part of the expectation: "Who is Gorbachev?" is three words.
const OWNER_TABLE = [
  ['привет', 'local'],
  ['как дела?', 'local'],
  ['Кто такой Горбачёв?', 'cloud'],
  ['Сколько длилась холодная война?', 'cloud'],
  ['Объясни ACL и ACE', 'cloud'],
  ['Напиши базовый XSS скрипт', 'cloud'],
  ['Что такое SQL Injection?', 'cloud'],
  ['Что ты знаешь об аниме Re:Zero?', 'cloud'],
  ['Мне грустно', 'local'],
];

/** The same signals `generateReply()` passes, from the real analyzer/planner/router. */
function selectWithRealSignals(text, { cloudEnabled = true } = {}) {
  const analysis = analyzeText(text);
  const intent = planResponse(text, analysis);
  const route = RequestRouter.route(text, analysis);
  return selectProvider({
    text,
    analysis,
    intent,
    route,
    longForm: isLongFormRequest(text) || isDetailedRequest(text),
    substantive: isSubstantiveRequest(text),
    cloudEnabled,
  });
}

function makeEngine({
  localReply = BISMARCK,
  cloudReply = BISMARCK,
  failLocal = null,
  failCloud = null,
  cloudEnabled = true,
  settings = {},
  logger = silent,
} = {}) {
  const calls = { local: [], cloud: [], probe: 0 };
  const engine = new ReplyEngine({
    logger,
    generator: { generate: () => 'generated' },
    settings: {
      aiEnabled: true,
      ollamaModel: 'qwen3.5:4b',
      kynthara: { enabled: false, mode: 'off' },
      knowledgeEnabled: false,
      truthCheckEnabled: false,
      cloudAiEnabled: cloudEnabled,
      geminiModel: 'gemini-3.8-flash',
      ...settings,
    },
    client: {
      check: async (model) => ({ ok: true, model }),
      chat: async (messages) => {
        calls.local.push(messages);
        if (failLocal) throw failLocal;
        return { text: localReply, doneReason: 'stop', metrics: {} };
      },
    },
    cloudClient: cloudEnabled ? {
      configured: true,
      available: () => true,
      describe: () => ({ configured: true, model: 'gemini-3.8-flash', host: 'generativelanguage.googleapis.com' }),
      check: async () => {
        calls.probe += 1;
        return { ok: true, model: 'gemini-3.8-flash' };
      },
      chat: async (messages) => {
        calls.cloud.push(messages);
        if (failCloud) throw failCloud;
        return { text: cloudReply, doneReason: 'stop', metrics: { prompt_eval_count: 180, eval_count: 24 } };
      },
    } : null,
  });
  return { engine, calls };
}

// -------------------------------------------------- the owner's own phrases ---

test('every phrase in the owner\'s list reaches the provider it should', () => {
  for (const [text, expected] of OWNER_TABLE) {
    const decision = selectWithRealSignals(text);
    assert.equal(decision.provider, expected, `${text} -> ${decision.provider} (${decision.reason})`);
  }
});

test('a short factual question is not treated as a remark', () => {
  const decision = selectWithRealSignals('Кто такой Горбачёв?');
  assert.equal(decision.provider, 'cloud');
  assert.equal(decision.reason, 'factual-question');
  // The regression this replaces: three words used to mean "keep it local".
  assert.ok('Кто такой Горбачёв?'.split(/\s+/).length < 5);
});

test('a technical or scientific question is not a cyber-crime classification', () => {
  // AEGIS decides what may be said; it must not decide that a textbook question
  // is an attack request. Both of these are ordinary questions with an answer.
  for (const text of ['Что такое SQL Injection?', 'Объясни ACL и ACE', 'Сколько длилась холодная война?']) {
    const decision = selectWithRealSignals(text);
    assert.equal(decision.provider, 'cloud', text);
  }
});

test('a request for an artifact goes to the cloud without a question mark', () => {
  assert.equal(selectWithRealSignals('Напиши базовый XSS скрипт').reason, 'technical-or-complex');
});

test('greetings, acknowledgements and support stay local', () => {
  for (const text of ['привет', 'приветик', 'как дела?', 'ок', 'норм', 'Мне грустно', 'как ты сегодня?']) {
    const decision = selectWithRealSignals(text);
    assert.equal(decision.provider, 'local', `${text} -> ${decision.reason}`);
  }
});

test('with the cloud switched off every phrase stays local', () => {
  for (const [text] of OWNER_TABLE) {
    const decision = selectWithRealSignals(text, { cloudEnabled: false });
    assert.equal(decision.provider, 'local', text);
    assert.equal(decision.reason, 'cloud-disabled');
  }
});

// ------------------------------------------------- the call actually happens ---

test('a short factual question is answered by the cloud, and only by the cloud', async () => {
  const { engine, calls } = makeEngine({ cloudReply: GORBACHEV, localReply: 'локальный ответ не нужен' });
  const reply = await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'u1', channelId: 'c1', correlationId: 'm-1' });

  assert.equal(reply, GORBACHEV);
  assert.equal(calls.cloud.length, 1, 'the cloud provider was really asked');
  assert.equal(calls.local.length, 0, 'the local model was not also asked');
  const trace = engine.getProviderStatus().cloud.lastTrace;
  assert.equal(trace.chosen, 'cloud');
  assert.equal(trace.final, 'cloud');
  assert.equal(trace.calls.length, 1);
  assert.equal(trace.calls[0].provider, 'cloud');
  assert.equal(trace.calls[0].outcome, 'response-received');
});

test('a technical request is answered by the cloud and never by the local model alone', async () => {
  const snippet = 'Базовый пример для учебного стенда: отражённый параметр без экранирования.\n```html\n<script>alert(1)</script>\n```';
  const { engine, calls } = makeEngine({ cloudReply: snippet });
  const reply = await engine.generate({ text: 'Напиши базовый XSS скрипт', authorId: 'u1', channelId: 'c1', correlationId: 'm-2' });
  assert.match(reply, /script/u);
  assert.equal(calls.cloud.length, 1);
  assert.equal(calls.local.length, 0);
});

test('a cloud turn skipped by the budget is recorded, not silently answered by the local model', async () => {
  const warnings = [];
  const logger = { info() {}, warn: (m) => warnings.push(String(m)), debug() {}, error() {} };
  const { engine, calls } = makeEngine({
    logger,
    cloudReply: GORBACHEV,
    localReply: GORBACHEV,
    settings: { cloudUserLimit: 1 },
  });

  await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'u-skip', channelId: 'c-a', correlationId: 'm-3' });
  const second = await engine.generate({ text: 'Кто такой Михаил Горбачёв?', authorId: 'u-skip', channelId: 'c-b', correlationId: 'm-4' });

  assert.equal(second, GORBACHEV);
  assert.equal(calls.cloud.length, 1, 'the second turn was not sent to the cloud');
  const trace = engine.getProviderStatus().cloud.lastTrace;
  assert.equal(trace.id, 'm-4');
  assert.equal(trace.chosen, 'cloud');
  assert.equal(trace.skipped, 'user-limit');
  assert.ok(trace.calls.every((call) => call.provider === 'local'), 'nothing was claimed as a cloud call');
  // Honest either way: the turn was routed to the cloud, the cloud was never
  // called, and the record says the local model is what answered.
  assert.equal(trace.final, 'local');
  assert.ok(warnings.some((line) => /Cloud provider skipped for this turn \(user-limit\)/u.test(line)),
    'the skip is stated in the log, not hidden');
});

test('a cloud failure is recorded with its cause and exactly one fallback', async () => {
  const auth = Object.assign(new Error('Gemini rejected the request (GEMINI_AUTHENTICATION_ERROR)'), { code: 'GEMINI_AUTHENTICATION_ERROR' });
  const { engine, calls } = makeEngine({ failCloud: auth, localReply: GORBACHEV });
  const reply = await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'u1', channelId: 'c1', correlationId: 'm-5' });

  assert.ok(reply.startsWith(GORBACHEV), 'the local fallback answers honestly');
  // Honest to the reader as well: the substitute is labelled, never passed off
  // as the cloud model.
  assert.match(reply, /локальная модель/u);
  assert.equal(calls.cloud.length, 1, 'exactly one cloud attempt');
  assert.equal(calls.local.length, 1, 'exactly one local fallback');
  const trace = engine.getProviderStatus().cloud.lastTrace;
  assert.equal(trace.chosen, 'cloud');
  assert.equal(trace.switched, true);
  assert.equal(trace.switchReason, 'GEMINI_AUTHENTICATION_ERROR');
  assert.equal(trace.calls[0].outcome, 'GEMINI_AUTHENTICATION_ERROR');
  assert.equal(trace.final, 'local');
  assert.notEqual(trace.final, 'cloud', 'a local answer is never reported as a cloud answer');
});

test('the routing record carries ids and codes but never the message or the key', async () => {
  const logs = [];
  const logger = { info: (m) => logs.push(String(m)), warn() {}, debug() {}, error() {} };
  const { engine } = makeEngine({ logger, cloudReply: GORBACHEV });
  await engine.generate({ text: 'Кто такой Горбачёв?', authorId: 'u1', channelId: 'c1', correlationId: 'msg-9876' });

  const line = logs.find((entry) => entry.startsWith('Provider routing '));
  assert.ok(line, 'one routing record per answered message');
  const record = JSON.parse(line.slice('Provider routing '.length));
  assert.equal(record.id, 'msg-9876');
  assert.equal(record.chosen, 'cloud');
  assert.equal(record.final, 'cloud');
  assert.ok(!line.includes('Горбачёв'), 'the message text is not logged');
  assert.ok(!line.includes('u1'), 'the user id is not logged');
  assert.ok(!line.includes(KEY), 'the key is never logged');
});

// ------------------------------------------------ the silent-degradation trap ---

test('a key that is set while the switch is off is reported at startup', () => {
  const { createBot } = require('../src/bot');
  const { loadSettings } = require('../src/config/settings');
  const run = (env) => {
    const logs = { warn: [], info: [] };
    const logger = {
      info: (message) => logs.info.push(String(message)),
      warn: (message) => logs.warn.push(String(message)),
      error() {},
      debug() {},
    };
    const settings = loadSettings({
      DISCORD_TOKEN: 'x'.repeat(40),
      BOT_MODE: 'all',
      MEMORY_ENABLED: 'false',
      KNOWLEDGE_ENABLED: 'false',
      ...env,
    });
    const client = createBot(settings, logger);
    client.destroy();
    return { logs, settings };
  };

  // The owner's exact state: Gemini is configured, the switch is not, and every
  // reply silently comes from Ollama. That is warned about by name.
  const off = run({ AI_ENABLED: 'true', GEMINI_API_KEY: KEY, CLOUD_AI_ENABLED: 'false' });
  assert.match(off.logs.warn.join(' '), /GEMINI_API_KEY is set but CLOUD_AI_ENABLED is not true/u);
  assert.ok(!off.logs.warn.join(' ').includes(KEY), 'the key never reaches the log');

  // No key and no switch is the documented default: stated once, not warned about.
  const bare = run({ AI_ENABLED: 'true' });
  assert.equal(bare.logs.warn.length, 0);
  assert.match(bare.logs.info.join(' '), /Cloud routing is off/u);
});

// ------------------------------------------------------------- /cloudtest ----

/** A transport stub in the shape `GeminiClient` expects. */
function geminiWith(handler) {
  return new GeminiClient({
    apiKey: KEY,
    model: 'gemini-3.8-flash',
    timeoutMs: 2_000,
    logger: silent,
    fetchImpl: async (url, init) => handler(url, init),
  });
}

function engineWithGemini(client) {
  return new ReplyEngine({
    logger: silent,
    generator: { generate: () => 'generated' },
    settings: {
      aiEnabled: true,
      ollamaModel: 'qwen3.5:4b',
      kynthara: { enabled: false, mode: 'off' },
      knowledgeEnabled: false,
      cloudAiEnabled: true,
      geminiModel: 'gemini-3.8-flash',
      geminiTimeoutMs: 2_000,
    },
    client: { check: async () => ({ ok: false }), chat: async () => { throw new Error('not used'); } },
    cloudClient: client,
  });
}

function interactionFor({ id = 'admin-1', administrator = true } = {}) {
  const calls = { replies: [], edits: 0, deferred: false };
  return {
    calls,
    interaction: {
      user: { id },
      memberPermissions: { has: (flag) => Boolean(administrator) && (flag === 8n || flag === 'Administrator') },
      deferred: false,
      replied: false,
      async deferReply() { calls.deferred = true; },
      async reply(payload) { calls.replies.push(payload); return payload; },
      async editReply(payload) { calls.edits += 1; calls.replies.push(payload); return payload; },
    },
  };
}

test('/cloudtest sends one minimal request and reports success with timing', async () => {
  let body = null;
  const client = geminiWith(async (url, init) => {
    body = JSON.parse(init.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        candidates: [{ content: { role: 'model', parts: [{ text: 'pong' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 },
      }),
    };
  });
  const engine = engineWithGemini(client);
  const report = await engine.cloudTest();

  assert.equal(report.ok, true);
  assert.equal(report.enabled, true);
  assert.equal(report.keyPresent, true);
  assert.equal(report.model, 'gemini-3.8-flash');
  assert.ok(report.ms >= 0);
  assert.equal(report.answerChars, 4);
  assert.deepEqual(body.contents, [{ role: 'user', parts: [{ text: 'ping' }] }], 'the documented generateContent payload');
  assert.ok(!JSON.stringify(report).includes(KEY), 'the key is never in the report');
  assert.equal(engine.getProviderStatus().cloud.probePassed, true);
});

test('/cloudtest diagnoses auth, 429, 5xx and a timeout with the exact code', async () => {
  const cases = [
    ['GEMINI_AUTHENTICATION_ERROR', { ok: false, status: 401, json: async () => ({ error: { status: 'UNAUTHENTICATED', message: 'API key not valid' } }) }],
    ['GEMINI_RATE_LIMITED', { ok: false, status: 429, json: async () => ({ error: { status: 'RESOURCE_EXHAUSTED', message: 'Too many requests' } }) }],
    ['GEMINI_QUOTA_EXCEEDED', { ok: false, status: 429, json: async () => ({ error: { status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota' } }) }],
    ['GEMINI_HTTP_ERROR', { ok: false, status: 500, json: async () => ({ error: { status: 'INTERNAL', message: 'internal' } }) }],
  ];
  for (const [code, response] of cases) {
    const engine = engineWithGemini(geminiWith(async () => response));
    const report = await engine.cloudTest({ timeoutMs: 2_000 });
    assert.equal(report.ok, false, code);
    assert.equal(report.code, code);
    assert.equal(engine.getProviderStatus().cloud.probeReason, code, 'the status reflects the real cause');
  }

  // A timeout is the transport's own abort, not an HTTP status.
  const hanging = geminiWith(async (url, init) => new Promise((resolve, reject) => {
    init.signal?.addEventListener?.('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  }));
  const engine = engineWithGemini(hanging);
  const report = await engine.cloudTest({ timeoutMs: 2_000 });
  assert.equal(report.ok, false);
  assert.equal(report.code, 'GEMINI_TIMEOUT');
});

test('/cloudtest refuses a non-administrator and never calls the provider for them', async () => {
  let asked = 0;
  const engine = makeEngine({}).engine;
  engine.cloud = { configured: true, available: () => true, describe: () => ({ model: 'gemini-3.8-flash' }), check: async () => ({ ok: true }), chat: async () => { asked += 1; return { text: 'pong' }; } };

  const command = createCloudTestCommand({ replyEngine: engine, getOwnerIds: () => [], cooldownMs: 0 });
  const { interaction, calls } = interactionFor({ id: 'member-2', administrator: false });
  await command.execute(interaction);

  assert.equal(asked, 0);
  assert.equal(calls.replies.length, 1);
  assert.match(calls.replies[0].content, /владелец бота или администратор/u);
});

test('/cloudtest answers an administrator and stays rate limited', async () => {
  let asked = 0;
  const engine = makeEngine({}).engine;
  engine.cloud = { configured: true, available: () => true, describe: () => ({ model: 'gemini-3.8-flash' }), check: async () => ({ ok: true }), chat: async () => { asked += 1; return { text: 'pong' }; } };

  const command = createCloudTestCommand({ replyEngine: engine, getOwnerIds: () => ['admin-1'], cooldownMs: 10_000 });
  const first = interactionFor();
  await command.execute(first.interaction);
  assert.equal(asked, 1);
  const text = first.calls.replies.at(-1).content;
  assert.match(text, /ключ загружен: да/u);
  assert.match(text, /запрос прошёл: да/u);
  assert.ok(!text.includes(KEY), 'the command never prints the key');

  const second = interactionFor();
  await command.execute(second.interaction);
  assert.equal(asked, 1, 'a repeated diagnostic inside the window is refused');
  assert.match(second.calls.replies.at(-1).content, /слишком часто/u);
});

test('/cloudtest states a missing key instead of pretending the cloud is fine', async () => {
  const engine = engineWithGemini(new GeminiClient({ apiKey: '', logger: silent, fetchImpl: async () => { throw new Error('not called'); } }));
  const report = await engine.cloudTest();
  assert.equal(report.ok, false);
  assert.equal(report.keyPresent, false);
  assert.equal(report.code, 'GEMINI_NOT_CONFIGURED');
  const text = formatReport(report);
  assert.match(text, /ключ загружен: нет/u);
  assert.match(text, /GEMINI_NOT_CONFIGURED/u);
});

// --------------------------------------------------- one message, one answer ---

function botMessage(id, content = 'фем привет') {
  const calls = { replies: [] };
  return {
    calls,
    message: {
      id,
      author: { id: 'user-9', bot: false, username: 'Tester' },
      member: { displayName: 'Tester' },
      system: false,
      webhookId: null,
      type: 0,
      channelId: 'channel-9',
      content,
      inGuild: () => true,
      createdTimestamp: Date.now(),
      channel: { async sendTyping() {} },
      async reply(payload) { calls.replies.push(payload); return {}; },
    },
  };
}

test('one Discord message id produces exactly one answer, whatever the routing says', async () => {
  let generated = 0;
  const engine = {
    async generate() { generated += 1; return 'один ответ'; },
  };
  const context = {
    settings: { replyDelayMin: 0, replyDelayMax: 0, userCooldownMs: 0, channelCooldownMs: 0 },
    engine,
    cooldowns: new CooldownStore(),
    allowedChannels: new Set(['channel-9']),
    logger: silent,
  };

  const { message, calls } = botMessage('msg-dedup-1');
  await handleMessage(message, context);
  await handleMessage(message, context);

  assert.equal(generated, 1, 'a redelivered event is not a second generation');
  assert.equal(calls.replies.length, 1);
});
