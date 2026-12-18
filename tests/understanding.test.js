'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FembotGenerator,
  createSeededRandom,
  selectTemplateGroup,
} = require('../src/generator');
const {
  analyzeText,
  extractMath,
  evaluateExpression,
} = require('../src/generator/understanding');

const NOW = new Date(2026, 10, 9, 14, 35, 0);

function generator(seed = 1) {
  return new FembotGenerator({ rng: createSeededRandom(seed) });
}

test('extracts a food topic and keyword from Russian text', () => {
  const analysis = analyzeText('что думаешь про пиццу?', { now: NOW });

  assert.equal(analysis.topic.id, 'food');
  assert.equal(analysis.topic.label, 'еда');
  assert.equal(analysis.keyword, 'пиццу');
  assert.equal(analysis.questionType, 'generic');
  assert.equal(selectTemplateGroup(analysis), 'question_topic');
});

test('extracts an English topic', () => {
  const analysis = analyzeText('do you like pizza?', { now: NOW });

  assert.equal(analysis.topic.id, 'food');
  assert.equal(analysis.topic.label, 'food');
  assert.equal(analysis.lang, 'en');
});

test('detects specialised question types', () => {
  const cases = [
    ['кто ты?', 'identity'],
    ['как дела?', 'wellbeing'],
    ['что ты умеешь?', 'capabilities'],
    ['ты меня любишь?', 'feelings'],
    ['где ты?', 'location'],
    ['какая погода?', 'weather'],
    ['почему небо голубое?', 'why'],
  ];

  for (const [text, expected] of cases) {
    assert.equal(analyzeText(text, { now: NOW }).questionType, expected, text);
  }
});

test('keeps greetings and generic statements on their own template groups', () => {
  assert.equal(selectTemplateGroup(analyzeText('привет', { now: NOW })), 'greeting');
  assert.equal(selectTemplateGroup(analyzeText('просто сообщение', { now: NOW })), 'echo');
  assert.equal(selectTemplateGroup(analyzeText('', { now: NOW })), 'generic');
});

test('detects sentiment and a sad topic', () => {
  const analysis = analyzeText('мне грустно из-за учёбы', { now: NOW });

  assert.equal(analysis.sentiment, 'negative');
  assert.equal(analysis.topic.id, 'study');
  assert.equal(selectTemplateGroup(analysis), 'sad_topic');
});

test('treats only bare continuation phrases as follow-ups', () => {
  const previous = { keyword: 'пиццу', topicId: 'food', topicLabel: 'еда' };

  const followUp = analyzeText('а почему?', { previous, now: NOW });
  assert.equal(followUp.followUp, true);
  assert.equal(selectTemplateGroup(followUp), 'memory');

  const fullQuestion = analyzeText('почему небо голубое?', { previous, now: NOW });
  assert.equal(fullQuestion.followUp, false);
  assert.equal(selectTemplateGroup(fullQuestion), 'question_why');

  const englishFollowUp = analyzeText('tell me more', { previous, now: NOW });
  assert.equal(englishFollowUp.followUp, true);
});

test('uses the previous topic only within its time window', () => {
  const bot = generator(7);

  bot.generate({ text: 'обожаю пиццу', channelId: 'memory', now: NOW });
  const later = new Date(NOW.getTime() + 11 * 60 * 1000);
  const reply = bot.generate({ text: 'а почему?', channelId: 'memory', now: later });

  // Memory expired, so this is a normal question, not a reference to pizza.
  assert.doesNotMatch(reply, /пицц/i);
});

test('evaluates arithmetic safely and refuses bad expressions', () => {
  assert.equal(evaluateExpression('2+2*3'), 8);
  assert.equal(evaluateExpression('(2+2)*3'), 12);
  assert.equal(evaluateExpression('10/0'), null);
  assert.equal(evaluateExpression('2+'), null);
  assert.equal(evaluateExpression('alert(1)'), null);

  assert.equal(extractMath('сколько будет 2+2*3?').result, '8');
  assert.equal(extractMath('2+2*3?').display, '2+2*3 = 8');
  assert.equal(extractMath('2026-11-09'), null);
});

test('answers a math question in the reply', () => {
  const reply = generator(3).generate({
    text: 'сколько будет 2+2*3?',
    channelId: 'math',
    now: NOW,
  });

  assert.match(reply, /2\+2\*3 = 8/);
});

test('answers identity and time questions from local data', () => {
  const bot = generator(4);

  const identity = bot.generate({ text: 'кто ты?', channelId: 'identity', now: NOW });
  assert.match(identity, /FemBot|бот|LLM/i);

  const time = bot.generate({ text: 'который час?', channelId: 'time', now: NOW });
  assert.match(time, /14:35/);

  const date = bot.generate({ text: 'какая сегодня дата?', channelId: 'date', now: NOW });
  assert.match(date, /2026/);
});

test('references the extracted topic in a reply', () => {
  const reply = generator(8).generate({
    text: 'что думаешь про пиццу?',
    channelId: 'topic',
    now: NOW,
  });

  assert.match(reply, /еда|пиццу/i);
});

test('uses per-channel memory for a short follow-up', () => {
  const bot = generator(9);

  bot.generate({ text: 'обожаю пиццу', channelId: 'follow', now: NOW });
  const reply = bot.generate({ text: 'а почему?', channelId: 'follow', now: NOW });

  assert.match(reply, /пиццу/i);
});

test('does not leak braces or mentions from echoed text', () => {
  const reply = generator(10).generate({
    text: 'смотри {name} <@123456789012345678> @everyone',
    authorName: 'Алекс',
    channelId: 'echo',
    now: NOW,
  });

  assert.doesNotMatch(reply, /\{name\}/);
  assert.doesNotMatch(reply, /<@/);
  assert.doesNotMatch(reply, /@everyone/);
});
