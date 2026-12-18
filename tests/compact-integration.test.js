'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runCompact, CASES } = require('../scripts/compact-eval');

test('Discord message path keeps shared dialogue and private persistent project memory separate', async () => {
  const calls = [];
  const client = {
    async check(model) { return { ok: true, model }; },
    async chat(messages) {
      calls.push(messages);
      const english = messages.at(-1).content.includes('laughing');
      return english ? 'With you, not at you. That was a shared joke.' : 'JavaScript и Python подходят для бота. Можно начать со знакомого языка.';
    },
  };
  const report = await runCompact(client);
  assert.equal(report.results.length, CASES.length);
  const get = (id) => report.results.find((item) => item.id === id);
  const shared = calls[1].filter((message) => message.role === 'user').map((message) => message.content).join('\n');
  assert.match(shared, /Tester111/);
  assert.match(shared, /Tester222/);
  assert.match(shared, /JavaScript/);
  for (const id of ['recall', 'reopened']) {
    assert.match(get(id).final, /Сигнал/);
    assert.equal(get(id).attempts.length, 0);
  }
  assert.match(get('other-user').final, /нет сохранённых/);
  assert.doesNotMatch(get('other-user').final, /Сигнал/);
  assert.doesNotMatch(get('reopened-other').final, /Сигнал/);
  assert.match(get('reopened-other').final, /нет сохранённых/);
  assert.equal(get('remember').attempts.length, 0);
  assert.match(get('remember').final, /Сохранил/);
  assert.ok(get('reaction').attempts.length > 0);
  assert.ok(get('emotion').attempts.length > 0);
  assert.doesNotMatch(get('english').final, /[а-яё]/iu);
  assert.ok(get('identifier').attempts[0].text.length > 0);
  assert.ok(get('identifier').final.length > 0);
});

test('shared history retains public turns but does not expose private-memory turns in another user prompt', () => {
  const { ConversationMemory } = require('../src/ai/conversation');
  const memory = new ConversationMemory({ maxMessages: 12 });
  memory.remember('shared', { authorId: '111', userText: 'публичная тема', replyText: 'публичный ответ' });
  memory.remember('shared', { authorId: '111', userText: 'приватный проект', replyText: 'Сигнал', privateMemory: true });
  memory.remember('shared', { authorId: '222', userText: 'другая публичная реплика', replyText: 'понятно' });
  assert.equal(memory.getEntries('shared').length, 6);
  const other = JSON.stringify(memory.buildMessages('shared', Date.now(), { authorId: '222' }));
  assert.match(other, /публичная тема/);
  assert.match(other, /другая публичная реплика/);
  assert.doesNotMatch(other, /Сигнал|приватный проект/);
  assert.match(JSON.stringify(memory.buildMessages('shared', Date.now(), { authorId: '111' })), /Сигнал/);
});
