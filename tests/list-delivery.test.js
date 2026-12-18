'use strict';

/*
 * A requested number of items is part of the question, and a long valid answer
 * must still arrive whole. Both are pinned here with synthetic text: no model,
 * no network.
 *
 * The defect this covers: a "top 10 ..." request answered with one or two numbered lines
 * passed every existing quality check, and a long list could hit the delivery
 * cap and lose its tail.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  countListItems,
  evaluateReply,
  requestedItemCount,
} = require('../src/personality/responsePolicy');
const { splitForDiscord } = require('../src/bot');
const { listContractHint, ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator, createSeededRandom } = require('../src/generator');

const TEN_DETECTIVES = [
  ['Detective Conan (Case Closed)', 'школьный детектив, который идёт десятилетиями'],
  ['Death Note', 'детективная дуэль двух умов с мистическим допущением'],
  ['Monster', 'медленный психологический триллер про врача и убийцу'],
  ['Psycho-Pass', 'киберпанк-детектив о системе, измеряющей склонность к преступлению'],
  ['Steins;Gate', 'детективная петля времени вокруг исчезновения человека'],
  ['Higurashi: When They Cry', 'деревенская загадка с повторяющимися днями'],
  ['Erased (Boku dake ga Inai Machi)', 'поиск похитителя из прошлого'],
  ['The Perfect Insider', 'замкнутая комната на исследовательском острове'],
  ['Beautiful Bones', 'дело на серию, специалист по костям'],
  ['Undead Girl Murder Farce', 'детектив с фантастическими персонажами'],
];

const tenItemAnswer = TEN_DETECTIVES
  .map(([title, note], index) => `${index + 1}. ${title} — ${note}.`)
  .join('\n');

// ------------------------------------------------------ request detection ----

test('a requested number of items is read from the question', () => {
  assert.equal(requestedItemCount('Фем, топ 10 аниме по жанру детектив'), 10);
  assert.equal(requestedItemCount('топ-5 фильмов про космос'), 5);
  assert.equal(requestedItemCount('перечисли 7 книг о Риме'), 7);
  assert.equal(requestedItemCount('give me top 3 movies'), 3);
  assert.equal(requestedItemCount('5 примеров нормализации данных'), 5);
});

test('an ordinary question is not a list request', () => {
  assert.equal(requestedItemCount('Фем, кем был Бенджамин Нетаньяху?'), 0);
  assert.equal(requestedItemCount('что ты знаешь о Палантире?'), 0);
  assert.equal(requestedItemCount('топ 99 всего на свете'), 0, 'an implausible count is not a contract');
  assert.equal(requestedItemCount('топ аниме'), 0);
});

test('the item contract reaches the prompt only for a numbered request', () => {
  assert.match(listContractHint('ru', 10), /ровно 10 пунктов/u);
  assert.match(listContractHint('en', 3), /exactly 3 items/u);
  assert.equal(listContractHint('ru', 0), '', 'an ordinary turn pays nothing for this rule');
  assert.equal(listContractHint('en', requestedItemCount('что ты знаешь о Палантире?')), '');
});

test('list items are counted from numbered and bulleted lines only', () => {
  assert.equal(countListItems(tenItemAnswer), 10);
  assert.equal(countListItems('1) раз\n2) два\n- три\n• четыре'), 4);
  assert.equal(countListItems('Просто абзац текста без списка. Ещё одно предложение.'), 0);
  assert.equal(countListItems(''), 0);
});

// ------------------------------------------------------------ the check ----

test('a list that stops at the third entry of ten is rejected as incomplete', () => {
  const partial = TEN_DETECTIVES.slice(0, 3)
    .map(([title, note], index) => `${index + 1}. ${title} — ${note}.`)
    .join('\n');
  const verdict = evaluateReply(partial, {
    question: 'Фем, топ 10 аниме по жанру детектив',
    substantive: true,
    recent: [],
  });
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'incomplete-list');
  assert.equal(verdict.assessments.structure, 'incomplete-list');
});

test('a complete ten-item answer passes the list check', () => {
  const verdict = evaluateReply(tenItemAnswer, {
    question: 'Фем, топ 10 аниме по жанру детектив',
    substantive: true,
    recent: [],
  });
  assert.notEqual(verdict.assessments.structure, 'incomplete-list');
});

test('a prose answer without list markers is judged by the other checks, not this one', () => {
  const prose = 'Детективных аниме много: Conan, Monster, Psycho-Pass и Psycho-Pass 2 — каждый по-своему '
    + 'строит расследование, и перечислять их без числа не значит перечислить все.';
  const verdict = evaluateReply(prose, {
    question: 'Фем, топ 10 аниме по жанру детектив',
    substantive: true,
    recent: [],
  });
  assert.notEqual(verdict.reason, 'incomplete-list');
});

test('a question with no number is never failed for its list length', () => {
  const answer = '1. Conan — классика.\n2. Monster — триллер.';
  const verdict = evaluateReply(answer, { question: 'какие детективные аниме посмотреть?', substantive: true, recent: [] });
  assert.notEqual(verdict.reason, 'incomplete-list');
});

// -------------------------------------------------------------- delivery ---

test('a ten-item answer is delivered whole, without a truncation notice', () => {
  const long = `${tenItemAnswer}\n\n${'Пояснение к списку. '.repeat(120)}`;
  const parts = splitForDiscord(long);
  const joined = parts.join('\n');
  assert.ok(parts.length <= 5, `a valid answer must fit the delivery cap: ${parts.length} parts`);
  assert.ok(parts.every((part) => part.length <= 1900), 'every part fits one Discord message');
  assert.doesNotMatch(joined, /обрезан при доставке/u);
  for (const [title] of TEN_DETECTIVES) {
    assert.ok(joined.includes(title), `${title} must survive delivery`);
  }
});

test('a short ten-item answer is delivered in one message', () => {
  assert.deepEqual(splitForDiscord(tenItemAnswer), [tenItemAnswer]);
});

// --------------------------------------------------- one real turn, faked ---

const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const NOW = new Date(2026, 10, 26, 12, 0, 0);

/** An engine whose model answers with the scripted texts, in order. */
function scriptedEngine(script) {
  let index = 0;
  const calls = [];
  const engine = new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(29) }),
    settings: {
      aiEnabled: true,
      ollamaModel: 'qwen3.5:4b',
      aiTimeoutMs: 5_000,
      aiNumPredict: 600,
      knowledgeEnabled: false,
      truthCheckEnabled: false,
    },
    logger: SILENT,
    client: {
      check: async (model) => ({ ok: true, model }),
      chat: async (messages) => {
        calls.push(messages);
        return script[Math.min(index++, script.length - 1)];
      },
    },
  });
  const ask = (text, channelId = 'list') => engine.generate({ text, authorName: 'Алекс', authorId: 'u1', channelId, now: NOW });
  return { ask, calls };
}

test('a model that stops at three of ten items is asked once more and the ten arrive', async () => {
  const partial = TEN_DETECTIVES.slice(0, 3).map(([title, note], i) => `${i + 1}. ${title} — ${note}.`).join('\n');
  const { ask, calls } = scriptedEngine([partial, tenItemAnswer]);
  const reply = await ask('Фем, топ 10 аниме по жанру детектив');

  assert.equal(calls.length, 2, 'exactly one corrective attempt');
  const items = reply.split('\n').filter((line) => /^\d+\./.test(line));
  assert.equal(items.length, 10, 'the delivered answer keeps all ten numbered lines');
  assert.doesNotMatch(reply, /не удалось получить нормальный ответ/u);
  // The corrective attempt is told what was wrong, and the line structure of
  // the answer was not flattened by the chat clean-up.
  const hint = calls[1][0].content;
  assert.match(hint, /ровно 10 пунктов/u);
});

test('a ten-item answer is not cut after two sentences by the reply clean-up', async () => {
  const { ask } = scriptedEngine([tenItemAnswer]);
  const reply = await ask('Фем, топ 10 аниме по жанру детектив');
  assert.equal(reply.split('\n').filter((line) => /^\d+\./.test(line)).length, 10);
  assert.ok(reply.length > 400, 'the whole list survives, not a two-sentence summary');
});
