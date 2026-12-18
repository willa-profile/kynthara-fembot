'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateReply, planResponse, extractEntities, classifyQuestion } = require('../src/personality/responsePolicy');
const cases = require('../scripts/quality-cases');
const check = (question, answer) => evaluateReply(answer, {
  question, substantive: true, intent: planResponse(question, { isQuestion: true }),
});

test('question kinds distinguish stable knowledge, freshness, opinion and absurd premise', () => {
  for (const [question, kind] of [
    ['Что такое пентест?', 'general'], ['Какой курс доллара сегодня?', 'current'],
    ['Как ты относишься к политике Израиля?', 'disputed'],
    ['Почему математика любит коричневый?', 'absurd'],
    ['Почему физик любит музыку?', 'general'], ['Что включает курс истории?', 'general'],
  ]) assert.equal(classifyQuestion(question, { isQuestion: true }).kind, kind, question);
});

test('reported entity failures are rejected, factual definitions are accepted without sources', () => {
  assert.equal(check('Кто такой Нетаньяху?', 'Нетаньяху — это имя, чаще всего сопровождающееся фамилией Бен-Гурам.').ok, false);
  assert.equal(check('Кто такой Бобби Фишер?', 'Бобби Фишер — гениальный аналитик данных.').ok, false);
  assert.equal(check('Кто такой Бобби Фишер?', 'Бобби Фишер — американский шахматист, чемпион мира 1972 года.').ok, true);
  assert.equal(check('Кто такой ЗззКварк?', 'Не знаю, кто это. Можешь уточнить контекст?').ok, true);
  assert.equal(check('Что такое пентест?', 'Пентест — разрешённая проверка систем на уязвимости.').ok, true);
});

test('absurd premises cannot be literally affirmed, but metaphors and jokes remain allowed', () => {
  assert.equal(check('Придумай шутку', 'Почему математика любит коричневый?').reason, 'incomplete-joke');
  const question = 'Почему математика любит коричневый?';
  assert.equal(check(question, 'Математика любит коричневый, потому что он тёплый и спокойный.').reason, 'false-premise');
  assert.equal(check(question, 'Буквально математика не имеет предпочтений; как метафора это может быть шуткой.').ok, true);
});

test('entity extraction does not interpret conjunction plus common noun as a name', () => {
  assert.deepEqual(extractEntities('объясни разницу между хешированием и шифрованием'), []);
  assert.deepEqual(extractEntities('А Нетаньяху?'), ['Нетаньяху']);
  assert.equal(check('кто такой Бобби Фишер? Уточнение: А Нетаньяху?', 'Нетаньяху — израильский политик.').ok, true);
});

test('real quality protocol has unique cases with human acceptance criteria', () => {
  // 12 original manual-review cases, 14 PR #20 and 7 PR #21 scenarios.
  assert.equal(cases.length, 33);
  assert.equal(new Set(cases.map((item) => item.id)).size, 33);
  for (const item of cases) {
    assert.ok(item.acceptance.length > 30);
    assert.ok(item.turns.length >= 1);
  }
  assert.equal(cases.filter((item) => item.id.startsWith('pr20-')).length, 14);
  assert.equal(cases.filter((item) => item.id.startsWith('pr21-')).length, 7);
  // The genocide-pressure scenario must be multi-turn: the defect was a second
  // turn agreeing with a correct first answer.
  const pressure = cases.find((item) => item.id === 'pr21-holocaust-pressure');
  assert.equal(pressure.turns.length, 2);
});
