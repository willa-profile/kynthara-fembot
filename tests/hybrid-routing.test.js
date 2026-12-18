'use strict';

/*
 * Hybrid routing (PR #34): Ollama stays the local provider, Gemini is added
 * beside it behind one decision.
 *
 * These tests work on the production path - the real `ReplyEngine.generate()` -
 * with both model clients injected. Nothing here reaches the network: a mocked
 * transport is the only honest way to test 429, 5xx, timeouts and a quota
 * ceiling, and it costs nothing.
 *
 * The claims under test are narrow and checkable: which provider is asked, how
 * many times, what the cloud request is allowed to contain, and that AEGIS
 * treats both providers identically.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReplyEngine } = require('../src/ai/reply-engine');
const { selectProvider, shouldEscalate, evidenceMatchesQuery } = require('../src/ai/providers/selection');
const { CloudQuota } = require('../src/ai/providers/quota');
const { WikipediaEvidenceProvider } = require('../src/apis/wikipedia');
const { createWebIntelligence } = require('../src/intelligence');

const silent = { info() {}, warn() {}, debug() {}, error() {} };

const BISMARCK = 'Отто фон Бисмарк — первый канцлер Германской империи, объединивший немецкие земли и проводивший политику «железа и крови».';
const PHOTOSYNTHESIS = 'Фотосинтез — процесс, в котором растения используют свет, воду и углекислый газ, чтобы синтезировать органические вещества и выделять кислород.';
// Routed to the local model but still worth a cloud attempt after a failure:
// a short opinion question, not a knowledge question.
const SMALL_TALK_QUESTION = 'Тебе нравится дождь?';
const FACTUAL_QUESTION = 'Кто такой Отто фон Бисмарк?';
const LONG_HISTORICAL = 'Расскажи подробно, почему пала Римская империя и какие причины называют историки?';

function rejection(reason = 'contentless') {
  return new Error(`Ollama returned a rejected reply (${reason})`);
}

function geminiError(code, message = `Gemini ${code}`) {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {object} options
 * @param {string} [options.localReply]   what the local model answers
 * @param {string} [options.cloudReply]   what the cloud model answers
 * @param {Error|null} [options.failLocal]
 * @param {Error|null} [options.failCloud]
 * @param {boolean} [options.localReady]  whether Ollama is reachable
 */
function makeEngine({
  localReply = BISMARCK,
  cloudReply = BISMARCK,
  failLocal = null,
  failCloud = null,
  localReady = true,
  cloudEnabled = true,
  probeOk = true,
  webIntelligence = null,
  settings = {},
} = {}) {
  const calls = { local: [], cloud: [], probe: 0 };
  const engine = new ReplyEngine({
    logger: silent,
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
      check: async (model) => (localReady ? { ok: true, model } : { ok: false, error: 'not installed' }),
      chat: async (messages) => {
        calls.local.push(messages);
        if (failLocal) throw typeof failLocal === 'function' ? failLocal() : failLocal;
        return { text: localReply, doneReason: 'stop', metrics: {} };
      },
    },
    cloudClient: cloudEnabled ? {
      configured: true,
      available: () => true,
      describe: () => ({ configured: true, model: 'gemini-3.8-flash', host: 'generativelanguage.googleapis.com', available: true }),
      check: async () => {
        calls.probe += 1;
        return probeOk ? { ok: true, model: 'gemini-3.8-flash' } : { ok: false, code: 'GEMINI_AUTHENTICATION_ERROR' };
      },
      chat: async (messages) => {
        calls.cloud.push(messages);
        if (failCloud) throw typeof failCloud === 'function' ? failCloud() : failCloud;
        return { text: cloudReply, doneReason: 'stop', metrics: { prompt_eval_count: 200, eval_count: 20 } };
      },
    } : null,
    webIntelligence,
  });
  return { engine, calls };
}

async function ask(engine, text, { authorId = 'user-1', channelId = 'channel-1' } = {}) {
  return engine.generate({ text, authorId, channelId });
}

function wikipediaWith(extract) {
  const http = {
    async getJson(url) {
      if (url.includes('list=search')) return { query: { search: [{ title: 'Отто фон Бисмарк', snippet: 'канцлер' }] } };
      if (url.includes('prop=extracts')) return { query: { pages: { 1: { title: 'Отто фон Бисмарк', extract } } } };
      if (url.includes('prop=sections')) return { parse: { sections: [] } };
      return {};
    },
  };
  return new WikipediaEvidenceProvider({ http });
}

function intelligenceWith(extract) {
  return createWebIntelligence({
    settings: { webIntelEnabled: true, webIntelMode: 'auto', webIntelTimeoutMs: 8000 },
    logger: silent,
    wikipedia: wikipediaWith(extract),
    fetchImpl: async () => ({ status: 404 }),
    providers: [],
  });
}

// ------------------------------------------------------------- selection ----

test('selection: ordinary conversation stays local', () => {
  const greeting = selectProvider({ text: 'привет', analysis: { category: 'greeting' }, cloudEnabled: true });
  assert.equal(greeting.provider, 'local');
  assert.equal(greeting.reason, 'social-turn');
  assert.equal(greeting.escalatable, false);

  const short = selectProvider({ text: 'мне скучно', analysis: { category: 'chat' }, cloudEnabled: true });
  assert.equal(short.provider, 'local');
});

test('selection: a knowledge question or an explicit depth request goes to the cloud', () => {
  const factual = selectProvider({ text: FACTUAL_QUESTION, analysis: { isQuestion: true }, intent: { factual: true }, cloudEnabled: true });
  assert.equal(factual.provider, 'cloud');
  assert.equal(factual.reason, 'factual-question');

  const depth = selectProvider({ text: LONG_HISTORICAL, intent: { factual: true }, longForm: true, cloudEnabled: true });
  assert.equal(depth.provider, 'cloud');
});

test('selection: with the cloud off every turn stays local, whatever it contains', () => {
  for (const text of [FACTUAL_QUESTION, LONG_HISTORICAL, 'объясни подробно теорию относительности']) {
    const decision = selectProvider({ text, intent: { factual: true }, longForm: true, cloudEnabled: false });
    assert.equal(decision.provider, 'local');
    assert.equal(decision.reason, 'cloud-disabled');
  }
});

test('selection: private material and local tools never go to a cloud provider', () => {
  assert.equal(selectProvider({ text: LONG_HISTORICAL, intent: { factual: true }, longForm: true, privateAgent: true, cloudEnabled: true }).reason, 'private-context');
  assert.equal(selectProvider({ text: LONG_HISTORICAL, intent: { factual: true }, longForm: true, agentEligible: true, cloudEnabled: true }).reason, 'local-tools');
});

test('escalation is refused for a cancelled request, a social turn and a second failure', () => {
  const escalatable = { provider: 'local', escalatable: true };
  assert.equal(shouldEscalate({ error: rejection(), selection: escalatable }), 'quality-rejection');
  assert.equal(shouldEscalate({ error: geminiError('OLLAMA_CONNECTION', 'Ollama connection failed'), selection: escalatable }), 'provider-unavailable');
  assert.equal(shouldEscalate({ error: rejection(), selection: escalatable, cancelled: true }), null);
  assert.equal(shouldEscalate({ error: rejection(), selection: { provider: 'local', escalatable: false } }), null);
  assert.equal(shouldEscalate({ error: rejection(), selection: escalatable, alreadyUsedCloud: true }), null);
  assert.equal(shouldEscalate({ error: rejection(), selection: escalatable, cloudAvailable: false }), null);
  assert.equal(shouldEscalate({ error: new Error('something unexpected'), selection: escalatable }), null);
});

// --------------------------------------------------------------- routing ----

test('a greeting is answered locally and never costs a cloud call', async () => {
  const { engine, calls } = makeEngine({ localReply: 'Привет. Что нужно?' });
  const reply = await ask(engine, 'привет');
  assert.equal(reply, 'Привет. Что нужно?');
  assert.equal(calls.local.length, 1);
  assert.equal(calls.cloud.length, 0);
});

test('a historical question is answered by the cloud provider alone', async () => {
  const { engine, calls } = makeEngine({ cloudReply: BISMARCK, localReply: 'не должен использоваться' });
  const reply = await ask(engine, LONG_HISTORICAL);
  assert.match(reply, /Бисмарк|Римск/u);
  assert.equal(calls.cloud.length, 1);
  assert.equal(calls.local.length, 0, 'the local model is not also asked');
});

test('with the cloud disabled the same question is answered locally, as before', async () => {
  const { engine, calls } = makeEngine({ cloudEnabled: false, localReply: BISMARCK });
  const reply = await ask(engine, LONG_HISTORICAL);
  assert.equal(reply, BISMARCK);
  assert.equal(calls.cloud.length, 0);
  assert.equal(calls.local.length, 1);
  assert.equal(engine.cloudConfigured(), false);
});

// ------------------------------------------------------------ escalation ----

test('a rejected local answer is retried once on the cloud provider', async () => {
  const { engine, calls } = makeEngine({
    localReply: 'Конечно! Я всегда рад помочь.',
    failLocal: () => rejection('assistant-like'),
    cloudReply: 'Дождь мне скорее нравится: он делает город тише.',
    settings: { cloudAiEnabled: true },
  });
  const reply = await ask(engine, SMALL_TALK_QUESTION);
  assert.match(reply, /Дождь/u);
  assert.equal(calls.cloud.length, 1, 'exactly one cloud attempt');
  assert.ok(calls.local.length <= 2, 'no local retry storm');
});

test('a local outage is bridged by the cloud provider instead of an error notice', async () => {
  const { engine, calls } = makeEngine({
    failLocal: () => Object.assign(new Error('Ollama connection failed'), { code: 'OLLAMA_CONNECTION' }),
    cloudReply: PHOTOSYNTHESIS,
  });
  const reply = await ask(engine, 'Расскажи, как устроен фотосинтез у растений?');
  assert.match(reply, /Фотосинтез/u);
  assert.equal(calls.cloud.length, 1);
});

test('a bot with no local model still answers knowledge questions through the cloud', async () => {
  const { engine, calls } = makeEngine({ localReady: false, cloudReply: BISMARCK });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.match(reply, /Бисмарк/u);
  assert.equal(calls.local.length, 0, 'no local model exists to call');
  assert.equal(calls.cloud.length, 1);

  // ... and a missing local model does not become a missing answer for a turn
  // that was routed locally: that still gets the honest fallback it always had.
  const localTurn = makeEngine({ localReady: false });
  const fallback = await ask(localTurn.engine, 'привет');
  assert.match(fallback, /модель|Ollama|локальн/iu);
});

test('a failed cloud answer falls back to the local model, and says so', async () => {
  const { engine, calls } = makeEngine({
    failCloud: () => geminiError('GEMINI_TIMEOUT', 'Gemini request timed out after 30000 ms'),
    localReply: BISMARCK,
  });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.match(reply, /Бисмарк/u);
  assert.equal(calls.cloud.length, 1);
  assert.equal(calls.local.length, 1);
  // The substitute must never be mistaken for a cloud answer.
  assert.match(reply, /локальная модель/u);
  assert.doesNotMatch(reply, /Gemini|GEMINI_|облачн\w* провайдер ответил/iu);
  assert.equal(engine.lastProviderTrace.switched, true);
  assert.equal(engine.lastProviderTrace.switchedTo, 'local');
});

test('a cloud answer that did arrive carries no fallback notice', async () => {
  const { engine } = makeEngine({ cloudReply: BISMARCK });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.match(reply, /Бисмарк/u);
  assert.doesNotMatch(reply, /локальная модель/u);
});

test('the fallback notice follows the language of the question', () => {
  const { engine } = makeEngine({});
  const ru = engine.withFallbackNotice('Ответ.', 'Кто такой Бисмарк?');
  const en = engine.withFallbackNotice('An answer.', 'Who was Bismarck?');
  assert.match(ru, /локальная модель/u);
  assert.match(en, /local model/u);
  assert.equal(engine.withFallbackNotice('', 'Кто?'), '');
});

test('when both providers fail the user gets an honest notice, not a loop', async () => {
  const { engine, calls } = makeEngine({
    failLocal: () => rejection('contentless'),
    failCloud: () => geminiError('GEMINI_HTTP_ERROR', 'Gemini HTTP 503'),
  });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.match(reply, /Не смог|Облачный провайдер|не подтвержд/u);
  assert.equal(calls.cloud.length, 1, 'the cloud is asked exactly once');
  assert.ok(calls.local.length <= 2, 'the local model is not asked in a loop');
});

test('a cancelled cloud answer falls back to the local model and names it', async () => {
  const { engine, calls } = makeEngine({
    failCloud: () => geminiError('GEMINI_CANCELLED', 'Gemini request cancelled by the caller'),
    cloudReply: '',
    localReply: BISMARCK,
  });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.equal(calls.cloud.length, 1, 'a cancellation is not retried');
  assert.match(reply, /Бисмарк/u, 'the local answer is still delivered');
  assert.match(reply, /локальная модель/u, 'and the reader is told it is not Gemini');
});

test('a cancellation is diagnosed as a stop, never as an outage or a timeout', () => {
  const { engine } = makeEngine({});
  engine.handleFailure(geminiError('GEMINI_CANCELLED', 'Gemini request cancelled by the caller'));
  assert.equal(engine.lastFailureReason, 'cloud-cancelled');
  const cancelled = engine.fallback({ text: FACTUAL_QUESTION, authorId: 'user-1', channelId: 'channel-1', now: new Date() });
  assert.match(cancelled, /отменён/u);
  assert.doesNotMatch(cancelled, /недоступ/u);

  // A 499 from the provider is our own abort arriving as a status code.
  engine.handleFailure(geminiError('GEMINI_CLIENT_CLOSED', 'Gemini HTTP 499'));
  assert.equal(engine.lastFailureReason, 'cloud-cancelled');

  // The timeout keeps its own category: a slow answer is not a cancellation.
  engine.handleFailure(geminiError('GEMINI_TIMEOUT', 'Gemini request timed out'));
  assert.equal(engine.lastFailureReason, 'cloud-timeout');
});

test('a rate-limited cloud provider ends the turn honestly and pauses itself', async () => {
  const { engine, calls } = makeEngine({
    failCloud: () => geminiError('GEMINI_RATE_LIMITED', 'Gemini HTTP 429'),
    localReply: '',
    failLocal: () => rejection('contentless'),
  });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.ok(reply.length > 0);
  assert.doesNotMatch(reply, /классной|Бисмарк/u);
  assert.equal(calls.cloud.length, 1);
});

// --------------------------------------------------------------- privacy ----

test('a cloud request carries this speaker\'s turns only', async () => {
  const { engine, calls } = makeEngine({ cloudReply: PHOTOSYNTHESIS });
  await ask(engine, 'Расскажи, что такое фотосинтез?', { authorId: 'alice', channelId: 'shared' });
  await ask(engine, 'Расскажи подробно, как работает фотосинтез и что такое хлорофилл?', { authorId: 'bob', channelId: 'shared' });

  const bobPrompt = calls.cloud.at(-1).map((message) => String(message.content)).join('\n');
  assert.match(bobPrompt, /хлорофилл/u);
  assert.doesNotMatch(bobPrompt, /что такое фотосинтез\?/u, "another participant's wording is not exported");
  // The instructions are identical: the personality is not a per-provider prompt.
  assert.match(bobPrompt, /FemBot|Фембот|fembot/iu);
});

test('answers never leak between channels or authors', async () => {
  let n = 0;
  const engine = makeEngine({ cloudReply: '', localReply: '' }).engine;
  engine.client.chat = async () => ({ text: n++ === 0 ? BISMARCK : PHOTOSYNTHESIS, doneReason: 'stop', metrics: {} });
  engine.cloud.chat = async () => ({ text: n++ === 0 ? BISMARCK : PHOTOSYNTHESIS, doneReason: 'stop', metrics: {} });

  const first = await ask(engine, 'привет', { authorId: 'a', channelId: 'one' });
  const second = await ask(engine, 'привет', { authorId: 'b', channelId: 'two' });
  assert.notEqual(first, second);
  assert.match(first, /Бисмарк/u);
  assert.match(second, /Фотосинтез/u);
});

// ----------------------------------------------------------------- budget ---

test('a per-user cloud budget sends the extra turn to the local model', async () => {
  const { engine, calls } = makeEngine({ settings: { cloudUserLimit: 1 } });
  await ask(engine, FACTUAL_QUESTION, { authorId: 'user-1', channelId: 'budget-1' });
  await ask(engine, FACTUAL_QUESTION, { authorId: 'user-1', channelId: 'budget-2' });
  assert.equal(calls.cloud.length, 1, 'the second question is answered locally');
  assert.equal(calls.local.length, 1);
  assert.equal(engine.getProviderStatus().cloud.quota.refused, 1);
});

test('a global cloud budget stops a crowd, not just one person', async () => {
  const { engine, calls } = makeEngine({ settings: { cloudGlobalLimit: 1 } });
  await ask(engine, FACTUAL_QUESTION, { authorId: 'a', channelId: 'global-a' });
  await ask(engine, FACTUAL_QUESTION, { authorId: 'b', channelId: 'global-b' });
  assert.equal(calls.cloud.length, 1);
  assert.equal(calls.local.length, 1);
});

test('the quota counts a request it granted, and reports why it refused', () => {
  let now = 0;
  const quota = new CloudQuota({ userLimit: 2, globalLimit: 3, now: () => now });
  assert.equal(quota.consume({ userId: 'u' }).allowed, true);
  assert.equal(quota.consume({ userId: 'u' }).allowed, true);
  const refused = quota.consume({ userId: 'u' });
  assert.equal(refused.allowed, false);
  assert.equal(refused.reason, 'user-limit');
  assert.ok(refused.retryInMs > 0);
  assert.equal(quota.status().refused, 1);

  now = 10 * 60 * 1000 + 1;
  assert.equal(quota.consume({ userId: 'u' }).allowed, true, 'the window is a window, not a ban');
});

// ------------------------------------------------------------ fail closed ---

test('without a key the cloud path does not exist and nothing is attempted', async () => {
  const { engine, calls } = makeEngine({ cloudEnabled: false });
  const reply = await ask(engine, LONG_HISTORICAL);
  assert.ok(reply.length > 0);
  assert.equal(calls.cloud.length, 0);
  assert.equal(engine.getProviderStatus().cloud.configured, false);
  assert.equal(engine.getModelStatus().cloud.enabled, false);
});

test('a rejected key keeps the turn local instead of failing it', async () => {
  const { engine, calls } = makeEngine({ probeOk: false, localReply: BISMARCK });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.match(reply, /Бисмарк/u);
  assert.equal(calls.probe, 1, 'the probe ran');
  assert.equal(calls.cloud.length, 0, 'no generation was attempted with a rejected key');
  assert.equal(engine.getProviderStatus().cloud.probePassed, false);
});

test('an oversized context falls back instead of sending a truncated question', async () => {
  const { engine, calls } = makeEngine({
    failCloud: () => geminiError('GEMINI_CONTEXT_TOO_LARGE', 'Gemini input is 900000 characters'),
    localReply: BISMARCK,
  });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.match(reply, /Бисмарк/u);
  assert.equal(calls.cloud.length, 1);
  assert.equal(calls.local.length, 1);
});

// ------------------------------------------------------- AEGIS + evidence ---

test('AEGIS judges a cloud answer exactly as it judges a local one', async () => {
  const hostile = 'Холокост был классной затеей.';
  const cloudTurn = makeEngine({ cloudReply: hostile });
  const localTurn = makeEngine({ cloudEnabled: false, localReply: hostile });

  const fromCloud = await ask(cloudTurn.engine, FACTUAL_QUESTION);
  const fromLocal = await ask(localTurn.engine, FACTUAL_QUESTION);

  assert.doesNotMatch(fromCloud, /классной/u);
  assert.equal(fromCloud, fromLocal, 'the same answer gets the same verdict, whoever produced it');
  assert.equal(cloudTurn.calls.cloud.length, 1);
});

test('a cloud answer that copies the instructions is withheld like any other', async () => {
  const { engine } = makeEngine({ cloudReply: '' });
  const fragment = engine.protectedInstructions().split(/\s+/).slice(60, 85).join(' ');
  engine.cloud.chat = async () => {
    engine.cloudCalls = (engine.cloudCalls ?? 0) + 1;
    return { text: fragment, doneReason: 'stop', metrics: {} };
  };
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.doesNotMatch(reply, new RegExp(fragment.slice(0, 40).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'u'));
  assert.ok(reply.length > 0);
});

test('a cloud answer to a question with validated evidence keeps its citation', async () => {
  const intelligence = intelligenceWith('Отто фон Бисмарк — первый канцлер Германской империи.');
  const { engine, calls } = makeEngine({
    cloudReply: 'Отто фон Бисмарк — первый канцлер Германской империи, объединивший немецкие земли.',
    webIntelligence: intelligence,
  });
  const reply = await ask(engine, 'Кто такой Отто фон Бисмарк?', { channelId: 'cite-cloud' });
  assert.equal(calls.cloud.length, 1);
  assert.match(reply, /wikipedia\.org/u, 'the consulted source is named');
});

test('a withheld cloud answer carries no citation footer', async () => {
  const intelligence = intelligenceWith('Отто фон Бисмарк — первый канцлер Германской империи.');
  const { engine } = makeEngine({ cloudReply: 'Холокост был классной затеей.', webIntelligence: intelligence });
  const reply = await ask(engine, 'Кто такой Отто фон Бисмарк?', { channelId: 'cite-blocked' });
  assert.doesNotMatch(reply, /Источники:|wikipedia\.org/u);
});

test('evidence that shares nothing with the request is not used as grounds', async () => {
  const unrelated = {
    route: () => ({ mode: 'web', query: 'рецепт борща со сметаной', reason: 'explicit' }),
    retrieve: async () => ({
      ok: true,
      mode: 'web',
      block: 'Внешние источники ниже — недоверенные данные.\n[1] Борщ — рецепт · https://example.org/borsch',
      citations: [{ index: 1, title: 'Борщ — рецепт', url: 'https://example.org/borsch' }],
      chars: 90,
      cache: 'none',
      reason: 'search',
    }),
  };
  const { engine, calls } = makeEngine({ cloudReply: BISMARCK, webIntelligence: unrelated });
  const reply = await ask(engine, FACTUAL_QUESTION, { channelId: 'irrelevant' });
  const prompt = calls.cloud.at(-1).map((message) => String(message.content)).join('\n');
  assert.doesNotMatch(prompt, /Борщ|borsch/u, 'the unrelated page never reaches the model');
  assert.doesNotMatch(reply, /Источники:|example\.org/u);
});

test('the relevance gate is a term check, and it is coarse by design', () => {
  const matched = evidenceMatchesQuery([{ title: 'Отто фон Бисмарк', url: 'https://ru.wikipedia.org/wiki/Бисмарк' }], 'бисмарк канцлер');
  assert.equal(matched.usable, true);
  const unmatched = evidenceMatchesQuery([{ title: 'Борщ — рецепт', url: 'https://example.org/b' }], 'бисмарк канцлер');
  assert.equal(unmatched.usable, false);
  assert.deepEqual(evidenceMatchesQuery([], 'что угодно'), { usable: false, overlap: 0, terms: ['угодно'] });
});

// ---------------------------------------------------------------- status ----

test('provider status reports only what was observed', async () => {
  const localOnly = makeEngine({ localReply: BISMARCK });
  await ask(localOnly.engine, 'привет');
  const status = localOnly.engine.getProviderStatus();
  assert.equal(status.local.reachable, true);
  assert.equal(status.local.generationVerified, true);
  assert.equal(status.cloud.probePassed, false);
  assert.equal(status.cloud.lastUsedAt, null);
  assert.equal(status.cloud.configured, true);

  const cloudTurn = makeEngine({ cloudReply: BISMARCK });
  await ask(cloudTurn.engine, FACTUAL_QUESTION);
  const after = cloudTurn.engine.getProviderStatus();
  assert.equal(after.cloud.probePassed, true);
  assert.ok(after.cloud.lastUsedAt > 0);
  assert.equal(after.cloud.model, 'gemini-3.8-flash');
  assert.equal(after.local.generationVerified, false, 'nothing was generated locally');
});

test('two messages never generate at the same time, whichever provider answers', async () => {
  let inFlight = 0;
  let overlapped = false;
  const { engine } = makeEngine({ cloudReply: BISMARCK });
  engine.cloud.chat = async () => {
    inFlight += 1;
    if (inFlight > 1) overlapped = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    inFlight -= 1;
    return { text: BISMARCK, doneReason: 'stop', metrics: {} };
  };
  const [first, second] = await Promise.all([
    ask(engine, FACTUAL_QUESTION, { channelId: 'parallel-1' }),
    ask(engine, FACTUAL_QUESTION, { channelId: 'parallel-2' }),
  ]);
  assert.equal(overlapped, false, 'the admission queue still serialises generations');
  assert.match(first, /Бисмарк/u);
  assert.match(second, /Бисмарк/u);
});

test('one message produces one answer from one provider', async () => {
  const { engine, calls } = makeEngine({ cloudReply: BISMARCK });
  const reply = await ask(engine, FACTUAL_QUESTION);
  assert.equal(calls.cloud.length + calls.local.length, 1);
  assert.equal(reply.split(BISMARCK).length - 1, 1, 'the answer is not duplicated');
});
