'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FembotGenerator,
  createSeededRandom,
  TEMPLATES,
  PLACEHOLDERS,
  MAX_MESSAGE_LENGTH,
} = require('../src/generator');

const CYRILLIC = /[а-яё]/i;
const UNRESOLVED_PLACEHOLDER = /\{[\p{L}\p{N}_]+\}/u;

function generator(seed = 1, options = {}) {
  return new FembotGenerator({ rng: createSeededRandom(seed), ...options });
}

test('returns a non-empty, trimmed string', () => {
  const bot = generator();
  const reply = bot.generate({ text: 'привет', authorName: 'Алекс', channelId: 'channel-1' });

  assert.equal(typeof reply, 'string');
  assert.ok(reply.length > 0);
  assert.equal(reply, reply.trim());
  assert.ok(reply.length <= MAX_MESSAGE_LENGTH);
});

test('responds to empty and whitespace-only messages without throwing', () => {
  const bot = generator();
  for (const text of ['', '   ', '\n\t', null, undefined, 42]) {
    const reply = bot.generate({ text, channelId: 'empty' });
    assert.equal(typeof reply, 'string');
    assert.ok(reply.length > 0);
  }
});

test('uses Russian templates for Russian input', () => {
  const bot = generator(7);
  for (let i = 0; i < 20; i += 1) {
    const reply = bot.generate({ text: 'привет, как твои дела?', authorName: 'Алекс', channelId: 'ru' });
    assert.match(reply, CYRILLIC);
  }
});

test('uses English templates for English input', () => {
  const bot = generator(8);
  for (let i = 0; i < 20; i += 1) {
    const reply = bot.generate({ text: 'hello there, how are you?', authorName: 'Alex', channelId: 'en' });
    assert.doesNotMatch(reply, CYRILLIC);
  }
});

test('renders every placeholder for every category', () => {
  const samples = {
    greeting: 'привет',
    question: 'как дела?',
    happy: 'ура, я счастлив',
    sad: 'мне грустно',
    thanks: 'спасибо',
    compliment: 'ты милый',
    farewell: 'пока',
    generic: 'сегодня понедельник',
  };

  const bot = generator(11);
  for (const [category, text] of Object.entries(samples)) {
    for (let i = 0; i < 10; i += 1) {
      const reply = bot.generate({ text, authorName: 'Алекс', channelId: category });
      assert.ok(reply.length > 0);
      assert.doesNotMatch(reply, UNRESOLVED_PLACEHOLDER, `${category}: ${reply}`);
    }
  }
});

test('all templates use only known placeholders', () => {
  const allowed = new Set(PLACEHOLDERS);

  for (const [lang, categories] of Object.entries(TEMPLATES)) {
    for (const [category, templates] of Object.entries(categories)) {
      assert.ok(Array.isArray(templates) && templates.length >= 5, `${lang}/${category}`);

      for (const template of templates) {
        const placeholders = [...template.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
        for (const placeholder of placeholders) {
          assert.ok(allowed.has(placeholder), `${lang}/${category}: {${placeholder}}`);
        }
        assert.doesNotMatch(template.replace(/\{\w+\}/g, ''), /[{}]/, `${lang}/${category}: ${template}`);
      }
    }
  }
});

test('avoids repeating the same reply in a channel', () => {
  const bot = generator(42);
  const replies = [];

  for (let i = 0; i < 60; i += 1) {
    replies.push(bot.generate({ text: 'просто сообщение', authorName: 'Алекс', channelId: 'repeat' }));
  }

  assert.ok(new Set(replies).size >= 40, `unique replies: ${new Set(replies).size}`);

  for (let i = 1; i < replies.length; i += 1) {
    assert.notEqual(replies[i], replies[i - 1], `duplicate at index ${i}`);
  }
});

test('anti-repeat also works with a constant RNG', () => {
  const bot = new FembotGenerator({ rng: () => 0, historySize: 12 });
  const replies = [];

  for (let i = 0; i < 6; i += 1) {
    replies.push(bot.generate({ text: 'просто сообщение', channelId: 'constant' }));
  }

  assert.equal(new Set(replies).size, replies.length);
  for (let i = 1; i < replies.length; i += 1) {
    assert.notEqual(replies[i], replies[i - 1]);
  }
});

test('keeps separate history per channel', () => {
  const bot = generator(99);
  const first = bot.generate({ text: 'привет', channelId: 'a' });
  bot.generate({ text: 'привет', channelId: 'b' });
  bot.reset('a');
  const afterReset = bot.generate({ text: 'привет', channelId: 'a' });

  assert.equal(typeof first, 'string');
  assert.equal(typeof afterReset, 'string');
});

test('is deterministic with the same seed', () => {
  const one = generator(123);
  const two = generator(123);

  for (let i = 0; i < 15; i += 1) {
    assert.equal(
      one.generate({ text: 'hello', authorName: 'Alex', channelId: 'same' }),
      two.generate({ text: 'hello', authorName: 'Alex', channelId: 'same' }),
    );
  }
});

test('sanitizes mention-like author names', () => {
  const bot = generator(5);
  const reply = bot.generate({
    text: 'hello',
    authorName: '@everyone <@123456789012345678>',
    channelId: 'mentions',
  });

  assert.ok(!reply.includes('@everyone'), reply);
  assert.ok(!reply.includes('<@'), reply);
});

test('never exceeds the Discord-safe length with a huge name', () => {
  const bot = generator(3);
  const reply = bot.generate({
    text: 'привет',
    authorName: 'A'.repeat(5000),
    channelId: 'long',
  });

  assert.ok(reply.length <= MAX_MESSAGE_LENGTH);
});

test('generated replies stay within 2000 characters for every category', () => {
  const samples = [
    'привет',
    'как дела?',
    'ура!',
    'мне грустно',
    'спасибо',
    'ты милый',
    'пока',
    'обычное сообщение',
    'hello',
    'what is up?',
    'yay',
    'I am sad',
    'thanks',
    'you are cute',
    'bye',
    'just talking',
  ];

  const bot = generator(2024);
  for (const text of samples) {
    for (let i = 0; i < 5; i += 1) {
      const reply = bot.generate({ text, authorName: 'Alex', channelId: 'length' });
      assert.ok(reply.length <= 2000, `${text} -> ${reply.length}`);
    }
  }
});
