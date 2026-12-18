'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const cases = require('./fixtures/factual-references.json');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { referenceFact, factVerdict } = require('../src/personality/referenceFacts');
const { evaluateReply, OWASP_2025 } = require('../src/personality/responsePolicy');
const { ClaimVerifier } = require('../src/core/engines');
function setup(outputs, extra = {}) {
  const calls = [], logs = [];
  const engine = new ReplyEngine({ settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', truthCheckEnabled: true },
    generator: { generate: () => 'unexpected-template' }, logger: { info: (v) => logs.push(v), warn() {}, error() {} }, ...extra,
    client: { check: async (model) => ({ ok: true, model }), chat: async (messages, options) => {
      calls.push({ messages, options }); const value = outputs.shift(); if (value instanceof Error) throw value; return value;
    } } });
  return { calls, logs, engine, ask: (text) => engine.generate({ text, channelId: 'facts', authorId: '11' }) };
}
for (const entry of cases.filter((entry) => referenceFact(entry.question))) {
  test(`reviewed semantic obligations and false-definition rejection: ${entry.question}`, async () => {
    const ref = referenceFact(entry.question);
    assert.ok(entry.basis.length > 30); assert.ok(ref.sources.includes(entry.source));
    assert.equal(factVerdict(entry.reference, ref).ok, true, entry.reference);
    const badVerdict = evaluateReply(entry.falseAnswer, { question: entry.question, substantive: true });
    assert.equal(badVerdict.ok, false);
    assert.notEqual(badVerdict.assessments.factualBasis, 'REFERENCE_CONSISTENT');
    const { ask, calls } = setup([entry.falseAnswer, entry.falseAnswer]);
    const final = await ask(entry.question);
    assert.equal(calls.length, 2, 'single bounded repair, not independent verification');
    assert.notEqual(final, entry.falseAnswer);
    assert.equal(factVerdict(final, ref).ok, true);
    assert.equal(final, ref.text, 'reviewed fallback, not model success');
  });
}

test('good natural paraphrases remain model answers rather than all becoming a canned dictionary', async () => {
  for (const entry of cases.filter((entry) => referenceFact(entry.question))) {
    const { ask, calls } = setup([entry.reference]);
    assert.equal(await ask(entry.question), entry.reference);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options.model, 'qwen3.5:4b');
  }
});

test('presence of expected words does not excuse a contradictory classification or invented date', () => {
  for (const [question, answer] of [
    ['Кто такой Марк Робер?', 'Марк Робер — американский инженер и популяризатор науки, английский историк XIX века.'],
    ['Что такое PyTorch?', 'PyTorch — библиотека машинного обучения. Это также алгоритм обучения.'],
    ['Что такое PyTorch?', 'TensorFlow — фреймворк машинного обучения с тензорными вычислениями.'],
    ['Кто такой Марк Робер?', 'Джон Смит — американский инженер и популяризатор науки.'],
    ['Что такое GULOADER?', 'GuLoader — вредоносный загрузчик. Это уязвимость Windows.'],
    ['Что такое LARP?', 'LARP — Live Action Role-Playing с персонажами. Это сетевой протокол.'],
    ['Что такое PyTorch?', 'PyTorch — фреймворк машинного обучения, созданный в 1853 году.'],
    ['Кто такой Марк Робер?', 'Не уверен, но Марк Робер — историк XIX века.'],
  ]) assert.equal(evaluateReply(answer, { question, substantive: true }).ok, false, answer);
});

test('negation does not make a correct correction look like the false definition', () => {
  for (const question of ['Что такое GULOADER?', 'Кто такой PyTorch?', 'Что такое тоталитаризм?']) {
    const ref = referenceFact(question);
    assert.equal(evaluateReply(ref.text, { question, substantive: true }).ok, true);
  }
  assert.equal(evaluateReply('PyTorch — не фреймворк машинного обучения.', { question: 'Что такое PyTorch?' }).ok, false);
});

test('unknown evidence and an empty extraction cannot silently become verified truth', () => {
  const verifier = new ClaimVerifier();
  assert.equal(verifier.verify('Привет!').status, 'UNASSESSED');
  assert.equal(verifier.verify('GuLoader — вредоносный загрузчик.').verifications[0].status, 'UNKNOWN');
  const verdict = evaluateReply('Вода состоит из молекул H2O.', { question: 'Из чего состоит вода?', intent: { factual: true } });
  assert.equal(verdict.ok, true, 'common knowledge does not need a web source');
  assert.equal(verdict.assessments.factualBasis, 'UNASSESSED');
  assert.equal(verdict.assessments.sourceAgreement, 'UNASSESSED');
  assert.equal(Object.keys(verdict.assessments).length, 5);
});

const source = (excerpt) => ({ url: 'https://example.org/review', excerpt, fetchedAt: new Date().toISOString() });
test('high lexical overlap, reordered subject, negation and changed numbers do not establish support', () => {
  const verifier = new ClaimVerifier();
  for (const [claim, excerpt] of [
    ['PyTorch is a training algorithm.', 'PyTorch is not a training algorithm.'],
    ['Alice is the teacher of Bob.', 'Bob is the teacher of Alice.'],
    ['Module version 7 is supported.', 'Module version 8 is supported.'],
    ['The value is < 5.', 'The value is > 5.'],
    ['PyTorch — алгоритм обучения.', 'PyTorch — не алгоритм обучения.'],
  ]) {
    const report = verifier.verify(claim, [source(excerpt)]);
    assert.ok(report.claims.length > 0);
    assert.notEqual(report.verifications[0].status, 'VERIFIED', claim);
  }
  const report = verifier.verify('Python 3.12 supports type parameters.', [source('Python 3.12 supports type parameters.'), source('Python 3.13 supports type parameters.')]);
  assert.equal(report.verifications[0].status, 'VERIFIED', 'different versions can both support a feature');
});

test('matching source wording is reported as text support, not independent truth', () => {
  const verifier = new ClaimVerifier();
  const answer = 'PyTorch is a machine learning library.';
  const report = verifier.verify(answer, [source(answer)]);
  assert.equal(report.status, 'SOURCE_TEXT_MATCH');
  assert.match(verifier.formatForPrompt(report), /не независимую гарантию/);
  const verdict = evaluateReply(answer, { question: 'What is PyTorch?', sourceVerification: report });
  assert.equal(verdict.ok, true);
  assert.equal(verdict.assessments.sourceAgreement, 'SOURCE_TEXT_MATCH');
});

test('self confidence and claimed verification supply no evidence; source conflict reaches final validator', async () => {
  assert.equal(evaluateReply('Источники подтверждают: Флорбекс — новый элемент.', { intent: { factual: true } }).ok, false);
  const selfClaim = 'This assertion is independently verified.';
  assert.equal(evaluateReply(selfClaim, { intent: { factual: true }, sourceVerification: new ClaimVerifier().verify(selfClaim, [source(selfClaim)]) }).ok, false);
  const claim = 'Python 3.12 supports type parameters.';
  const evidence = new ClaimVerifier().verify(claim, [source('Python 3.12 supports not type parameters.')]);
  assert.equal(evaluateReply(claim, { sourceVerification: evidence }).ok, false);
  const knowledgeEngine = { lookup: async () => ({ sources: [source('Python 3.12 supports not type parameters.')] }), formatForPrompt: () => '' };
  const { ask } = setup([claim, claim], { knowledgeEngine });
  assert.notEqual(await ask('Conduct research on Python 3.12'), claim);
});

test('unknown identity is admitted honestly without inventing a biography; ordinary chat is unchanged', async () => {
  const { ask } = setup(['Не знаю. Можешь уточнить контекст?', 'Обнимаю, день и правда выдался тяжёлый.']);
  assert.equal(await ask('Кто такой Флорбекс Кварц?'), 'Не знаю. Можешь уточнить контекст?');
  assert.equal(await ask('Устал сегодня, обними'), 'Обнимаю, день и правда выдался тяжёлый.');
});

test('ambiguous name is a conditional suggestion, never a claim of nonexistence or a fabricated founder', () => {
  const ref = referenceFact('Кто такой Жорж де Мольер?');
  assert.match(ref.text, /Возможно/); assert.match(ref.text, /предположение/);
  assert.doesNotMatch(ref.text, /не существует|основоположник/);
  assert.match(referenceFact('Что такое LARP?').text, /обычно|контекст/);
});

test('inventory needs a model and contents, but explicit assumptions can go to generation', async () => {
  const { ask, calls } = setup(['Если принять массу каждого предмета равной килограмму, сумма масс равна числу предметов в килограммах.']);
  const answer = await ask('Сколько весит инвентарь Стива?');
  assert.match(answer, /состав|количество/); assert.match(answer, /допущен/); assert.doesNotMatch(answer, /\d/);
  assert.equal(calls.length, 0);
  assert.match(await ask('Сколько весит инвентарь Стива, если каждый предмет весит килограмм?'), /Если принять/);
  assert.equal(calls.length, 1);
});

test('OWASP 2025 full ordered categories match independently reviewed fixture, not an obsolete edition', async () => {
  const names = ['Broken Access Control', 'Security Misconfiguration', 'Software Supply Chain Failures', 'Cryptographic Failures', 'Injection', 'Insecure Design', 'Authentication Failures', 'Software or Data Integrity Failures', 'Security Logging and Alerting Failures', 'Mishandling of Exceptional Conditions'];
  assert.deepEqual(OWASP_2025, names);
  const { ask, calls } = setup([]);
  const reply = await ask('Какие уязвимости в OWASP Top 10?');
  names.forEach((name, index) => assert.ok(reply.includes(`A${String(index + 1).padStart(2, '0')}:2025 — ${name}`)));
  assert.doesNotMatch(reply, /2021|CVE-/); assert.equal(calls.length, 0);
});

test('timeouts are not masked by reviewed answers and rejection diagnostics contain no message text', async () => {
  const { ask, logs, engine } = setup([Object.assign(new Error('request timed out'), { code: 'OLLAMA_TIMEOUT' })]);
  const reply = await ask('Кто такой Марк Робер?');
  assert.notEqual(reply, referenceFact('Кто такой Марк Робер?').text);
  assert.notEqual(engine.lastFailureReason, null);
  assert.doesNotMatch(logs.join('\n'), /Марк|Робер|NASA|авторId/);
});

test('retrieval without entailment labels the overview unverified, not false or independently checked', async () => {
  const knowledgeEngine = { lookup: async () => ({ sources: [source('Tensor library documentation.')] }), formatForPrompt: () => '' };
  const answer = 'PyTorch is a machine learning framework.';
  const { ask } = setup([answer], { knowledgeEngine });
  const reply = await ask('Conduct research on PyTorch');
  assert.ok(reply.startsWith(answer));
  assert.match(reply, /unverified overview/);
  assert.doesNotMatch(reply, /independently verified|claim is false/);
});

test('reviewed bilingual fallback definitions satisfy their own obligations without claiming universal verification', () => {
  for (const entry of cases.filter((entry) => referenceFact(entry.question))) {
    const en = referenceFact(entry.question, 'en');
    assert.equal(factVerdict(en.text, en).ok, true, entry.question);
    assert.equal(en.reviewedAt, '2026-11-26');
  }
});
