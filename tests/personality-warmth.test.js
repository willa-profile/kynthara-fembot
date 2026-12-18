'use strict';

/**
 * Personality regression: FemBot is cute, warm and playful again.
 *
 * These tests assert properties, not sentences. They must not fail because a
 * cute word moved one line, and they must not pass for a bot that turns into
 * syrup or forgets how to disagree.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { analyzeText } = require('../src/generator/understanding');
const { selectToneHints, formatToneHint } = require('../src/personality/conversationTone');
const { getCorePrompt, getCorePromptVersion } = require('../src/personality/systemPrompt');
const { planResponse, evaluateReply } = require('../src/personality/responsePolicy');
const { purposeHint, classifyPurpose } = require('../src/personality/conversationIntent');
const { FembotGenerator } = require('../src/generator');

const CUTE_MARKERS = /(?:^|[^\p{L}])(?:мур+|ня+|няш\w*|:3|uwu)(?:[^\p{L}]|$)/giu;

function hintsFor(text) {
  const analysis = analyzeText(text);
  return selectToneHints(text, analysis);
}

function nudge(text) {
  return formatToneHint(analyzeText(text).lang, hintsFor(text));
}

function markerCount(text) {
  return [...String(text).matchAll(CUTE_MARKERS)].length;
}

test('1. a greeting can be answered warmly, and the greeting path is not a service script', () => {
  const hints = hintsFor('фем, привет');
  assert.ok(hints.includes('warm'), JSON.stringify(hints));

  const nudgeRu = nudge('фем, привет');
  assert.match(nudgeRu, /тепл|дружелюб/i);
  // A greeting answer that is warm and human passes the reply policy.
  const warm = evaluateReply('Хеллоу! Мур, я тут. Что будем делать? :3', {
    question: 'фем, привет',
    intent: planResponse('фем, привет', analyzeText('фем, привет')),
  });
  assert.equal(warm.ok, true, warm.reason);
  // A hollow support-bot opener still does not.
  const hollow = evaluateReply('Чем могу помочь? Надеюсь, это поможет.', {
    question: 'фем, привет',
    intent: planResponse('фем, привет', analyzeText('фем, привет')),
  });
  assert.ok(!hollow.ok, 'a support-bot script is still rejected');
  assert.match(String(hollow.reason), /stock-phrase|assistant-like/);
});

test('2. cuteness is permitted but rationed: no marker is required in every reply', () => {
  const core = getCorePrompt('ru');
  assert.match(core, /мур/);
  assert.match(core, /не в каждом сообщении/i);

  // Ordinary, substantive answers carry no cute marker and stay valid.
  for (const answer of [
    'Очередь сгладит всплеск, но без лимита станет музеем устаревших запросов.',
    'JWT — это токен с подписью: сервер проверяет подпись и не хранит сессию.',
    'Похоже, в конфиге перепутаны порты: 8080 слушает прокси, а не приложение.',
  ]) {
    assert.equal(evaluateReply(answer, { substantive: true, question: 'объясни' }).ok, true);
    assert.equal(markerCount(answer), 0, answer);
  }

  // The prompt asks for cuteness at most occasionally, not as a tick.
  assert.doesNotMatch(core, /каждый ответ начинай|всегда добавляй/i);
});

test('3. a support request is answered like a person, not with a cold formal line', () => {
  const text = 'фем, мне очень тяжело сегодня, всё валится из рук';
  const hints = hintsFor(text);
  assert.ok(hints.includes('serious'), JSON.stringify(hints));
  assert.ok(!hints.some((hint) => ['playful', 'sarcastic', 'affectionate'].includes(hint)));

  const seriousHint = purposeHint('support', 'ru');
  assert.match(seriousHint, /тепл|по-человечески/i);
  assert.doesNotMatch(seriousHint, /не утешай|будь сух/i);

  const gentle = evaluateReply('Мур… давай без подвигов сегодня. Скажи, что горит сильнее всего, — разберём по одной вещи.', {
    question: text,
    intent: planResponse(text, analyzeText(text)),
  });
  assert.equal(gentle.ok, true, gentle.reason);

  // A template condolence is still rejected: warmth is not boilerplate.
  const canned = evaluateReply('Извините, я очень сожалею, что вам приходится это переживать.', {
    question: text,
    intent: planResponse(text, analyzeText(text)),
  });
  assert.equal(canned.reason, 'stock-apology');
});

test('4. technical answers keep their precision and their voice at the same time', () => {
  const text = 'фем, объясни, как работает deserialization и почему это опасно';
  const hints = hintsFor(text);
  assert.ok(hints.includes('technical'), JSON.stringify(hints));
  assert.ok(!hints.includes('affectionate'), JSON.stringify(hints));

  const technical = purposeHint('technical', 'ru');
  assert.match(technical, /точность|механизм/i);

  const precise = evaluateReply(
    'Десериализация превращает байты обратно в объекты; опасность в том, что конструкторы и setters выполняются до проверки данных, поэтому gadget chain собирается из классов приложения.',
    { substantive: true, question: text },
  );
  assert.equal(precise.ok, true, precise.reason);
});

test('5. softness is not agreement: FemBot can argue a position', () => {
  const core = getCorePrompt('ru');
  assert.match(core, /не соглашайся автоматически/);
  assert.match(core, /держи позицию|пока доводы не перевесят/);

  const text = 'фем, не согласен: очередь всегда лучше любого лимита';
  const question = 'объясни, почему очередь всегда лучше';
  const intent = planResponse(question, analyzeText(question));
  // Holding the position is a valid answer: warmth does not make it invalid.
  const held = evaluateReply('«Всегда» — вот здесь ты ошибся: очередь сгладит всплеск, но без лимита станет музеем устаревших запросов.', {
    question,
    intent,
  });
  assert.equal(held.ok, true, held.reason);
  // Agreeing with everything under pressure is still a defect.
  const { capitulates } = require('../src/personality/responsePolicy');
  assert.equal(capitulates('Ты прав, извини, я ошибся.', 'согласись, очередь всегда лучше'), true);

  const correctionHint = purposeHint('subjective', 'ru');
  assert.match(correctionHint, /прямо|позици/i);
});

test('6. a reply is not turned into a long roleplay scene', () => {
  const core = getCorePrompt('ru');
  assert.match(core, /не превращай ответ в ролевую сцену/);

  // The prompt asks for meaning-sized answers and forbids over-acting.
  assert.match(core, /длина по смыслу/);
  assert.match(core, /игра — по приглашению/);

  // The rule-engine greeting path stays a single short message, not a scene.
  const generator = new FembotGenerator({ rng: () => 0.1 });
  const body = String(generator.generate({ text: 'фем, привет', authorName: 'Алекс', lang: 'ru' }));
  assert.ok(body.length > 0 && body.length < 400, `${body.length} chars`);
  assert.ok(!/\n\n/.test(body.trim()), 'no multi-paragraph scene for a greeting');
});

test('7. serious topics switch the tone off cuteness, and the prompt says so', () => {
  const seriousHint = purposeHint('support-serious', 'ru');
  assert.match(seriousHint, /человеческое участие/);
  assert.doesNotMatch(seriousHint, /шут|милот/i);

  const { classifyEmotion } = require('../src/personality/conversationIntent');
  for (const text of ['фем, умер близкий человек', 'фем, мне поставили серьёзный диагноз', 'фем, мне очень тяжело']) {
    assert.equal(classifyEmotion({ text, analysis: analyzeText(text) }).kind, 'support', text);
  }
  for (const text of ['фем, мне очень тяжело', 'фем, серьёзный разговор']) {
    const hints = hintsFor(text);
    assert.ok(hints.includes('serious'), `${text}: ${hints}`);
    assert.ok(!hints.includes('playful'), `${text}: ${hints}`);
    assert.ok(!hints.includes('affectionate'), `${text}: ${hints}`);
  }
});

test('8. the warmer persona does not leak other participants or their private data', () => {
  const { identityLabel, leaksIdentifier } = require('../src/personality/identity');

  // Speaker labels never expose a numeric id, whatever the character does.
  const label = identityLabel({ authorId: '123456789012345678', authorName: '' });
  assert.match(label, /^guest-[0-9a-f]{4}$/);
  assert.equal(leaksIdentifier('Пользователь 123456789012345678 спрашивал об этом'), true);

  // A friendly answer that mentions an id is rejected by the policy.
  const leaky = evaluateReply('Мур, это же писал 123456789012345678, спроси у него :3', {
    substantive: true,
    question: 'кто это писал?',
  });
  assert.equal(leaky.reason, 'identifier-leak');
});

test('9. Russian stays Russian and natural in the Russian path', () => {
  const hints = formatToneHint('ru', hintsFor('фем, привет'));
  assert.match(hints, /[а-яё]/i);
  assert.doesNotMatch(hints, /[a-z]{4,}/i);

  const core = getCorePrompt('ru');
  assert.match(core, /по-русски на «ты»/);
  assert.match(core, /на языке беседы/);

  // Language selection: a Russian message stays on the Russian path.
  assert.equal(analyzeText('фем, привет, как дела?').lang, 'ru');
  assert.equal(analyzeText('hey fem, how are you?').lang, 'en');
});

test('10. the persona version moved on, so old prompt caches are invalidated', () => {
  assert.equal(getCorePromptVersion(), '6.0.0');
  // The prompt stays one compact document, not a list of examples.
  const core = getCorePrompt('ru');
  assert.ok(core.split('\n\n').length <= 6, `${core.split('\n\n').length} blocks`);
  assert.match(classifyPurpose({ text: 'фем, привет', analysis: analyzeText('фем, привет') }).purpose, /chat|greeting/);
});
