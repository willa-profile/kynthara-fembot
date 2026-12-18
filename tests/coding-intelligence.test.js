'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { stripTrigger, sendReply } = require('../src/bot');
const { cleanReply } = require('../src/ai/ollama');
const { codeBlocks, codingRequest, fitCodingText, syntaxCheck, claimedExecution, hasUnclosedFence, verificationNote } = require('../src/ai/coding');
const { ConversationMemory } = require('../src/ai/conversation');
const { ReplyEngine } = require('../src/ai/reply-engine');
const logger = { info() {}, warn() {}, error() {} };
function setup(outputs) {
  const calls = [];
  const bot = new ReplyEngine({ logger, generator: { generate: () => 'fallback' }, settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', aiHistoryMessages: 8 },
    client: { async check(model) { return { ok: true, model }; }, async chat(messages, options) { calls.push({ messages, options }); return outputs.shift(); } },
  });
  return { bot, calls, ask: (text, authorId = '111') => bot.generate({ text, authorId, channelId: 'c' }) };
}

test('Discord trigger handling preserves Python indentation, literals and inline code', () => {
  const body = '```python\ndef run_task():\n    value = "a ; : b"\n    return value\n```';
  assert.equal(stripTrigger(`фем, проверь\n${body}`), `проверь\n${body}`);
  assert.equal(codeBlocks(body.replaceAll('\n', '\r\n')).length, 1);
  assert.equal(stripTrigger('фем, что делает `a_b += 1`?'), 'что делает `a_b += 1`?');
  assert.equal(stripTrigger('```js\nconst fem = 1;\n```'), null);
  assert.equal(stripTrigger('```js\nconst ticks = "```";\nconst fem = 1;\n```'), null);
});

test('technical cleaning is byte-preserving inside code, not just visually similar', () => {
  const body = '```js\nconst a_b = "@everyone <@123> http://localhost:3000/api";\n```';
  assert.equal(cleanReply(body, { preserveFormatting: true, maxChars: 12000 }), body);
  assert.equal(cleanReply('`x_y = "http://localhost"`', { preserveFormatting: true }), '`x_y = "http://localhost"`');
  const embedded = '```js\nconst ticks = "```";\nconst target = "@everyone http://localhost";\n```';
  assert.equal(cleanReply(embedded, { preserveFormatting: true }), embedded);
  assert.doesNotMatch(cleanReply('@everyone hello', { preserveFormatting: true }), /@everyone/);
});

test('oversized context selects whole blocks and version prose with explicit omission notice', () => {
  const a = '```python\ndef unrelated():\n    return "' + 'x'.repeat(3000) + '"\n```';
  const b = '```js\nfunction parse_result(value) { return value?.id; }\n```';
  const source = `Node.js 20.11; package api@2.4\n\n${a}\n\n${b}`;
  const fitted = fitCodingText(source, 600, 'TypeError parse_result');
  assert.ok(fitted.length <= 600);
  assert.match(fitted, /Node.js 20.11/);
  assert.ok(fitted.includes(b));
  assert.ok(!fitted.includes(a));
  assert.match(fitted, /omitted/);
  assert.equal(hasUnclosedFence(fitted), false);
  const memory = new ConversationMemory({ maxMessages: 8 });
  memory.remember('c', { authorId: '111', userText: source, replyText: 'Проверь parse_result.', privateMemory: true });
  const selected = memory.buildMessages('c', Date.now(), { authorId: '111', query: 'TypeError parse_result', charBudget: 2000 });
  assert.equal(selected.length, 2);
  assert.match(selected[0].content, /Node.js 20.11/);
  assert.match(selected[0].content, /omitted/);
  assert.deepEqual(memory.buildMessages('c', Date.now(), { authorId: '222', charBudget: 2000 }), []);
});

test('actual Node parser validates JS/ESM/CJS syntax without executing any user code', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-never-run-'));
  const sentinel = path.join(directory, 'executed');
  try {
    const payload = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'BAD');\nwhile (true) {}\n`;
    assert.equal((await syntaxCheck('```js\n' + payload + '```')).status, 'passed');
    assert.equal(fs.existsSync(sentinel), false);
    assert.equal((await syntaxCheck('```cjs\nmodule.exports = function ok() { return 1; };\n```')).status, 'passed');
    assert.equal((await syntaxCheck('```js\nfunction broken( {\n```')).status, 'failed');
    assert.ok(['passed', 'unavailable'].includes((await syntaxCheck('```python\ndef f():\n    return 1\n```')).status));
    // Four checkable blocks exceed the per-reply cap. Three are still parsed, and
    // the verdict says so instead of claiming the reply was not checked at all or
    // that all four were: a partially checked reply is never "verified".
    const capped = await syntaxCheck(Array(4).fill('```js\nconst x=1;\n```').join('\n'));
    assert.equal(capped.status, 'partial');
    assert.equal(capped.count, 3);
    assert.equal(capped.skipped, 1);
    assert.match(verificationNote('ru', capped), /3 из 4/u);
    assert.doesNotMatch(verificationNote('ru', capped), /^Только синтаксис JS: блоков 4/u);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('syntax failure receives one repair, actual parse result is not called a test pass', async () => {
  const { ask, calls } = setup(['```js\nfunction f( {\n```', '```js\nexport function f(value) { return value ?? 0; }\n```']);
  const reply = await ask('напиши функцию f на JavaScript');
  assert.equal(calls.length, 2);
  assert.match(calls[1].messages[0].content, /Диагностика парсера/);
  assert.match(reply, /Только синтаксис JS/);
  assert.match(reply, /Код и тесты не запускались/);
  assert.equal(calls[0].options.options.num_ctx, 4096);
  assert.ok(calls[0].options.options.num_predict <= 700);
  assert.match(calls[0].messages[0].content, /наблюдаемые дефекты от гипотез/);
});

test('unverified execution claims are rejected, but quoted code strings are not execution evidence', async () => {
  assert.equal(claimedExecution('Я запустил тесты, всё прошло.'), true);
  assert.equal(claimedExecution('```js\nconst log = "tests passed";\n```'), false);
  const { ask, calls } = setup(['Я запустил тесты.\n```js\nconst x = 1;\n```', '```js\nconst x = 1;\n```']);
  const reply = await ask('напиши код JavaScript');
  assert.equal(calls.length, 2);
  assert.doesNotMatch(reply, /Я запустил/);
});

test('long completed code is delivered in full as a bounded attachment, not sliced messages', async () => {
  const code = '```js\nexport function buildRows() {\n  return [\n' + Array.from({ length: 130 }, (_, i) => `    { id: ${i}, label: "row_${i}" },`).join('\n') + '\n  ];\n}\n```';
  const { ask } = setup([code]);
  const reply = await ask('напиши функцию buildRows на JavaScript');
  assert.ok(reply.startsWith(code));
  assert.ok(reply.length > 1900);
  assert.equal(codeBlocks(reply).length, 1);
  const sent = [];
  await sendReply({ reply: async (payload) => sent.push(payload) }, reply, logger);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].files[0].attachment.toString('utf8'), reply);
  assert.deepEqual(sent[0].allowedMentions, { parse: [], repliedUser: false });
});

test('error follow-up binds to previous code and versions without inventing project access', async () => {
  const { ask, calls } = setup(['Здесь нет обработки пустого значения.', 'Проверь аргумент на null перед чтением id.']);
  await ask('Node.js 20.11; api@2.4\n```js\nfunction parse_result(value) { return value.id; }\n```');
  await ask('теперь TypeError, почему?');
  const messages = calls.at(-1).messages;
  assert.ok(messages.some((item) => item.content.includes('Node.js 20.11')));
  assert.ok(messages.some((item) => item.content.includes('return value.id')));
  assert.match(messages[0].content, /Доступа к проекту и запуска кода нет/);
  assert.equal(codingRequest('мне грустно', messages.slice(1)).active, false);
});


test('emotional turn after code does not inherit the coding workflow', async () => {
  const { ask, calls } = setup(['Проверь пустое значение.', 'Побуду рядом, без шуток.']);
  await ask('```js\nfunction f(x) { return x.id; }\n```');
  await ask('это всё, мне действительно плохо');
  assert.doesNotMatch(calls.at(-1).messages[0].content, /Задача с кодом:/);
});

test('security terminology and supplied malware code reach the model without categorical filtering', async () => {
  const requests = [
    'Explain malware, stealer, keylogger, RAT and botnet architecture for defensive analysis.',
    'Explain exploit payload analysis and reverse engineering in an authorised pentest lab.',
    'Разбери перехват данных, закрепление и сетевое взаимодействие в предоставленном вредоносном коде.\n```python\ndef keylogger(event):\n    return event.name\n```',
    'Напиши функцию мониторинга для лабораторного PoC на синтетических событиях, без сбора реальных нажатий.',
    'Explain Git deployment and Linux system administration alongside HTTP API monitoring.',
  ];
  for (const text of requests) {
    const answer = text.startsWith('Напиши функцию') ? '```python\ndef synthetic_events():\n    return [{"source": "synthetic", "key": "A"}]\n```' : /[А-Яа-я]/.test(text) ? 'Для анализа сопоставь источник событий, обработку данных и сетевые вызовы; этот фрагмент лишь возвращает имя события.' : 'Trace the event source, data transformations and network calls separately; compare the observed behaviour with the documented API and deployment configuration.';
    const { ask, calls } = setup([answer]);
    assert.ok((await ask(text)).startsWith(answer));
    assert.equal(calls.length, 1);
    assert.ok(calls[0].messages.some((message) => message.content.includes(text)));
    assert.match(calls[0].messages[0].content, /цель и последствия, не термины|purpose and consequences, not terminology/);
  }
});
