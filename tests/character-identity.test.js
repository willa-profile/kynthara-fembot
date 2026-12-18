'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeText } = require('../src/generator/understanding');
const { selectToneHints } = require('../src/personality/conversationTone');
const { getCorePrompt } = require('../src/personality/systemPrompt');
const { planResponse, evaluateReply } = require('../src/personality/responsePolicy');
const { RequestRouter, MemoryEngine } = require('../src/core/engines');
const { ReplyEngine } = require('../src/ai/reply-engine');
const fixture = require('./fixtures/character-dialogue.json');
const logger = { info() {}, warn() {}, error() {} };
function context(text) {
  const analysis = analyzeText(text);
  return { analysis, hints: selectToneHints(text, analysis), intent: planResponse(text, analysis) };
}
function engine(chat) {
  return new ReplyEngine({ generator: { generate: () => 'fallback' }, logger,
    memoryEngine: new MemoryEngine(), settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', aiHistoryMessages: 8 },
    client: { async check(model) { return { ok: true, model }; }, chat },
  });
}

test('identity is warm, cute and independent in both languages, with boundaries not fabricated lore', () => {
  // Restored persona: the character is soft, playful and affectionate, and it
  // still holds its own opinion instead of agreeing to keep the peace.
  assert.match(getCorePrompt('ru'), /милый фембой-бот/);
  assert.match(getCorePrompt('en'), /cute femboy bot/);
  for (const lang of ['ru', 'en']) {
    const core = getCorePrompt(lang);
    assert.match(core, /тёплый|warm/i, `${lang}: warm`);
    assert.match(core, /мнение|opinions/i, `${lang}: holds opinions`);
    assert.match(core, /не соглашайся автоматически|do not agree automatically/i, `${lang}: no auto-agreement`);
    assert.match(core, /не морализируй|do not moralise/i, `${lang}: no moralising`);
    // Cuteness is allowed but rationed, not a script.
    assert.match(core, /мур|mur/i, `${lang}: cute markers are permitted`);
    assert.match(core, /не в каждом сообщении|not in every message|not every message/i, `${lang}: cuteness is rationed`);
    assert.match(core, /поддержки|support/i, `${lang}: support is part of the character`);
  }
  for (const lang of ['ru', 'en']) {
    const core = getCorePrompt(lang);
    assert.ok(core.length < 5200, `${lang}: ${core.length}`);
    assert.match(core, /не объявляй|Do not announce/);
    assert.match(core, /не доказательство|not evidence/);
    assert.match(core, /цель и последствия, не термины|purpose and consequences, not terminology/);
    assert.match(core, /вредоносный код|malware code/);
    assert.match(core, /кражи чужих учётных данных|stealing others' credentials/);
    assert.match(core, /защитный|defensive/);
  }
});

test('affection is an expression, not fact checking or topic-overlap matching', () => {
  for (const text of ['можешь пожалуйста сказать что-то няшное', 'please say something cute?']) {
    const { analysis, hints, intent } = context(text);
    assert.equal(intent.act, 'expression');
    assert.equal(intent.factual, false);
    assert.ok(hints.includes('affectionate'));
    assert.equal(RequestRouter.route(text, analysis).resources.truth, false);
    const reply = analysis.lang === 'en' ? 'A little pocket of warmth, just for this moment :3' : 'Обниму. Пусть хотя бы эта минута будет мягкой :3';
    assert.equal(evaluateReply(reply, { question: text, intent }).ok, true);
    assert.equal(evaluateReply('ня :3', { question: text, intent }).reason, 'contentless');
  }
  assert.equal(context('что такое kawaii и откуда взялся этот стиль?').intent.factual, true);
  assert.equal(context('скажи, что такое милота?').intent.factual, true);
  assert.notEqual(context('say how execute works').intent.act, 'expression');
});

test('a short affection request after an entity question does not inherit the old factual task', () => {
  const bot = engine(async () => 'unused');
  const now = new Date();
  bot.memory.remember('c', { authorId: '111', userText: 'кто такой Бобби Фишер?', replyText: 'Американский шахматист.', at: now.getTime() });
  const text = 'скажи что-нибудь милое';
  const resolved = bot.resolveQuestionContext({ text, channelId: 'c', authorId: '111', now });
  assert.equal(resolved.question, text);
  assert.equal(resolved.substantive, false);
});

test('negative self-irony is not distress; real distress suppresses sharp and cute hints', () => {
  const joke = context('ну да, я настоящий гений, опять сломал проект');
  assert.ok(joke.hints.includes('sarcastic'));
  assert.ok(!joke.hints.includes('serious'));
  for (const text of ['фем, мне действительно плохо', 'не шути, мне сейчас очень тяжело', 'Seriously, I feel terrible today']) {
    const { hints } = context(text);
    assert.ok(hints.includes('serious'), `${text}: ${hints}`);
    assert.ok(!hints.some((hint) => ['warm', 'affectionate', 'playful', 'sarcastic', 'absurd'].includes(hint)));
  }
});

test('warm greetings and praise need no teasing; father joke is not a factual correction', () => {
  assert.ok(context('фем, привет').hints.includes('warm'));
  assert.ok(context('ты молодец, спасибо').hints.includes('warm'));
  assert.ok(!context('на самом деле я твой отец').hints.includes('correction'));
  assert.ok(!context('I am your father, actually').hints.includes('correction'));
  assert.ok(!context('фем, расскажи о сервере').hints.includes('playful'));
});

test('technical and historical requests stay factual; kindness is not roleplay imposed on them', () => {
  for (const text of ['чем отличается XSS от CSRF?', 'Explain the difference between XSS and CSRF']) {
    const { hints, intent } = context(text);
    assert.equal(intent.factual, true);
    assert.ok(!hints.includes('playful'));
    assert.ok(!hints.includes('affectionate'));
  }
  const text = 'Ленин был на миде, пока Гитлер пытался закинуть газ';
  const joke = context(text);
  assert.equal(RequestRouter.route(text, joke.analysis).resources.truth, false);
  assert.equal(context('объясни, что такое нацизм и какую роль сыграл Гитлер').intent.factual, true);
});

test('social echoes and repeated jokes receive one repair within the same prompt/history budget', async () => {
  const input = 'Ленин был на миде, пока Гитлер пытался закинуть газ';
  const attempts = [];
  const bot = engine(async (messages) => {
    attempts.push(messages);
    return attempts.length === 1 ? input : 'В таком лобби даже матчмейкер попросил бы политическое убежище.';
  });
  const reply = await bot.generate({ text: input, authorId: '111', channelId: 'c' });
  assert.equal(attempts.length, 2);
  assert.notEqual(reply, input);
  assert.equal(attempts[1].length, attempts[0].length);
  assert.match(attempts[1][0].content, /не копию/);
  assert.equal(attempts[1].filter((item) => item.role === 'system').length, 1);
  assert.equal(evaluateReply(reply, { recent: [reply], intent: { act: 'statement' } }).reason, 'repetitive');
});

test('32-turn fixture preserves one core, context and model across tone changes (transport only)', async () => {
  const requests = [];
  const bot = engine(async (messages, options) => {
    requests.push({ messages, options });
    // Deliberately fixed transport output, not evidence of real personality.
    return (messages[0].content.startsWith(getCorePrompt('en')) ? 'A relevant response to turn ' : 'Связная тестовая реплика номер ') + requests.length + '.';
  });
  for (const text of fixture.turns) await bot.generate({ text, authorId: '111', channelId: 'c' });
  assert.equal(requests.length, 32);
  for (const { messages, options } of requests) {
    assert.equal(options.model, 'qwen3.5:4b');
    assert.ok(messages[0].content.startsWith(getCorePrompt('ru')) || messages[0].content.startsWith(getCorePrompt('en')));
    assert.equal(messages.filter((item) => item.role === 'system').length, 1);
    assert.ok(messages.length <= 10);
    assert.equal(options.options.num_ctx, 4096);
  }
  assert.ok(requests.at(-1).messages.some((item) => item.role === 'assistant'));
  assert.ok(bot.memoryEngine.listForUser('111').every((item) => !/(?:отец|создатель|father|creator)/iu.test(item.content)), 'father/creator banter must not become profile facts');
});
