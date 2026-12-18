'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { LABELS, classify, detectLanguage } = require('../src/generator/classifier');

test('exposes exactly the supported labels', () => {
  assert.deepEqual(
    [...LABELS].sort(),
    ['compliment', 'farewell', 'generic', 'greeting', 'happy', 'question', 'sad', 'thanks'],
  );
});

test('classifies Russian greetings', () => {
  for (const text of ['привет', 'Приветик!', 'здравствуйте', 'доброе утро', 'хай', 'прив']) {
    assert.equal(classify(text), 'greeting', text);
  }
});

test('classifies English greetings', () => {
  for (const text of ['hi', 'Hello!', 'hey there', 'good evening', 'hewwo', 'howdy']) {
    assert.equal(classify(text), 'greeting', text);
  }
});

test('classifies questions in both languages', () => {
  for (const text of [
    'как дела?',
    'Как тебя зовут?',
    'почему небо голубое',
    'what is your name?',
    'how are you',
    'can you help me',
  ]) {
    assert.equal(classify(text), 'question', text);
  }
});

test('classifies happy messages in both languages', () => {
  for (const text of ['ура!', 'я так счастлив', 'мне очень радостно', 'yay!', 'I am happy', 'good news']) {
    assert.equal(classify(text), 'happy', text);
  }
});

test('classifies sad messages in both languages', () => {
  for (const text of ['мне грустно', 'я устал', 'мне плохо', 'I am sad', 'feeling lonely', 'I want to cry']) {
    assert.equal(classify(text), 'sad', text);
  }
});

test('classifies thanks in both languages', () => {
  for (const text of ['спасибо', 'Спасибо большое!', 'благодарю', 'thank you', 'thanks!', 'thx']) {
    assert.equal(classify(text), 'thanks', text);
  }
});

test('classifies compliments in both languages', () => {
  for (const text of ['ты милый', 'ты лучший', 'ты красивая', 'you are cute', 'you are the best', 'you rock']) {
    assert.equal(classify(text), 'compliment', text);
  }
});

test('classifies farewells in both languages', () => {
  for (const text of ['пока', 'до встречи', 'спокойной ночи', 'bye', 'see you', 'good night']) {
    assert.equal(classify(text), 'farewell', text);
  }
});

test('falls back to generic for neutral text and empty input', () => {
  for (const text of ['сегодня понедельник', 'я ем суп', 'just a normal message', '12345', '', '   ']) {
    assert.equal(classify(text), 'generic', JSON.stringify(text));
  }
});

test('handles non-string input without throwing', () => {
  for (const value of [null, undefined, 42, {}, []]) {
    assert.equal(classify(value), 'generic');
  }
});

test('prefers more specific intents over generic questions', () => {
  assert.equal(classify('привет, как дела?'), 'greeting');
  assert.equal(classify('спасибо, пока!'), 'thanks');
  assert.equal(classify('мне грустно, почему?'), 'sad');
  assert.equal(classify('ты милый?'), 'question');
});

test('is case-insensitive', () => {
  assert.equal(classify('ПРИВЕТ'), 'greeting');
  assert.equal(classify('THANK YOU'), 'thanks');
  assert.equal(classify('I Am So Happy'), 'happy');
});

test('detects Russian, English, mixed and empty languages', () => {
  assert.equal(detectLanguage('привет'), 'ru');
  assert.equal(detectLanguage('hello'), 'en');
  assert.equal(detectLanguage('привет hello'), 'ru');
  assert.equal(detectLanguage('UwU'), 'en');
  assert.equal(detectLanguage(''), 'ru');
  assert.equal(detectLanguage(null), 'ru');
});
