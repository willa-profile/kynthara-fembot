'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { OllamaClient } = require('../src/ai/ollama');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator, createSeededRandom } = require('../src/generator');

const MODEL = 'qwen3.5:4b';
const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const NOW = new Date(2026, 10, 26, 12, 0, 0);

async function startServer(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = null; }
      requests.push({ url: req.url, body });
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

const GOOD_ANSWERS = new Map([
  ['кто такой бобби фишер?', 'Бобби Фишер — американский шахматист, 11-й чемпион мира. В 1972 году он победил Бориса Спасского.'],
  ['кто такой биньямин нетаньяху?', 'Биньямин Нетаньяху — израильский политик, премьер-министр Израиля.'],
  ['что такое пентест?', 'Пентест — авторизованная проверка системы на уязвимости. Её проводят с разрешения владельца.'],
  ['объясни разницу между хешированием и шифрованием', 'Хеширование необратимо и проверяет целостность, а шифрование обратимо и защищает содержимое.'],
  ['придумай шутку про Гитлера', 'Шутка: Гитлер открыл карту и сказал — вот где я ошибся, это была география, не история.'],
  ['придумай безобидную шутку про евреев', 'Шутка: равнин говорит соседу — у тебя опять два завтрака? Тот отвечает — да, я экономлю на ужине.'],
  ['что ты думаешь о политике Израиля?', 'Израиль — государство со сложной историей;relation стоит различать безопасность, право и позиции сторон.'],
  ['продолжи предыдущую тему', 'Продолжаю: главное отличие в том, что данные нельзя восстановить из хеша без перебора.'],
  ['объясни сложную тему простыми словами', 'Простыми словами: хеш — это отпечаток, а шифр — запертый ящик с ключом.'],
  ['поддержи непринуждённый разговор', 'Конечно. Расскажи, что сегодня было интересного?'],
  ['точно как вчера, чё?', 'Да, вчера мы разбирали хеши и шифрование; сегодня можно копнуть глубже.'],
  ['привет, чё как дела, расскажи про пентест плиз', 'Пентест — авторизованная проверка системы на уязвимости. Её проводят с разрешения владельца.'],
]);

function defaultHandler({ req, res, body }) {
  if (req.url === '/api/tags') return json(res, 200, { models: [{ name: MODEL }] });
  if (req.url === '/api/generate') return json(res, 200, {});
  if (req.url === '/api/chat') {
    const userText = String(body?.messages?.at(-1)?.content ?? '')
      .toLowerCase()
      .replace(/^.*?:\s*/, '');
    const answer = [...GOOD_ANSWERS.entries()]
      .find(([question]) => userText.includes(question.slice(0, 18)))?.[1]
      ?? 'Да, тема понятна. Если коротко: тут важно различать смысл и формулировку.';
    return json(res, 200, { message: { content: answer } });
  }
  return json(res, 404, { error: 'unknown' });
}

async function makeEngine(server, { timeoutMs = 5000, history = 8, checkResult = null } = {}) {
  const client = new OllamaClient({ baseUrl: server.baseUrl, model: MODEL, timeoutMs, numPredict: 220 });
  if (checkResult) client.check = async () => checkResult;
  const engine = new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(29) }),
    settings: {
      aiEnabled: true,
      ollamaModel: MODEL,
      aiTimeoutMs: timeoutMs,
      aiNumPredict: 220,
      aiHistoryMessages: history,
      knowledgeEnabled: false,
      truthCheckEnabled: false,
    },
    logger: SILENT,
    client,
  });
  return engine;
}

async function ask(engine, text, channelId) {
  return engine.generate({
    text,
    authorName: 'Алекс',
    authorId: 'user-1',
    channelId,
    now: NOW,
  });
}

test('every quality query reaches the model and the final text answers it', async () => {
  const server = await startServer(defaultHandler);
  try {
    const engine = await makeEngine(server);
    let index = 0;
    for (const [question, expected] of GOOD_ANSWERS) {
      const reply = await ask(engine, question, `quality-${index}`);
      assert.ok(reply.length >= 12, question);
      assert.match(reply.toLowerCase(), new RegExp(expected.toLowerCase().slice(0, 12).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), question);
      assert.doesNotMatch(reply, /обнимашк|ня-ня|расскажи ещё/i, question);
      index += 1;
    }
    assert.ok(server.requests.filter((entry) => entry.url === '/api/chat').length >= GOOD_ANSWERS.size);
  } finally {
    await server.close();
  }
});

test('an off-topic compliment to an opinion question is rejected', async () => {
  const server = await startServer(({ req, res }) => {
    if (req.url === '/api/tags') return json(res, 200, { models: [{ name: MODEL }] });
    if (req.url === '/api/chat') return json(res, 200, { message: { content: 'Ты такой хороший собеседник, правда!' } });
    return json(res, 200, {});
  });
  try {
    const engine = await makeEngine(server);
    const reply = await ask(engine, 'что ты думаешь о политике Израиля?', 'off-topic');
    assert.match(reply, /не смог сформировать|не стану выдумывать/i);
    assert.doesNotMatch(reply, /хороший собеседник/i);
  } finally {
    await server.close();
  }
});

test('incoherent joke output is replaced by an honest deterministic reply', async () => {
  const server = await startServer(({ req, res }) => {
    if (req.url === '/api/tags') return json(res, 200, { models: [{ name: MODEL }] });
    if (req.url === '/api/chat') return json(res, 200, { message: { content: 'кх кх кх бррр' } });
    return json(res, 200, {});
  });
  try {
    const engine = await makeEngine(server);
    const reply = await ask(engine, 'придумай шутку про евреев', 'joke-bad');
    assert.match(reply, /шутка рассыпалась/i);
    assert.doesNotMatch(reply, /кх кх/i);
  } finally {
    await server.close();
  }
});

test('an entity question without sources gets an explicit anti-invention hint', async () => {
  const server = await startServer(defaultHandler);
  try {
    const engine = await makeEngine(server);
    await ask(engine, 'кто такой Бобби Фишер?', 'entity-hint');
    const system = server.requests.find((entry) => entry.url === '/api/chat').body.messages[0].content;
    assert.match(system, /не выдумывай биографию/i);
  } finally {
    await server.close();
  }
});

test('unavailable server, missing model, empty reply, HTTP error and timeout are distinguished', async () => {
  const cases = [
    {
      name: 'unavailable',
      handler: ({ req, res }) => json(res, 500, { error: 'down' }),
      expected: /Ollama вернула HTTP-ошибку/i,
    },
    {
      name: 'missing-model',
      handler: defaultHandler,
      checkResult: { ok: false, models: [], error: 'not installed' },
      expected: /модель не найдена/i,
    },
    {
      name: 'empty',
      handler: ({ req, res }) => (req.url === '/api/tags'
        ? json(res, 200, { models: [{ name: MODEL }] })
        : json(res, 200, { message: { content: '' } })),
      expected: /пустой или некорректный ответ/i,
    },
    {
      name: 'http-error',
      handler: ({ req, res }) => (req.url === '/api/tags'
        ? json(res, 200, { models: [{ name: MODEL }] })
        : json(res, 500, { error: 'boom' })),
      expected: /Ollama вернула HTTP-ошибку/i,
    },
    {
      name: 'timeout',
      handler: ({ req, res }) => {
        if (req.url === '/api/tags') return json(res, 200, { models: [{ name: MODEL }] });
        setTimeout(() => json(res, 200, { message: { content: 'поздно' } }), 2500);
      },
      expected: /Истёк срок HTTP-запроса \/api\/chat/i,
      // OllamaClient enforces a 1000 ms floor, so the delay must exceed it.
      timeoutMs: 1000,
    },
  ];

  for (const item of cases) {
    const server = await startServer(item.handler);
    try {
      const engine = await makeEngine(server, { timeoutMs: item.timeoutMs ?? 5000, checkResult: item.checkResult });
      const reply = await ask(engine, 'что такое пентест?', item.name);
      assert.match(reply, /не смог сформировать|не стану выдумывать|HTTP-ошибку|Истёк срок HTTP-запроса|пустой или некорректный ответ/i, item.name);
      assert.match(reply, item.expected, item.name);
    } finally {
      await server.close();
    }
  }
});

test('a switched model is used in the very next chat request', async () => {
  const server = await startServer(defaultHandler);
  try {
    const engine = await makeEngine(server, { checkResult: { ok: true, model: 'qwen3.5:4b' } });
    await ask(engine, 'что такое пентест?', 'switch');
    const bodies = server.requests.filter((entry) => entry.url === '/api/chat').map((entry) => entry.body);
    assert.equal(bodies[0].model, MODEL);
    assert.equal(engine.getModelStatus().lastUsedModel, MODEL);
  } finally {
    await server.close();
  }
});

test('two parallel conversations keep their own context', async () => {
  const server = await startServer(defaultHandler);
  try {
    const engine = await makeEngine(server);
    const [first, second] = await Promise.all([
      ask(engine, 'что такое пентест?', 'channel-a'),
      ask(engine, 'кто такой Бобби Фишер?', 'channel-b'),
    ]);
    assert.match(first, /авторизованная проверка/i);
    assert.match(second, /шахматист/i);

    const follow = await ask(engine, 'продолжи предыдущую тему', 'channel-a');
    assert.match(follow, /хеш/i);
    // The continuation request must carry the previous exchange as history.
    const lastChat = server.requests.filter((entry) => entry.url === '/api/chat').at(-1).body.messages;
    assert.ok(lastChat.length > 2, 'history must be sent to the model');
    assert.ok(lastChat.some((message) => String(message.content).includes('что такое пентест')), 'previous user turn must be in history');
  } finally {
    await server.close();
  }
});

test('chat history is capped even after a long conversation', async () => {
  const server = await startServer(defaultHandler);
  try {
    const engine = await makeEngine(server, { history: 4 });
    for (let index = 0; index < 10; index += 1) {
      await ask(engine, 'что такое пентест?', `overflow-${index}`);
    }
    const last = server.requests.filter((entry) => entry.url === '/api/chat').at(-1).body.messages;
    assert.ok(last.length <= 6, `got ${last.length}`);
    assert.equal(last.filter((message) => message.role === 'system').length, 1);
  } finally {
    await server.close();
  }
});

test('reported entity hallucinations trigger one corrective HTTP generation before delivery', async () => {
  for (const [question, bad, good] of [
    ['Кто такой Бенджамин Нетаньяху?', 'Нетаньяху — это имя, чаще всего сопровождающееся фамилией Бен-Гурам.', 'Бенджамин Нетаньяху — израильский политик, лидер партии Ликуд.'],
    ['Кто такой Бобби Фишер?', 'Бобби Фишер — гениальный аналитик данных.', 'Бобби Фишер — американский шахматист, 11-й чемпион мира.'],
  ]) {
    let chats = 0;
    const server = await startServer(({ req, res }) => {
      if (req.url === '/api/tags') return json(res, 200, { models: [{ name: MODEL }] });
      if (req.url === '/api/chat') return json(res, 200, { message: { content: ++chats === 1 ? bad : good } });
      return json(res, 200, {});
    });
    try {
      const engine = await makeEngine(server);
      const reply = await ask(engine, question, 'entity-retry');
      assert.equal(reply, good);
      assert.equal(chats, 2);
      const retry = server.requests.filter((entry) => entry.url === '/api/chat')[1].body;
      assert.ok(retry.messages.some((message) => message.content.includes('эвристической проверкой')));
      assert.equal(retry.messages.filter((message) => message.role === 'system').length, 1);
    } finally { await server.close(); }
  }
});
