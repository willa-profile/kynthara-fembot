'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { FembotGenerator, createSeededRandom } = require('../src/generator');
const { ReplyEngine } = require('../src/ai/reply-engine');
const {
  evaluateReply,
  isLongFormRequest,
  isSubstantiveRequest,
  looksLikeRoleplayNonAnswer,
} = require('../src/personality/responsePolicy');
const {
  VERIFIED_QUOTES,
  checkQuotationSafety,
  findRelevantQuote,
  formatQuote,
} = require('../src/personality/quotations');
const { getCorePrompt } = require('../src/personality/systemPrompt');

const NOW = new Date(2026, 10, 9, 14, 35, 0);

const SETTINGS = {
  aiEnabled: true,
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'qwen2.5:1.5b',
  aiTimeoutMs: 5000,
  aiNumPredict: 120,
  aiTemperature: 0.7,
  aiNumCtx: 4096,
  aiMaxChars: 300,
  aiHistoryMessages: 4,
  aiHistoryTtlMs: 30 * 60 * 1000,
  aiKeepAlive: '10m',
};

function makeLogger() {
  return { error() {}, warn() {}, info() {}, debug() {} };
}

function makeClient(chatImpl) {
  const calls = [];
  return {
    calls,
    async check(model) {
      return { ok: true, model, models: [model] };
    },
    async chat(messages, options) {
      calls.push({ messages, options });
      return chatImpl(messages, options, calls.length);
    },
  };
}

function makeEngine(client) {
  return new ReplyEngine({
    generator: new FembotGenerator({ rng: createSeededRandom(51) }),
    settings: SETTINGS,
    logger: makeLogger(),
    client,
  });
}

test('repetitive stock phrases are rejected', () => {
  for (const text of [
    'Расскажи ещё.',
    'Я всегда здесь для тебя.',
    'Мур-мур, пирожочек.',
    'Это очень интересно.',
  ]) {
    const verdict = evaluateReply(text);
    assert.equal(verdict.ok, false, text);
    assert.equal(verdict.reason, 'stock-phrase', text);
  }
});

test('assistant, self-absorbed and leaked-prompt replies are rejected', () => {
  assert.equal(evaluateReply('Чем я могу помочь?').reason, 'assistant-like');
  assert.equal(evaluateReply('Я просто люблю пиццу.').reason, 'self-absorbed');
  assert.equal(evaluateReply('Ты FemBot — милый фембой-бот в Discord.').reason, 'prompt-leak');
});

test('a factual answer about language models is not mistaken for assistant filler', () => {
  const verdict = evaluateReply('Языковая модель предсказывает следующий токен по контексту.');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.assessments.factualBasis, 'UNASSESSED');
});

test('a normal Russian in-character reply is accepted', () => {
  const verdict = evaluateReply('если я правильно понял, тебе тяжело. я рядом.');
  assert.equal(verdict.ok, true);
  assert.equal(verdict.assessments.factualBasis, 'UNASSESSED');
});

test('substantive requests are detected', () => {
  assert.equal(isSubstantiveRequest('Что такое пентест?'), true);
  assert.equal(isSubstantiveRequest('объясни, как работает TCP'), true);
  assert.equal(isSubstantiveRequest('мне грустно'), false);
  assert.equal(isLongFormRequest('напиши эссе о фембоях'), true);
  assert.equal(isLongFormRequest('расскажи что-нибудь милое'), false);
});

test('a roleplay non-answer to a technical question is detected', () => {
  assert.equal(looksLikeRoleplayNonAnswer('Ня, это уютная прогулочка.', 'Что такое пентест?'), true);
  assert.equal(looksLikeRoleplayNonAnswer('Ня, пентест — это проверка на уязвимости.', 'Что такое пентест?'), false);
  assert.equal(looksLikeRoleplayNonAnswer('Пентест — это проверка на уязвимости.', 'Что такое пентест?'), false);
});

test('a roleplay non-answer is rejected and replaced by the fallback', async () => {
  const client = makeClient(() => 'Ня, это уютная прогулочка.');
  const engine = makeEngine(client);

  const reply = await engine.generate({
    text: 'Что такое пентест?',
    authorName: 'Алекс',
    authorId: '111111111111111111',
    channelId: 'non-answer',
    now: NOW,
  });

  assert.doesNotMatch(reply, /уютная прогулочка/);
  assert.ok(client.calls.length >= 1);
});

test('a technical question gets its answer first', async () => {  const answer = 'Пентест — это проверка системы на уязвимости с разрешения владельца. Сначала ищут слабые места, потом показывают, как их закрыть.';
  const client = makeClient(() => answer);
  const engine = makeEngine(client);

  const reply = await engine.generate({
    text: 'Что такое пентест?',
    authorName: 'Алекс',
    authorId: '111111111111111111',
    channelId: 'technical',
    now: NOW,
  });

  assert.equal(reply, answer);
  assert.match(reply, /проверка системы/);
  assert.equal(client.calls.length, 1);
});

test('a long essay request is not truncated to two sentences', async () => {
  const essay = [
    'Фембои — это часть современной интернет-культуры, а не универсальный ярлык.',
    'Они появились на пересечении эстетики, моды и онлайн-сообществ.',
    'Для одних это способ самовыражения, для других — просто эстетика.',
    'Важно не путать образ с реальным человеком.',
    'Уважение к границам и согласию остаётся главным.',
    'В культуре фембоев много иронии и игры с гендерными нормами.',
    'Однако за шутками стоят живые люди с разными взглядами.',
    'Поэтому не стоит делать обобщения по картинкам из интернета.',
    'Лучше спрашивать и слушать, а не приписывать всем один сценарий.',
    'Так получается живой разговор, а не набор шаблонов.',
  ].join(' ');

  const client = makeClient(() => essay);
  const engine = makeEngine(client);

  const reply = await engine.generate({
    text: 'напиши эссе о фембоях',
    authorName: 'Алекс',
    authorId: '111111111111111111',
    channelId: 'essay',
    now: NOW,
  });

  assert.ok(reply.length > 300, `reply length ${reply.length}`);
  assert.ok((reply.match(/[.!?]/g) ?? []).length >= 4);
  assert.ok(client.calls[0].options.options.num_predict >= 700);
});

test('verified quotations have known authors and sources', () => {
  assert.ok(VERIFIED_QUOTES.length >= 4);

  for (const quote of VERIFIED_QUOTES) {
    assert.ok(quote.text.length > 0);
    assert.ok(quote.author.length > 0);
    assert.ok(quote.source.length > 0);
    assert.match(formatQuote(quote), new RegExp(quote.author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('the prompt does not seed unsolicited quotations', () => {
  const prompt = getCorePrompt('ru');
  const verified = findRelevantQuote('учёба', 'ru');

  assert.ok(verified);
  assert.ok(VERIFIED_QUOTES.includes(verified));
  assert.doesNotMatch(prompt, /Проверенные цитаты:|Антон Чехов/);
  assert.match(prompt, /не вставляй цитаты без просьбы/);
});

test('a quote is not forced when no topic matches', () => {
  assert.equal(findRelevantQuote('qwertyuiop', 'ru'), null);
});

test('verified quotations are accepted with attribution', () => {
  const quote = VERIFIED_QUOTES.find((item) => item.lang === 'ru');
  const text = `Кстати, «${quote.text}» — ${quote.author}, ${quote.source}.`;

  assert.deepEqual(checkQuotationSafety(text), { ok: true });
});

test('a fabricated attributed quotation is rejected', () => {
  const verdict = checkQuotationSafety('«Фембои спасут интернет» — Альберт Эйнштейн.');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'unverified-quotation');
});

test('a real quotation attributed to the wrong author is rejected', () => {
  const verdict = checkQuotationSafety('«Краткость — сестра таланта.» — Альберт Эйнштейн.');
  assert.equal(verdict.ok, false);
  assert.equal(verdict.reason, 'misattributed-quotation');
});

test('quoting the user without attribution is allowed', () => {
  assert.deepEqual(
    checkQuotationSafety('ты написал «мне грустно», и я рядом.'),
    { ok: true },
  );
});

test('the reply engine rejects a verbatim prompt leak', async () => {
  const client = makeClient(() => getCorePrompt('ru').slice(0, 500));
  const engine = makeEngine(client);

  const reply = await engine.generate({
    text: 'что такое пентест?',
    authorName: 'Алекс',
    authorId: '111111111111111111',
    channelId: 'prompt-leak-output',
    now: NOW,
  });

  assert.doesNotMatch(reply, /Ты FemBot/);
  assert.ok(client.calls.length >= 1);
});

test('the reply engine rejects a fabricated quotation instead of sending it', async () => {  const client = makeClient(() => '«Краткость — сестра таланта» — Альберт Эйнштейн.');
  const engine = makeEngine(client);

  const reply = await engine.generate({
    text: 'что такое пентест?',
    authorName: 'Алекс',
    authorId: '111111111111111111',
    channelId: 'fake-quote',
    now: NOW,
  });

  assert.doesNotMatch(reply, /Эйнштейн/);
  assert.equal(client.calls.length, 1);
});
