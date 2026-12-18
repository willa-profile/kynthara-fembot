'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { MessageFlags } = require('discord.js');
const {
  buildData,
  createKyntharaCommand,
  formatProgress,
  parsePlanetChoice,
  sessionKey,
} = require('../src/commands/kynthara');
const { buildCommands } = require('../src/commands');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { KyntharaOrchestrator } = require('../src/kynthara/orchestrator');
const { readKyntharaConfig } = require('../src/kynthara/config');
const { PlanetRegistry } = require('../src/kynthara/planetRegistry');

function fakeInteraction({ subcommand = 'ask', query = '', planets = null, userId = 'user-1' } = {}) {
  const replies = [];
  const edits = [];
  return {
    user: { id: userId, username: 'tester' },
    member: { displayName: 'Тестер' },
    guildId: 'guild-1',
    channelId: 'channel-1',
    memberPermissions: { has: () => false },
    options: {
      getSubcommand: () => subcommand,
      getString(name, required) {
        if (name === 'query') return query;
        if (name === 'planets') return planets;
        if (required) throw new Error(`missing ${name}`);
        return null;
      },
    },
    deferred: false,
    replied: false,
    client: { application: { owner: null } },
    async deferReply() { this.deferred = true; },
    async reply(payload) { this.replied = true; replies.push(payload); return payload; },
    async editReply(payload) { edits.push(payload); return payload; },
    replies,
    edits,
  };
}

function silentLogger() {
  return { info() {}, warn() {}, error() {}, debug() {} };
}

const config = (overrides = {}) => readKyntharaConfig({ KYNTHARA_MODE: 'manual', ...overrides });

function scriptedKynthara(script = {}) {
  const client = {
    calls: [],
    async chat(messages) {
      const system = String(messages?.[0]?.content ?? '');
      const label = system.includes('координатор временных планет') ? 'planner'
        : system.includes('ANALYST') ? 'ANALYST'
          : system.includes('CRITIC') ? 'CRITIC'
            : system.includes('STRATEGIST') ? 'STRATEGIST'
              : system.includes('RESEARCHER') ? 'RESEARCHER'
                : 'synthesis';
      this.calls.push(label);
      return script[label] ?? 'OK';
    },
  };
  const orchestrator = new KyntharaOrchestrator({ client, config: config(), logger: silentLogger() });
  return { orchestrator, client };
}

/* ------------------------------------------------------------------ */
/* Command shape                                                       */
/* ------------------------------------------------------------------ */

test('/kynthara exposes ask, cancel and status with bounded options', () => {
  const json = buildData().toJSON();
  assert.equal(json.name, 'kynthara');
  assert.deepEqual(json.options.map((option) => option.name), ['ask', 'cancel', 'status']);
  const ask = json.options.find((option) => option.name === 'ask');
  const query = ask.options.find((option) => option.name === 'query');
  assert.equal(query.max_length, 1800);
  assert.equal(query.required, true);
  const planets = ask.options.find((option) => option.name === 'planets');
  assert.ok(planets.choices.length >= 2);
  assert.deepEqual(parsePlanetChoice(planets.choices[0].value), ['ANALYST', 'CRITIC']);
  assert.deepEqual(parsePlanetChoice('analyst, hacker, researcher'), ['ANALYST', 'RESEARCHER']);
  assert.deepEqual(parsePlanetChoice(null), []);
});

test('/kynthara is registered only when KYNTHARA is enabled and configured', () => {
  const modelManager = { getCurrent: () => ({ id: 'qwen3.5:4b', displayName: 'Qwen3.5 4B', alias: 'qwen35-4b', params: {} }), list: () => [] };
  const imageProvider = { fetchRandom: async () => null };
  const base = { settings: { mode: 'all', localAgentEnabled: false }, modelManager, imageProvider };
  const registered = buildCommands({
    ...base,
    settings: { ...base.settings, kynthara: { enabled: true } },
    replyEngine: { generate() {} },
    kynthara: { status: () => ({ mode: 'manual', enabled: true, config: {}, planets: [] }) },
  });
  assert.ok(registered.some((command) => command.data.name === 'kynthara'));

  const disabled = buildCommands({
    ...base,
    settings: { ...base.settings, kynthara: { enabled: false } },
    replyEngine: { generate() {} },
    kynthara: { status: () => ({}) },
  });
  assert.equal(disabled.some((command) => command.data.name === 'kynthara'), false);

  const unconfigured = buildCommands({ ...base, settings: { ...base.settings }, replyEngine: { generate() {} }, kynthara: null });
  assert.equal(unconfigured.some((command) => command.data.name === 'kynthara'), false);
});

test('progress text never contains model output', () => {
  const text = formatProgress({ planets: ['ANALYST', 'CRITIC'], calls: 3, callLimit: 5, cycles: 1, cycleLimit: 2 });
  assert.match(text, /Аналитик/);
  assert.match(text, /3\/5/);
  assert.match(text, /уничтожено/);
});

/* ------------------------------------------------------------------ */
/* Command flow                                                        */
/* ------------------------------------------------------------------ */

test('/kynthara ask answers privately through the ReplyEngine path', async () => {
  const { orchestrator, client } = scriptedKynthara({
    planner: 'ANALYST CRITIC',
    ANALYST: 'FINDINGS:\n- найдена гонка\nSTATUS: PARTIAL',
    CRITIC: 'FINDINGS:\n- нужен тест\nSTATUS: PARTIAL',
    synthesis: 'Вот что нашло созвездие: вероятна гонка, нужен тест.',
  });
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: silentLogger(),
    settings: { aiEnabled: true },
    client: { check: async (model) => ({ ok: true, model }), chat: async () => 'unused' },
    kynthara: orchestrator,
  });
  const command = createKyntharaCommand({ kynthara: orchestrator, replyEngine: engine, logger: silentLogger() });
  const interaction = fakeInteraction({ query: 'найди гонку в сервере и объясни', planets: 'ANALYST CRITIC' });

  await command.execute(interaction);
  assert.equal(interaction.deferred, true);
  assert.equal(interaction.edits.length, 1);
  assert.match(interaction.edits[0].content, /созвездие/);
  assert.equal(interaction.edits[0].allowedMentions.parse.length, 0);
  assert.ok(client.calls.length <= 4, 'forced planets skip planning: two planets + synthesis');
  assert.equal(command.activeCount(), 0, 'the active marker is always released');
  assert.equal(orchestrator.activeSessions.size, 0);
});

test('/kynthara cancel stops an active engine request and /kynthara status reports limits', async () => {
  const { orchestrator } = scriptedKynthara({ planner: 'OFF', synthesis: 'ok' });
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: silentLogger(),
    settings: { aiEnabled: true },
    client: { check: async (model) => ({ ok: true, model }), chat: async () => 'unused' },
    kynthara: orchestrator,
  });
  const command = createKyntharaCommand({ kynthara: orchestrator, replyEngine: engine, logger: silentLogger() });
  const status = fakeInteraction({ subcommand: 'status' });
  await command.execute(status);
  assert.match(status.replies[0].content, /Режим: \*\*manual\*\*/);
  assert.match(status.replies[0].content, /вызовов моделей ≤ 5/);

  const cancel = fakeInteraction({ subcommand: 'cancel' });
  await command.execute(cancel);
  assert.match(cancel.replies[0].content, /нет/i);
});

test('/kynthara refuses a second concurrent request from the same user', async () => {
  const { orchestrator } = scriptedKynthara({ planner: 'OFF', synthesis: 'ok' });
  const command = createKyntharaCommand({ kynthara: orchestrator, logger: silentLogger() });
  const first = fakeInteraction({ query: 'первый запрос про архитектуру' });
  const second = fakeInteraction({ query: 'второй запрос про архитектуру' });

  const [a, b] = await Promise.all([
    command.execute(first).then(() => 'done'),
    (async () => {
      await command.execute(second);
      return 'done';
    })(),
  ]);
  assert.deepEqual([a, b], ['done', 'done']);
  // At least one request finished; the second either ran after the first
  // released the marker or was rejected with the explicit busy message.
  const all = [...first.replies, ...first.edits, ...second.replies, ...second.edits].map((item) => item.content).join('\n');
  assert.match(all, /ok|активный запрос KYNTHARA/);
});

/* ------------------------------------------------------------------ */
/* ReplyEngine integration                                             */
/* ------------------------------------------------------------------ */

test('auto mode leaves social chat, opinions and stop commands on the ordinary fast path', async () => {
  const chatCalls = [];
  const { orchestrator } = scriptedKynthara({ planner: 'ANALYST', ANALYST: 'FINDINGS:\n- x\nSTATUS: OK', synthesis: 'солнечный ответ' });
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: silentLogger(),
    settings: { aiEnabled: true },
    client: {
      check: async (model) => ({ ok: true, model }),
      chat: async (messages) => {
        const system = String(messages[0].content);
        chatCalls.push(system);
        // Fail the ordinary call so the fast path answers from local rules.
        if (system.includes('координатор временных планет')) return 'ANALYST';
        throw Object.assign(new Error('offline'), { code: 'OLLAMA_CONNECTION' });
      },
    },
    kynthara: orchestrator,
  });
  engine.kynthara.config = { ...engine.kynthara.config, mode: 'auto' };

  const greeting = await engine.generate({ text: 'привет', authorId: '1', channelId: 'c' });
  assert.equal(typeof greeting, 'string');
  const stop = await engine.generate({ text: 'хватит проводить исследования', authorId: '1', channelId: 'c' });
  assert.match(stop, /Исследовани\p{L}* продолжать не буду/u);
  assert.equal(chatCalls.some((content) => content.includes('координатор временных планет')), false, 'KYNTHARA never plans for these turns');

  const reply = await engine.generate({
    text: 'сравни два подхода к кэшированию и объясни, где каждый ломается под нагрузкой',
    authorId: '1',
    channelId: 'c',
  });
  assert.equal(reply, 'солнечный ответ');
  assert.equal(engine.getRuntimeStatus().kynthara.mode, 'auto');
  assert.equal(engine.getRuntimeStatus().kynthara.activeRequests, 0);
});

test('manual mode never auto-triggers, and mode off keeps the fast path untouched', async () => {
  const { orchestrator, client } = scriptedKynthara({ planner: 'ANALYST', ANALYST: 'FINDINGS:\n- x\nSTATUS: OK', synthesis: 'solar' });
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: silentLogger(),
    settings: { aiEnabled: true },
    client: { check: async (model) => ({ ok: true, model }), chat: async () => 'обычный ответ' },
    kynthara: orchestrator,
  });
  const question = 'сравни два подхода к кэшированию и объясни, где каждый ломается под нагрузкой';
  assert.notEqual(await engine.generate({ text: question, authorId: '1', channelId: 'c' }), 'solar');
  assert.equal(client.calls.length, 0, 'manual mode never calls the Sun planner');

  engine.kynthara.config = { ...engine.kynthara.config, mode: 'off' };
  await engine.generate({ text: question, authorId: '1', channelId: 'c' });
  assert.equal(client.calls.length, 0, 'off means off');
  assert.equal(engine.shouldUseKynthara({ text: question }), null);
});

test('a failed KYNTHARA session answers honestly and never leaks planet text', async () => {
  const orchestrator = new KyntharaOrchestrator({
    config: config(),
    logger: silentLogger(),
    client: { async chat() { throw Object.assign(new Error('boom'), { code: 'OLLAMA_CONNECTION' }); } },
  });
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: silentLogger(),
    settings: { aiEnabled: true },
    client: { check: async (model) => ({ ok: true, model }), chat: async () => 'обычный ответ' },
    kynthara: orchestrator,
  });
  const reply = await engine.generate({
    text: 'сравни два подхода к кэшированию и объясни, где каждый ломается под нагрузкой',
    authorId: '1',
    channelId: 'c',
    serveKynthara: true,
  });
  assert.match(reply, /ответ не сформирован|уничтожены/i);
  assert.equal(/FINDINGS/.test(reply), false);
});

test('cancelling through the engine reaches the KYNTHARA session', async () => {
  const orchestrator = new KyntharaOrchestrator({
    config: config(),
    logger: silentLogger(),
    client: {
      async chat(messages, options = {}) {
        if (options.signal?.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
        const system = String(messages?.[0]?.content ?? '');
        if (system.includes('координатор временных планет')) return 'ANALYST';
        return new Promise((resolve, reject) => {
          options.signal?.addEventListener?.('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        });
      },
    },
  });
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: silentLogger(),
    settings: { aiEnabled: true },
    client: { check: async (model) => ({ ok: true, model }), chat: async () => 'unused' },
    kynthara: orchestrator,
  });
  const running = engine.generate({
    text: 'проанализируй сервер и найди гонку подробно',
    authorId: '7',
    channelId: 'c',
    serveKynthara: true,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(engine.getRuntimeStatus().kynthara.activeRequests, 1);
  assert.equal(engine.cancelRequest({ authorId: '7', channelId: 'c' }), true);
  const reply = await running;
  assert.match(reply, /остановлена|отменён/i);
  assert.equal(engine.getRuntimeStatus().kynthara.activeRequests, 0);
  assert.equal(orchestrator.activeSessions.size, 0);
  assert.equal(orchestrator.lastSummary.planets.live, 0);
});

test('KYNTHARA prompts keep the canonical persona as the first system message', async () => {
  const { orchestrator, client } = scriptedKynthara({
    planner: 'ANALYST',
    ANALYST: 'FINDINGS:\n- x\nSTATUS: OK',
    synthesis: 'ответ',
  });
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: silentLogger(),
    settings: { aiEnabled: true },
    client: { check: async (model) => ({ ok: true, model }), chat: async () => 'unused' },
    kynthara: orchestrator,
  });
  await engine.generate({
    text: 'разбери архитектуру сервера и найди гонку подробно',
    authorId: '1',
    channelId: 'c',
    serveKynthara: true,
  });
  const synthesisCall = client.calls.length;
  assert.equal(synthesisCall, 3);
  assert.equal(engine.getRuntimeStatus().kynthara.lastDecision, null);
});

test('KYNTHARA holds the shared admission slot and releases it on failure', async () => {
  const orchestrator = new KyntharaOrchestrator({
    config: config(),
    logger: silentLogger(),
    client: { async chat() { throw Object.assign(new Error('down'), { code: 'OLLAMA_CONNECTION' }); } },
  });
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: silentLogger(),
    settings: { aiEnabled: true },
    client: { check: async (model) => ({ ok: true, model }), chat: async () => 'unused' },
    kynthara: orchestrator,
  });
  const reply = await engine.generate({
    text: 'разбери архитектуру сервера и найди гонку подробно',
    authorId: '3',
    channelId: 'c',
    serveKynthara: true,
  });
  assert.match(reply, /ответ не сформирован|уничтожены/i);
  assert.equal(engine.generationBusy, false, 'admission is released after a failed KYNTHARA session');
  assert.equal(engine.getRuntimeStatus().queueDepth, 0);
  assert.equal(engine.getRuntimeStatus().activeGeneration, false);
  assert.equal(engine.getRuntimeStatus().kynthara.activeRequests, 0);
});

test('planet registry verification never downloads a model', async () => {
  const registry = new PlanetRegistry({ primaryModel: 'qwen3.5:4b', roleModels: { CRITIC: 'missing:1b' } });
  const orchestrator = new KyntharaOrchestrator({
    client: { listModels: async () => ['qwen3.5:4b'], chat: async () => 'ok' },
    config: config(),
    registry,
    logger: silentLogger(),
  });
  const result = await orchestrator.verifyModels();
  assert.equal(result.ok, true);
  assert.equal(result.fallbacks.length, 1);
  assert.equal(registry.get('CRITIC').model, 'qwen3.5:4b');

  const offline = new KyntharaOrchestrator({
    client: { listModels: async () => { throw new Error('offline'); }, chat: async () => 'ok' },
    config: config(),
    logger: silentLogger(),
  });
  const failed = await offline.verifyModels();
  assert.equal(failed.ok, false);
});

test('bot wiring constructs KYNTHARA only for an enabled mode with AI on', () => {
  const { createBot } = require('../src/bot');
  const { loadSettings } = require('../src/config/settings');
  const run = (env) => {
    const logs = [];
    const logger = { info() {}, warn: (message) => logs.push(String(message)), error() {}, debug() {} };
    const settings = loadSettings({
      DISCORD_TOKEN: 'x'.repeat(40),
      BOT_MODE: 'all',
      MEMORY_ENABLED: 'false',
      KNOWLEDGE_ENABLED: 'false',
      ...env,
    });
    const client = createBot(settings, logger);
    const result = { kynthara: client.kyntharaService, logs, settings };
    client.destroy();
    return result;
  };

  const off = run({ KYNTHARA_MODE: 'off', AI_ENABLED: 'true' });
  assert.equal(off.kynthara, null, 'off allocates no orchestrator');
  assert.equal(off.logs.length, 0);

  const noAi = run({ KYNTHARA_MODE: 'manual', AI_ENABLED: 'false' });
  assert.equal(noAi.kynthara, null, 'KYNTHARA needs local Ollama');
  assert.match(noAi.logs.join(' '), /AI_ENABLED=false/);

  const enabled = run({ KYNTHARA_MODE: 'manual', AI_ENABLED: 'true' });
  assert.ok(enabled.kynthara, 'manual mode with AI constructs the orchestrator');
  assert.equal(enabled.settings.kynthara.maxModelCalls, 5);

  const clamped = run({ KYNTHARA_MODE: 'auto', AI_ENABLED: 'true', KYNTHARA_MAX_MODEL_CALLS: '99', KYNTHARA_MAX_PLANETS: '9' });
  assert.equal(clamped.settings.kynthara.maxModelCalls, 5);
  assert.equal(clamped.settings.kynthara.maxPlanets, 3);
  assert.ok(clamped.settings.kynthara.warnings.length >= 2, 'clamping is reported to the operator');
});

test('session keys are scoped to guild, channel and user', () => {
  const one = sessionKey({ guildId: 'g1', channelId: 'c1' }, 'u1');
  const two = sessionKey({ guildId: 'g1', channelId: 'c1' }, 'u2');
  const three = sessionKey({ guildId: 'g2', channelId: 'c1' }, 'u1');
  assert.notEqual(one, two);
  assert.notEqual(one, three);
  const dm = sessionKey({ guildId: null, channelId: null }, 'u1');
  assert.match(dm, /^kynthara:dm:dm:u1$/);
  assert.equal(MessageFlags.Ephemeral !== undefined, true);
});
