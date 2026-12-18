'use strict';

// Regression suite for the coding-intelligence module: language recognition,
// completion claims, artifact quality, context fitting and syntax validation.
//
// These tests assert behaviour a reader or the reply pipeline can observe, not
// the shape of the implementation. Where a parser is involved they use the real
// fixed parser (no shell, no generated-code execution) and skip only when the
// environment genuinely lacks it.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  codeBlocks, proseOnly, hasUnclosedFence, codingRequest, requestedLanguage,
  codeQuality, claimsImplementation, claimedExecution, fitCodingText,
  syntaxCheck, verificationNote, codingGuidance,
} = require('../src/ai/coding');
const { ReplyEngine } = require('../src/ai/reply-engine');

const logger = { info() {}, warn() {}, error() {} };

function engineWith(outputs) {
  const calls = [];
  const engine = new ReplyEngine({
    logger,
    generator: { generate: () => 'fallback' },
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', aiHistoryMessages: 8 },
    client: {
      async check(model) { return { ok: true, model }; },
      async chat(messages, options) {
        calls.push({ messages, options });
        if (outputs.length === 0) {
          throw new Error('Mock chat output queue exhausted unexpectedly.');
        }
        const next = outputs.shift();
        return typeof next === 'function' ? next(messages, options) : next;
      },
    },
  });
  return { engine, calls, ask: (text, authorId = '111') => engine.generate({ text, authorId, channelId: 'c' }) };
}

// ------------------------------------------------- Russian coding requests ----

test('Russian coding requests are recognised as coding tasks, in the language named', () => {
  const cases = [
    ['Напиши функцию на Python, которая считает слова в строке', 'python'],
    ['Реализуй модуль на Go для чтения конфигурации', 'go'],
    ['Напиши код на C++ для разбора аргументов командной строки', 'cpp'],
    ['Сделай на js простой обработчик кнопки', 'javascript'],
  ];
  for (const [text, language] of cases) {
    const plan = codingRequest(text);
    assert.equal(plan.active, true, `not recognised as coding: ${text}`);
    assert.equal(plan.wantsCode, true, `no artifact expected: ${text}`);
    assert.equal(plan.language, language, `wrong language for: ${text}`);
  }
  // A conceptual question stays a question: the coding gates must not fire.
  for (const text of ['Объясни, как работает быстрая сортировка', 'Напиши стих про осень']) {
    assert.equal(codingRequest(text).active, false, `mistaken for a coding task: ${text}`);
  }
});

test('Russian language names are identified with Unicode-aware boundaries', () => {
  assert.equal(requestedLanguage('напиши на питоне функцию'), 'python');
  assert.equal(requestedLanguage('сделай это на Python 3.11'), 'python');
  assert.equal(requestedLanguage('нужен скрипт на python3'), 'python');
  // `\b` is ASCII-only and would not fire here: the language name is glued to a
  // Cyrillic word, which is exactly how people write in a chat.
  assert.equal(requestedLanguage('перепиши этот код на js-модуль'), 'javascript');
  assert.equal(requestedLanguage('покажи пример на Go кода'), 'go');
  assert.equal(requestedLanguage('напиши на SQL запрос'), 'sql');
  assert.equal(requestedLanguage('просто объясни разницу между циклами'), null);
});

test('English coding requests keep working after the Russian patterns changed', () => {
  const cases = [
    ['Write a Python function that parses CSV rows', 'python'],
    ['Implement a small Go module for config loading', 'go'],
    ['Fix the TypeScript type error in this handler', 'typescript'],
  ];
  for (const [text, language] of cases) {
    const plan = codingRequest(text);
    assert.equal(plan.active, true, `not recognised: ${text}`);
    assert.equal(plan.wantsCode, true, `no artifact expected: ${text}`);
    assert.equal(plan.language, language, `wrong language for: ${text}`);
  }
  assert.equal(codingRequest('Please fix this TypeError on startup').active, true);
  assert.equal(codingRequest('Explain how quicksort works').active, false);
  // "debugging" is not a bug report; the boundary stops the false activation.
  assert.equal(codingRequest('Explain debugging strategies for large services').active, false);
});

// ------------------------------------------------ Russian completion claims ----

test('Russian completion claims are detected, including verb-first and "готово"', () => {
  const claims = [
    'Я реализовал это полностью.',
    'Проект готов, можно запускать.',
    'Готово, реализовал.',
    'Написал код, всё работает.',
    'Всё готово.',
  ];
  for (const text of claims) assert.equal(claimsImplementation(text), true, `missed claim: ${text}`);
});

test('a claim is not read into the reader\'s own action or into a denial', () => {
  const notClaims = [
    'Ты написал хороший код, но в нём нет проверки.',
    'Я не реализовал это, потому что не было доступа.',
    'Если реализовать это иначе, будет быстрее.',
    'Here is the part that still needs work: error handling.',
  ];
  for (const text of notClaims) assert.equal(claimsImplementation(text), false, `false claim: ${text}`);
});

test('a prose-only Russian completion claim is rejected and retried into code', async () => {
  const answer = '```js\nexport function words(text) {\n  return String(text).split(/\\s+/u).filter(Boolean).length;\n}\n```';
  const { ask, calls } = engineWith(['Готово, реализовал.', answer]);
  const reply = await ask('напиши функцию words на JavaScript');
  assert.equal(calls.length, 2, 'the claim is corrected once, not accepted');
  assert.ok(reply.includes(answer), 'the delivered reply carries the function');
  assert.doesNotMatch(reply.split('\n\n').slice(0, 1).join(''), /реализовал/u);
});

// --------------------------------------------------------- artifact quality ----

test('a large unrelated block does not evict a small valid one', () => {
  const big = '```python\ndef unrelated():\n    return "' + 'x'.repeat(4000) + '"\n```';
  const small = '```js\nfunction parseRow(row) { return row?.id ?? null; }\n```';
  const source = `Node.js 20.11; api@2.4\n\n${big}\n\n${small}`;
  for (const budget of [600, 1200]) {
    const fitted = fitCodingText(source, budget, 'TypeError parseRow');
    assert.ok(fitted.length <= budget, `budget exceeded at ${budget}`);
    assert.ok(fitted.includes(small), 'the small valid block must survive');
    assert.ok(!fitted.includes(big), 'the oversized block must be omitted');
    assert.match(fitted, /Node\.js 20\.11/u, 'version context must survive');
    assert.match(fitted, /omitted/u, 'the omission must be stated');
    assert.equal(hasUnclosedFence(fitted), false, 'fitting must not splice a fence');
  }
});

test('extremely small context budgets return a bounded marker, never a cut block', () => {
  const source = `предисловие\n\n\`\`\`js\n${'const value = 1;\n'.repeat(200)}\`\`\``;
  for (const budget of [0, 1, 5, 40, 60, 61, 120]) {
    const fitted = fitCodingText(source, budget, 'value');
    assert.ok(fitted.length <= budget, `returned ${fitted.length} chars for budget ${budget}`);
    if (budget >= 5) assert.ok(fitted.length > 0, `empty result for budget ${budget}`);
    if (budget > 0) assert.equal(hasUnclosedFence(fitted), false);
  }
  assert.equal(fitCodingText(source, 0), '');
});

test('mixed-language blocks are accepted, a contradictory label is not', () => {
  const mixed = '```python\nrows = load()\n```\n\n```sql\nSELECT id FROM rows;\n```';
  assert.equal(codeQuality(mixed, { wantsCode: true, language: 'python' }).ok, true);
  const wrong = '```bash\necho hello\n```';
  assert.deepEqual(codeQuality(wrong, { wantsCode: true, language: 'python' }), { ok: false, reason: 'code-language' });
  // An unlabeled fence is not evidence of the wrong language: the request named
  // it and only the tag is missing.
  assert.equal(codeQuality('```\nprint("hi")\n```', { wantsCode: true, language: 'python' }).ok, true);
});

test('legitimate identifiers ending in an underscore are not unfinished code', () => {
  const continuation = '```python\ntotal = sum(\n    values_\n)\nprint(total)\n```';
  assert.equal(codeQuality(continuation, { wantsCode: true }).ok, true);
  const chain = '```js\nconst value = response\n  .data_\n  .field;\nconsole.log(value);\n```';
  assert.equal(codeQuality(chain, { wantsCode: true }).ok, true);
  // A block that stops on a bare identifier is still a truncated answer.
  assert.deepEqual(codeQuality('```python\nreverse_\n```', { wantsCode: true }), { ok: false, reason: 'code-incomplete' });
  assert.deepEqual(codeQuality('```js\nconst value = compute\n  .result_\n```', { wantsCode: true }), { ok: false, reason: 'code-incomplete' });
});

test('placeholder examples are judged per block and only when they are the answer', () => {
  const onlyHello = '```python\nprint("Hello, World!")\n```';
  assert.deepEqual(codeQuality(onlyHello, { wantsCode: true }), { ok: false, reason: 'code-placeholder' });
  assert.equal(codeQuality(onlyHello, { wantsCode: true }, 'покажи базовый пример').ok, true, 'the example was requested');
  // A real program that happens to print the greeting is a program.
  const program = '```python\ndef main():\n    print("Hello, World!")\n\nif __name__ == "__main__":\n    main()\n```';
  assert.equal(codeQuality(program, { wantsCode: true }).ok, true);
  // One real block plus a demonstration is not a placeholder reply.
  assert.equal(codeQuality(`${program}\n\n${onlyHello}`, { wantsCode: true }).ok, true);
});

// ---------------------------------------------------------- fences and prose ----

test('Markdown fences indented by up to three spaces are real blocks', () => {
  const source = 'Шаги:\n\n1. Сохрани файл:\n\n   ```js\n   const retries = 3;\n   ```\n\n2. Запусти.';
  const blocks = codeBlocks(source);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].language, 'js');
  assert.equal(blocks[0].code, 'const retries = 3;\n', 'list indentation is stripped from the code');
  assert.doesNotMatch(proseOnly(source), /retries/u, 'an indented block is not prose');
  assert.equal(hasUnclosedFence(source), false);
  // Four spaces are an indented code block in CommonMark, not a fence.
  assert.equal(codeBlocks('    ```js\n    const x = 1;\n    ```').length, 0);
});

test('an unclosed fence is reported and keeps the prose before it', () => {
  const context = 'Node 20.11; package api@2.4: файл падает при чтении конфигурации.';
  const truncated = '```js\n' + Array.from({ length: 40 }, (_, i) => `const value${i} = compute(${i});`).join('\n');
  const broken = `${context}\n\n\`\`\`js\nconst a = 1;\n\`\`\`\n\n${truncated}`;
  assert.equal(hasUnclosedFence(broken), true);
  // The message is longer than the budget, so the fit has to choose; the useful
  // prefix and the complete block survive and the broken tail is named.
  const fitted = fitCodingText(broken, 200, 'Node api');
  assert.ok(fitted.length <= 200);
  assert.match(fitted, /Node 20\.11/u, 'the usable prefix survives');
  assert.match(fitted, /Incomplete fenced code omitted/u);
  assert.ok(!fitted.includes('value39'), 'the truncated block is not passed on');
  assert.equal(hasUnclosedFence(fitted), false);
  const plan = codingRequest('вот код\n```js\nconst a = 1;');
  assert.equal(plan.unclosed, true);
  assert.match(codingGuidance('ru', plan), /не закрыт/u);
  assert.match(codingGuidance('en', plan), /incomplete/u);
});

// ------------------------------------------------------- syntax validation ----

test('CommonJS and ESM are validated against their own grammar, not whichever passes', async () => {
  const cjs = await syntaxCheck('```cjs\nconst fs = require("node:fs");\nmodule.exports = { fs };\n```');
  assert.equal(cjs.status, 'passed');
  const esm = await syntaxCheck('```mjs\nimport fs from "node:fs";\nexport default fs;\n```');
  assert.equal(esm.status, 'passed');
  // Valid ESM is not valid CommonJS: one passing mode must not excuse the other.
  const importInCjs = await syntaxCheck('```cjs\nimport fs from "node:fs";\n```');
  assert.equal(importInCjs.status, 'failed');
  assert.match(importInCjs.error, /SyntaxError/u);
});

test('one broken block fails the reply even when another block parses', async () => {
  const result = await syntaxCheck('```js\nconst good = 1;\n```\n\n```js\nconst bad = ;\n```');
  assert.equal(result.status, 'failed', 'a single parse is not a verification');
  assert.equal(result.count, 1, 'the block that did parse is still reported');
  assert.match(result.error, /SyntaxError/u);
});

test('a syntax failure is not reported as passed by the verification note', async () => {
  const result = await syntaxCheck('```js\nconst bad = ;\n```');
  const note = verificationNote('ru', result);
  assert.doesNotMatch(note, /^Только синтаксис/u);
});

test('a parser killed by its deadline is a timeout, not an unavailable parser', async () => {
  const result = await syntaxCheck('```js\nconst x = 1;\n```', { timeoutMs: 1 });
  assert.equal(result.status, 'timeout');
  assert.notEqual(result.status, 'passed');
  assert.notEqual(result.status, 'unavailable');
  assert.ok(result.timeoutMs >= 1);
  const note = verificationNote('ru', result);
  assert.match(note, /не завершилась/u);
  assert.match(note, /не подтверждён/u);
  assert.doesNotMatch(note, /Только синтаксис/u);
});

test('partially checked output is never reported as completely verified', async () => {
  const reply = Array(3).fill('```js\nconst x = 1;\n```').join('\n\n') + '\n\n```js\n' + 'const y = 2;\n'.repeat(2000) + '```';
  const result = await syntaxCheck(reply, { maxBlockChars: 500 });
  assert.equal(result.status, 'partial');
  assert.equal(result.count, 3);
  assert.equal(result.skipped, 1);
  const note = verificationNote('en', result);
  assert.match(note, /3 of 4/u);
  assert.match(note, /skipped/u);
  assert.doesNotMatch(note, /, 4 block\(s\)/u, 'four blocks must not be reported as checked');
});

test('syntax checking never executes the supplied code', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-coding-never-run-'));
  const sentinel = path.join(directory, 'executed');
  try {
    const payload = `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(sentinel)}, 'BAD');\nprocess.exit(1);\n`;
    const result = await syntaxCheck('```js\n' + payload + '```');
    assert.equal(result.status, 'passed');
    assert.equal(fs.existsSync(sentinel), false, 'the module was parsed, never evaluated');
    const python = `import os\nopen(${JSON.stringify(sentinel)}, "w").write("BAD")\n`;
    const parsed = await syntaxCheck('```python\n' + python + '```');
    assert.ok(['passed', 'unavailable'].includes(parsed.status));
    assert.equal(fs.existsSync(sentinel), false, 'the AST was parsed, never executed');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

// ------------------------------------------- retry and fallback language ----

test('a Russian code turn keeps Russian guidance through the retry', async () => {
  const { ask, calls } = engineWith(['```js\nfunction f( {\n```', '```js\nexport function f(value) { return value ?? 0; }\n```']);
  const reply = await ask('напиши функцию f на JavaScript');
  assert.equal(calls.length, 2);
  assert.match(calls[0].messages[0].content, /Задача с кодом:/u);
  assert.match(calls[1].messages[0].content, /Диагностика парсера/u, 'the repair instruction stays Russian');
  assert.match(reply, /Только синтаксис/u);
  assert.match(reply, /Код и тесты не запускались/u);
});

test('an English code turn gets its repair instruction in English', async () => {
  const { ask, calls } = engineWith(['```js\nfunction f( {\n```', '```js\nexport function f(value) { return value ?? 0; }\n```']);
  const reply = await ask('write a function f in JavaScript');
  assert.equal(calls.length, 2);
  assert.match(calls[0].messages[0].content, /Code task:/u);
  assert.match(calls[1].messages[0].content, /Parser diagnostics/u, 'the repair instruction follows the question');
  assert.doesNotMatch(calls[1].messages[0].content, /Диагностика парсера/u);
  assert.match(reply, /Syntax only/u);
});

test('when both attempts fail the fallback is in the language of the question', async () => {
  const { ask, calls } = engineWith(['```js\nfunction f( {\n```', '```js\nfunction f( {\n```']);
  const reply = await ask('напиши функцию f на JavaScript');
  assert.equal(calls.length, 2);
  assert.ok(reply.length > 0);
  assert.match(reply, /[\u0400-\u04FF]/u, 'a Russian question gets a Russian answer');
  assert.doesNotMatch(reply, /[\u4e00-\u9fff]/u);
});

test('a claim of execution is rejected but never confuses a quoted string', () => {
  assert.equal(claimedExecution('Я запустил тесты, всё зелёное.'), true);
  assert.equal(claimedExecution('```js\nconst note = "tests passed";\n```'), false);
});
