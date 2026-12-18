'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { OllamaClient } = require('../src/ai/ollama');
const { ModelManager } = require('../src/ai/modelManager');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator, createSeededRandom } = require('../src/generator');
const { handleMessage } = require('../src/bot');
const { CooldownStore } = require('../src/utils/limits');
const { createModelCommand, formatRuntimeStatus } = require('../src/commands/model');

const NOW = new Date(2026, 10, 26, 12, 0, 0);
const GEMMA = 'huihui_ai/gemma3-abliterated:1b';
const QWEN = 'qwen2.5:1.5b';
const TEMPLATE_MARKERS = /обнимашк|ня-ня|расскажи ещё|звучит знакомо|как интересно|я весь внимание|принято!/i;

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function makeLogger() {
  const logs = [];
  const push = (level) => (message) => logs.push({ level, message: String(message) });
  return { logs, error: push('error'), warn: push('warn'), info: push('info'), debug: push('debug') };
}

async function startOllama(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      requests.push({ url: req.url, method: req.method, body });
      handler({ req, res, body, requests });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function json(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function defaultHandler({ req, res, body, requests }) {
  if (req.url === '/api/tags') {
    json(res, 200, { models: [{ name: QWEN }, { name: GEMMA }] });
    return;
  }
  if (req.url === '/api/generate') {
    json(res, 200, {});
    return;
  }
  if (req.url === '/api/chat') {
    const chats = requests.filter((entry) => entry.url === '/api/chat');
    const answers = [
      'Бобби Фишер — американский шахматист, 11-й чемпион мира. В 1972 году победил Бориса Спасского.',
      'Биньямин Нетаньяху — израильский политик, премьер-министр Израиля.',
      'Нет, я не согласен: аргумент про Worker Threads не доказывает, что event loop блокируется.',
    ];
    json(res, 200, { message: { content: answers[Math.min(chats.length - 1, answers.length - 1)] } });
    return;
  }
  json(res, 404, { error: 'unknown endpoint' });
}

async function makeEngine({ baseUrl, model = GEMMA, settings = {}, logger = quietLogger } = {}) {
  const client = new OllamaClient({
    baseUrl,
    model,
    timeoutMs: 3000,
    aiNumPredict: 180,
  });
  const storage = { load: () => ({}), save() {} };
  const manager = new ModelManager({
    client,
    storage,
    logger,
    defaultId: model,
    envModel: model,
  });
  await manager.initialize();
  const engine = new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(11) }),
    settings: {
      aiEnabled: true,
      ollamaModel: model,
      aiTimeoutMs: 3000,
      aiNumPredict: 180,
      aiHistoryMessages: 8,
      knowledgeEnabled: false,
      truthCheckEnabled: false,
      ...settings,
    },
    logger,
    client,
    modelManager: manager,
  });
  return { engine, client, manager };
}

function chatBodies(requests) {
  return requests.filter((entry) => entry.url === '/api/chat').map((entry) => entry.body);
}

function discordContext(engine, logger = quietLogger) {
  return {
    settings: {
      replyDelayMin: 0,
      replyDelayMax: 0,
      userCooldownMs: 0,
      channelCooldownMs: 0,
    },
    generator: new FembotGenerator({ rng: createSeededRandom(3) }),
    engine,
    cooldowns: new CooldownStore(),
    allowedChannels: new Set(['channel-regression']),
    logger,
  };
}

function makeMessage(content) {
  const replies = [];
  return {
    replies,
    message: {
      content,
      author: { id: 'user-1', bot: false, username: 'Tester' },
      member: { displayName: 'Tester' },
      system: false,
      webhookId: null,
      inGuild: () => true,
      type: 0,
      channelId: 'channel-regression',
      channel: { async sendTyping() {} },
      async reply(payload) { replies.push(payload); return {}; },
    },
  };
}

test('a direct Bobby Fischer question is sent to the selected model and answered', async () => {
  const ollama = await startOllama(defaultHandler);
  try {
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl });
    const reply = await engine.generate({
      text: 'Кто такой Бобби Фишер?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'bobby',
      now: NOW,
    });

    assert.match(reply, /Бобби Фишер/);
    assert.match(reply, /шахматист|чемпион мира/i);
    const bodies = chatBodies(ollama.requests);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].model, GEMMA);
    assert.equal(bodies[0].stream, false);
    assert.equal(bodies[0].think, false);
    assert.equal(bodies[0].messages[0].role, 'system');
    assert.match(bodies[0].messages.at(-1).content, /Бобби Фишер/);
    assert.equal(bodies[0].options.num_ctx, 4096);
  } finally {
    await ollama.close();
  }
});

test('short entity follow-ups are resolved through the actual HTTP path', async () => {
  const ollama = await startOllama(defaultHandler);
  try {
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl });
    const first = makeMessage('фем, кто такой Бобби Фишер?');
    await handleMessage(first.message, discordContext(engine));

    const second = makeMessage('А Нетаньяху?');
    await handleMessage(second.message, discordContext(engine));

    assert.equal(second.replies.length, 1, 'a short follow-up must not be ignored');
    assert.match(second.replies[0].content, /Нетаньяху/);
    assert.doesNotMatch(second.replies[0].content, TEMPLATE_MARKERS);

    const bodies = chatBodies(ollama.requests);
    assert.equal(bodies.length, 2);
    assert.match(bodies[1].messages[0].content, /Короткое уточнение после вопроса: кто такой Бобби Фишер/);
    assert.match(bodies[1].messages.at(-1).content, /Нетаньяху/);
    assert.ok(bodies[1].messages.some((message) => message.role === 'assistant' && /Бобби Фишер/.test(message.content)));
  } finally {
    await ollama.close();
  }
});

test('"Нетаньяху — это кто?" is a factual question, not a bare echo', async () => {
  const ollama = await startOllama(({ req, res, body }) => {
    if (req.url === '/api/tags') return json(res, 200, { models: [{ name: GEMMA }] });
    if (req.url === '/api/chat') {
      return json(res, 200, {
        message: { content: 'Биньямин Нетаньяху — израильский политик и премьер-министр.' },
      });
    }
    return json(res, 200, {});
  });
  try {
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl });
    const reply = await engine.generate({
      text: 'Нетаньяху — это кто?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'netanyahu-direct',
      now: NOW,
    });

    assert.match(reply, /Нетаньяху/);
    assert.match(reply, /политик|премьер/i);
    assert.equal(chatBodies(ollama.requests).length, 1);
  } finally {
    await ollama.close();
  }
});

test('a complaint about a skipped answer recovers the earlier question', async () => {
  let chatCount = 0;
  const ollama = await startOllama(({ req, res }) => {
    if (req.url === '/api/tags') return json(res, 200, { models: [{ name: QWEN }, { name: GEMMA }] });
    if (req.url === '/api/chat') {
      chatCount += 1;
      const content = chatCount === 1
        ? 'Бобби Фишер — американский шахматист, 11-й чемпион мира. В 1972 году победил Бориса Спасского.'
        : 'Бобби Фишер был американским шахматистом и чемпионом мира; в 1972 году он обыграл Спасского.';
      return json(res, 200, { message: { content } });
    }
    return json(res, 200, {});
  });
  try {
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl });
    await engine.generate({
      text: 'кто такой бобби фишер?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'unanswered',
      now: NOW,
    });
    const reply = await engine.generate({
      text: 'ты не ответил на мой вопрос',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'unanswered',
      now: new Date(NOW.getTime() + 1000),
    });

    assert.match(reply, /Нетаньяху|Фишер|политик|шахматист/i);
    const bodies = chatBodies(ollama.requests);
    assert.equal(bodies.length, 2);
    assert.match(bodies[1].messages[0].content, /Бобби Фишер|Незавершённый вопрос/);
  } finally {
    await ollama.close();
  }
});

test('disagreement and an angry follow-up do not produce an echo or a template', async () => {
  const ollama = await startOllama(defaultHandler);
  try {
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl });
    await engine.generate({
      text: 'кто такой бобби фишер?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'disagree',
      now: NOW,
    });
    const disagreement = makeMessage('фем, я не согласен с тобой');
    await handleMessage(disagreement.message, discordContext(engine));
    const angry = makeMessage('да иди нахуй фем. ты опять не ответил');
    await handleMessage(angry.message, discordContext(engine));

    for (const call of [disagreement, angry]) {
      assert.equal(call.replies.length, 1);
      const content = call.replies[0].content;
      assert.doesNotMatch(content, TEMPLATE_MARKERS);
      assert.notEqual(content.toLowerCase(), call.message.content.toLowerCase());
    }
    assert.equal(chatBodies(ollama.requests).length, 3);
  } finally {
    await ollama.close();
  }
});

test('history stays in the request within the configured limit', async () => {
  const ollama = await startOllama(defaultHandler);
  try {
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl, settings: { aiHistoryMessages: 4 } });
    for (let index = 0; index < 5; index += 1) {
      await engine.generate({
        text: index === 0 ? 'кто такой бобби фишер?' : `уточнение ${index}`,
        authorName: 'Алекс',
        authorId: '1',
        channelId: 'history-limit',
        now: new Date(NOW.getTime() + index * 1000),
      });
    }

    const last = chatBodies(ollama.requests).at(-1).messages;
    assert.ok(last.length <= 6, `system + 4 history + current, got ${last.length}`);
    assert.equal(last.filter((message) => message.role === 'system').length, 1);
  } finally {
    await ollama.close();
  }
});

test('unavailable Ollama is reported honestly instead of a random template', async () => {
  const ollama = await startOllama(({ req, res }) => {
    if (req.url === '/api/tags') return json(res, 500, { error: 'ollama down' });
    return json(res, 500, { error: 'ollama down' });
  });
  try {
    const logger = makeLogger();
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl, logger });
    const reply = await engine.generate({
      text: 'кто такой бобби фишер?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'unavailable',
      now: NOW,
    });

    assert.match(reply, /Ollama вернула HTTP-ошибку/i);
    assert.doesNotMatch(reply, TEMPLATE_MARKERS);
    assert.equal(chatBodies(ollama.requests).length, 0);
    assert.ok(logger.logs.some((entry) => entry.level === 'warn' && /AI replies unavailable|Model request failed/.test(entry.message)));
  } finally {
    await ollama.close();
  }
});

test('an empty model reply falls back to an honest answer, not a random reaction', async () => {
  const ollama = await startOllama(({ req, res }) => {
    if (req.url === '/api/tags') return json(res, 200, { models: [{ name: GEMMA }] });
    if (req.url === '/api/chat') return json(res, 200, { message: { content: '' } });
    return json(res, 200, {});
  });
  try {
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl });
    const reply = await engine.generate({
      text: 'кто такой бобби фишер?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'empty-reply',
      now: NOW,
    });

    assert.match(reply, /пустой или некорректный ответ/i);
    assert.doesNotMatch(reply, TEMPLATE_MARKERS);
    assert.equal(chatBodies(ollama.requests).length, 1);
  } finally {
    await ollama.close();
  }
});

test('an HTTP error on chat is reported by the fallback and never echoed', async () => {
  const ollama = await startOllama(({ req, res }) => {
    if (req.url === '/api/tags') return json(res, 200, { models: [{ name: GEMMA }] });
    if (req.url === '/api/chat') return json(res, 500, { error: 'generation failed' });
    return json(res, 200, {});
  });
  try {
    const logger = makeLogger();
    const { engine } = await makeEngine({ baseUrl: ollama.baseUrl, logger });
    const reply = await engine.generate({
      text: 'кто такой бобби фишер?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'http-error',
      now: NOW,
    });

    assert.match(reply, /Ollama вернула HTTP-ошибку/i);
    assert.doesNotMatch(reply, /generation failed|Ошибка HTTP/i);
    assert.doesNotMatch(reply, TEMPLATE_MARKERS);
    assert.ok(logger.logs.some((entry) => entry.message.includes('Model request failed')));
  } finally {
    await ollama.close();
  }
});

test('switching the active model changes the model in the next chat request', async () => {
  const ollama = await startOllama(defaultHandler);
  try {
    const { engine, manager } = await makeEngine({ baseUrl: ollama.baseUrl, model: QWEN });
    await engine.generate({
      text: 'кто такой бобби фишер?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'switch-model',
      now: NOW,
    });
    const changed = await manager.setModel('gemma');
    assert.equal(changed.changed, true);

    await engine.generate({
      text: 'а Нетаньяху?',
      authorName: 'Алекс',
      authorId: '1',
      channelId: 'switch-model',
      now: new Date(NOW.getTime() + 1000),
    });

    const bodies = chatBodies(ollama.requests);
    assert.equal(bodies[0].model, QWEN);
    assert.equal(bodies[1].model, GEMMA);
    const status = engine.getModelStatus();
    assert.equal(status.lastUsedModel, GEMMA);
  } finally {
    await ollama.close();
  }
});

test('the model command does not claim generation when AI is disabled', async () => {
  const command = createModelCommand({
    modelManager: {
      async refreshInstalled() { return []; },
      getCurrent() { return { id: QWEN, displayName: 'Qwen2.5 1.5B', alias: 'qwen25' }; },
      list() { return []; },
    },
    settings: { aiEnabled: false },
  });
  const replies = [];
  await command.execute({
    options: { getSubcommand: () => 'current', getString: () => null },
    async reply(payload) { replies.push(payload); },
  });

  assert.match(replies[0].content, /локальные правила/);
  assert.match(replies[0].content, /не вызывалась/);
  // A verified generation may claim a successful answer; a mere probe may not.
  assert.match(formatRuntimeStatus({ id: QWEN }, { enabled: true, checked: true, lastUsedModel: QWEN }), /успешн\p{L}* ответ/iu);
  const probedOnly = formatRuntimeStatus({ id: QWEN }, { enabled: true, checked: true, lastUsedModel: null });
  assert.match(probedOnly, /генерация ещё не подтверждена/iu);
  assert.doesNotMatch(probedOnly, /успешн\p{L}* ответ (?:пришёл|получен)/iu, 'a probe must not claim a completed generation');
});
