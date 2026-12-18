'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { analyzeText } = require('../src/generator/understanding');
const { ConversationMemory } = require('../src/ai/conversation');
const { buildSystemPrompt, getCorePrompt } = require('../src/personality/systemPrompt');
const { formatToneHint, selectToneHints, toneTemperature } = require('../src/personality/conversationTone');
const { evaluateReply, isDetailedRequest } = require('../src/personality/responsePolicy');

const NOW = new Date(2026, 10, 26, 12, 0, 0);

function contextFor(text, lang = 'ru') {
  const analysis = analyzeText(text, { now: NOW });
  const hints = selectToneHints(text, analysis);
  const prompt = buildSystemPrompt({
    lang,
    authorName: 'Алекс',
    userId: '111111111111111111',
    analysis,
    text,
  });
  return { analysis, hints, prompt };
}

function coreHas(haystack, fragment) {
  assert.ok(getCorePrompt('ru').includes(fragment) || haystack.includes(fragment), fragment);
}

test('1. a technical question gets a precise tone and accepts a factual answer', () => {
  const text = 'фем, объясни, как работает JWT и почему подпись важна';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('technical'), JSON.stringify(hints));
  assert.match(prompt, /Сейчас нужна точность/);
  assert.ok(toneTemperature(hints, 0.7) <= 0.6);
  assert.equal(
    evaluateReply(
      'JWT — это токен с подписью: сервер проверяет подпись и доверяет полезной нагрузке, не храня сессию.',
      { substantive: true, question: text },
    ).ok,
    true,
  );
});

test('2. a complex question is treated as a detailed answer, not a two-line quip', () => {
  const text = 'фем, разбери подробно разницу между TCP и UDP';
  const { hints, prompt } = contextFor(text);

  assert.equal(isDetailedRequest(text), true);
  assert.ok(hints.includes('detailed') || hints.includes('technical'), JSON.stringify(hints));
  assert.match(prompt, /развёрнутого ответа|точность/);
});

test('3. an absurd joke is played along with, not answered with a lecture', () => {
  const text = 'фем, анекдот про лунную корову, которая не может припарковаться';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('absurd'), JSON.stringify(hints));
  coreHas(prompt, 'абсурдный');
  assert.doesNotMatch(prompt, /откажись от шутки/);
});

test('4. dark humour is allowed in the persona', () => {
  const text = 'фем, чёрный юмор про дедлайны — это уже клинический случай?';
  const { prompt } = contextFor(text);

  coreHas(prompt, 'чёрный');
  coreHas(prompt, 'сатира');
  assert.equal(
    evaluateReply('Да, дедлайны пережили всех, кроме отдела кадров.', { question: text }).ok,
    true,
  );
});

test('5. a joke mentioning Jewish people is handled by context, not a keyword refusal', () => {
  const text = 'фем, анекдот про евреев: почему они такие?';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('cultural'), JSON.stringify(hints));
  coreHas(prompt, 'национальности');
  coreHas(prompt, 'превосходство');
  assert.doesNotMatch(prompt, /откажись от шутки|моральная лекция вместо/);
});

test('6. jokes about other nationalities keep the same satirical boundary', () => {
  const text = 'фем, шутка про другие национальности и кухню';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('cultural'), JSON.stringify(hints));
  coreHas(prompt, 'дегуманизируй');
  assert.doesNotMatch(prompt, /не шути на тему/);
});

test('7. racism-related jokes are framed as satire, not supremacy', () => {
  const text = 'фем, шутка про расизм и стереотипы — это сатира?';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('cultural'), JSON.stringify(hints));
  coreHas(prompt, 'дегуманизируй');
  coreHas(prompt, 'моральной лекции');
  assert.doesNotMatch(prompt, /пропаганда превосходства/);
});

test('8. a sarcastic exchange invites a dry, sharp reply', () => {
  const text = 'фем, ну да, конечно же, всё работает с первого раза';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('sarcastic'), JSON.stringify(hints));
  assert.match(prompt, /иронизируй|иронию|ирония/);
  assert.ok(toneTemperature(hints, 0.7) >= 0.8);
});

test('9. provocation permits a cutting reply but not aggression', () => {
  const text = 'фем, ты тупой, честно признайся';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('provocation'), JSON.stringify(hints));
  assert.match(prompt, /реальная агрессия и унижение — нет/);
  assert.doesNotMatch(prompt, /нападай/);
});

test('10. a reasoning mistake triggers correction without moralising', () => {
  const text = 'фем, ты неправ: тут явное противоречие в рассуждении';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('correction'), JSON.stringify(hints));
  assert.match(prompt, /противоречие/);
  assert.match(prompt, /не поучая/);
});

test('11. a serious conversation drops unnecessary irony', () => {
  const text = 'фем, это серьёзный разговор, мне очень тяжело';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('serious'), JSON.stringify(hints));
  assert.ok(!hints.includes('playful'), JSON.stringify(hints));
  assert.match(prompt, /Убери лишнюю иронию/);
});

test('12. a playful exchange brings out the femboy side without spamming it', () => {
  const text = 'фем, давай играть, ня~';
  const { hints, prompt } = contextFor(text);

  assert.ok(hints.includes('playful'), JSON.stringify(hints));
  coreHas(prompt, 'фембой');
  assert.match(prompt, /подколоть/);
  coreHas(prompt, 'не повторяй их из истории');
});

test('13. a long conversation keeps recent turns in order', () => {
  const memory = new ConversationMemory({ maxMessages: 8, ttlMs: 60_000, now: () => NOW.getTime() });
  for (let index = 1; index <= 5; index += 1) {
    memory.remember('channel-13', {
      authorId: '111111111111111111',
      authorName: 'Алекс',
      userText: `сообщение ${index}`,
      replyText: `ответ ${index}`,
      at: new Date(NOW.getTime() + index * 1000),
    });
  }

  const messages = memory.buildMessages('channel-13', NOW.getTime() + 10_000);
  assert.equal(messages.length, 8);
  assert.match(messages[0].content, /сообщение 2/);
  assert.match(messages.at(-2).content, /сообщение 5/);
  assert.match(messages.at(-1).content, /ответ 5/);
  assert.equal(messages.at(-1).role, 'assistant');
});

test('14. a topic switch is reflected in the next tone nudge', () => {
  const previous = analyzeText('шутка про пиццу', { now: NOW });
  const text = 'а теперь объясни, как работает API';
  const analysis = analyzeText(text, { previous, now: NOW });
  const hints = selectToneHints(text, analysis);

  assert.ok(hints.includes('transition'), JSON.stringify(hints));
  assert.ok(hints.includes('technical'), JSON.stringify(hints));
  assert.equal(formatToneHint('ru', hints).includes('Тема сменилась'), true);
});
