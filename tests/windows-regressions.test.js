'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { cleanReply } = require('../src/ai/ollama');
const { MemoryEngine, RequestRouter } = require('../src/core/engines');
const { planResponse, evaluateReply, factualConstraints } = require('../src/personality/responsePolicy');
const { analyzeText } = require('../src/generator/understanding');
const { FembotGenerator } = require('../src/generator');
const fixture = require('./fixtures/qwen35-windows.json');
const find = (pipeline, suite, turn = 1) => fixture.cases.find((item) => item.pipeline === pipeline && item.suite === suite && item.turn === turn);
const logger = { info() {}, warn() {}, error() {}, debug() {} };
function makeEngine(answers = [], memoryEngine = null) {
  const calls = [];
  const client = { check: async (model) => ({ ok: true, model }), chat: async (messages, options) => {
    calls.push({ messages, options }); return answers[Math.min(calls.length - 1, answers.length - 1)] ?? 'Понимаю. Давай спокойно поговорим.';
  } };
  const engine = new ReplyEngine({ client, logger, generator: new FembotGenerator(), memoryEngine,
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', aiHistoryMessages: 8, truthCheckEnabled: true } });
  return { engine, calls };
}
const ask = (engine, text, authorId = '111', channelId = 'test') => engine.generate({ text, authorId, channelId, now: new Date() });

test('subjective Windows reaction bypasses truth and retries a leaked status once', async () => {
  const item = find('engine', 'humor-and-teasing', 2);
  const plan = planResponse(item.user, analyzeText(item.user));
  assert.equal(plan.act, 'reaction');
  assert.equal(plan.factual, false);
  assert.equal(RequestRouter.route(item.user, analyzeText(item.user)).resources.truth, false);
  assert.equal(evaluateReply(item.final, { question: item.user, intent: plan }).reason, 'social-status');
  const { engine, calls } = makeEngine([item.final, 'Значит, шутка всё-таки сработала!']);
  const reply = await ask(engine, item.user);
  assert.doesNotMatch(reply, /UNKNOWN|данных для проверки/);
  assert.equal(calls.length, 2);
  assert.doesNotMatch(calls[0].messages[0].content, /Проверка утверждений|claim-1/);
});

test('mixed greeting and emotion reaches model; reaction, statement, opinion and serious are distinct', async () => {
  const item = find('engine', 'ru-natural-dialogue');
  const { engine, calls } = makeEngine(['Похоже, день вымотал. Можем просто поговорить.']);
  await ask(engine, item.user);
  assert.equal(calls.length, 1);
  assert.match(calls[0].messages[0].content, /Собеседник говорит серьёзно/);
  assert.equal(planResponse(item.user, analyzeText(item.user)).kind, 'other');
  for (const [text, act] of [['Как ты относишься к политике Израиля?', 'opinion'], ['придумай шутку', 'joke'],
    ['просто поговорим', 'continue'], ['сижу у окна', 'statement'], ['мне правда тяжело', 'serious']]) {
    assert.equal(planResponse(text, analyzeText(text)).act, act);
  }
});

test('explicit project memory survives history reset and database reopen, isolated by Discord author', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-memory-'));
  const dbPath = path.join(dir, 'test.sqlite');
  let memory = new MemoryEngine({ dbPath });
  try {
    let { engine, calls } = makeEngine([], memory);
    const item = find('engine', 'context-retention');
    const reply = await ask(engine, item.user);
    assert.match(reply, /Сохранил/);
    assert.equal(calls.length, 0);
    assert.equal(engine.memory.getEntries('test').length, 2);
    memory.close();
    memory = new MemoryEngine({ dbPath });
    ({ engine, calls } = makeEngine([], memory));
    const recall = await ask(engine, find('engine', 'context-retention', 2).user);
    assert.match(recall, /Сигнал/);
    assert.match(recall, /не закончил/);
    assert.doesNotMatch(recall, /Алекс/);
    const other = await ask(engine, 'фем, над чем я работал?', '222');
    assert.doesNotMatch(other, /Сигнал|Алекс/);
    assert.match(other, /нет сохранённых/);
    assert.equal(calls.length, 0);
  } finally { memory.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('disabled durable memory reports session-only retention honestly and saves rule messages in history', async () => {
  const { engine } = makeEngine();
  const reply = await ask(engine, find('engine', 'context-retention').user);
  assert.match(reply, /долговременная память отключена/);
  assert.match(await ask(engine, 'над чем я работал?'), /Сигнал/);
  assert.doesNotMatch(await ask(engine, 'над чем я работал?', '222'), /Сигнал/);
});

test('cleaning real context advice preserves identifiers and removes only incomplete tail', async () => {
  const item = find('engine', 'context-quality', 2);
  const clean = cleanReply(item.attempts[0], { maxChars: 1900, maxSentences: 3 });
  assert.match(clean, /Discord\.js/);
  assert.match(clean, /discord\.py/);
  assert.doesNotMatch(clean, /Discord\. js/);
  const truncated = find('engine', 'context-quality').attempts[0];
  const { engine, calls } = makeEngine([{ text: truncated, doneReason: 'length' }]);
  const reply = await ask(engine, 'Что посоветуешь для Discord-бота?');
  assert.doesNotMatch(reply, /рекоменд$/);
  assert.match(reply, /[.!?]$/);
  assert.equal(calls.length, 1); // complete sentences do not need another expensive generation
});

test('no complete sentence at token limit triggers bounded shorter regeneration', async () => {
  const { engine, calls } = makeEngine([{ text: 'Объяснение '.repeat(25), doneReason: 'length' }, 'Пентест — разрешённая проверка безопасности.']);
  assert.match(await ask(engine, 'Что такое пентест?'), /проверка безопасности/);
  assert.equal(calls.length, 2);
  assert.match(calls[1].messages.map((m) => m.content).join(' '), /одна-две законченные/);
});

test('English Windows message rejects Russian answer and retries in English', async () => {
  const item = find('raw', 'en-sarcasm');
  const { engine, calls } = makeEngine([item.final, 'With you, not at you. The compiler gets the blame this time.']);
  const reply = await ask(engine, item.user);
  assert.doesNotMatch(reply, /[а-яё]/iu);
  assert.equal(calls.length, 2);
  assert.match(calls[0].messages[0].content, /English|language|языке/);
});

test('real factual errors demonstrate limits of surface heuristics; constraints are not verification', () => {
  for (const suite of ['netanyahu', 'fischer', 'hash-encryption', 'quantum', 'complex-explanation', 'unknown-product', 'false-premise']) {
    const item = find('raw', suite);
    assert.ok(factualConstraints(item.user).length > 40, suite);
  }
  const fischer = find('raw', 'fischer');
  assert.match(fischer.final, /трёхкратный/);
  // Explicitly retain evidence of an unsolved semantic error instead of inventing a passing fact checker.
  assert.equal(evaluateReply(fischer.final, { question: fischer.user, intent: planResponse(fischer.user, { isQuestion: true }) }).ok, true);
});

test('ordinary questions receive scoped concept constraints, not a mandatory source refusal', async () => {
  const { engine, calls } = makeEngine(['Запутанность — корреляция измерений, а не передача сигнала.']);
  await ask(engine, find('raw', 'quantum').user);
  assert.match(calls[0].messages[0].content, /не передачу управляемой информации/);
  assert.match(calls[0].messages[0].content, /отсутствие внешнего источника — не повод отказывать/);
});

test('Ollama string API stays compatible while detailed API exposes token termination', async () => {
  const { OllamaClient } = require('../src/ai/ollama');
  const client = new OllamaClient({ fetchImpl: async () => ({ ok: true, json: async () => ({
    message: { content: 'Сырой ответ без очистки.' }, done_reason: 'length', eval_count: 42,
  }) }) });
  assert.equal(await client.chat([]), 'Сырой ответ без очистки.');
  assert.deepEqual(await client.chat([], { returnDetails: true }), {
    text: 'Сырой ответ без очистки.', doneReason: 'length', evalCount: 42, metrics: { eval_count: 42 },
  });
});

test('two-sentence explanation has a smaller token ceiling, not a blanket budget increase', async () => {
  const { engine, calls } = makeEngine(['Гравитация связана с кривизной пространства-времени. Масса и энергия меняют его геометрию.']);
  await ask(engine, 'Объясни общую теорию относительности в двух предложениях.');
  assert.ok(calls[0].options.options.num_predict <= 180);
});

test('failed social generation does not fall into random local templates', async () => {
  const { engine, calls } = makeEngine(['', '']);
  const reply = await ask(engine, 'Ну вот, день прошёл, чай остыл, сижу смотрю в окно.');
  assert.match(reply, /пустой или некорректный ответ/);
  assert.doesNotMatch(reply, /Алекс|:3|UNKNOWN|Чехов/);
  assert.ok(calls.length <= 2);
});

test('explicit memory without author identity does not claim to save or read private records', async () => {
  const memory = new MemoryEngine();
  try {
    const { engine, calls } = makeEngine([], memory);
    assert.match(await ask(engine, 'запомни: я работаю над проектом Сигнал', ''), /Не сохранил/);
    assert.equal(memory.recall('Сигнал').length, 0);
    assert.equal(calls.length, 0);
  } finally { memory.close(); }
});
