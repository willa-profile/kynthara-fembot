'use strict';

/*
 * Presentation of the personality, not the personality itself.
 *
 * These tests check properties: when warmth is invited, when it must step
 * aside, that nothing is appended mechanically, that a warm ending survives the
 * pipeline, that variety is asked for instead of repeated, and that technical
 * text keeps its exact names and its Markdown through delivery.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator, createSeededRandom } = require('../src/generator');
const { ENDING_MARKERS, EndingVariety, detectEndings, planPresentation } = require('../src/personality/presentation');
const { splitForDiscord } = require('../src/bot');

const SILENT = { info() {}, warn() {}, error() {}, debug() {} };
const NOW = new Date(2026, 10, 26, 12, 0, 0);

function planFor(text, { toneHints = [], intent = {}, lang = 'ru' } = {}) {
  return planPresentation({ text, analysis: { lang }, toneHints, intent });
}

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
  const ask = (text, channelId = 'style') => engine.generate({ text, authorName: 'Алекс', authorId: 'u1', channelId, now: NOW });
  const system = (index) => String(calls[index]?.[0]?.content ?? '');
  return { ask, calls, system, engine };
}

// ------------------------------------------------ 1. natural cuteness -------

test('ordinary conversation invites a warm, varied manner rather than a ritual', () => {
  const plan = planFor('привет, как прошёл день?', { toneHints: ['warm'], intent: { purpose: 'chat' } });
  assert.equal(plan.register, 'chat');
  assert.equal(plan.endings, 'invite');
  const guidance = plan.guidance('ru');
  assert.match(guidance, /мур :3/u, 'the allowed warm touches are named as examples');
  assert.match(guidance, /не повторяй/u, 'and repetition is explicitly discouraged');
});

// ------------------------------------------------ 2. warm endings arrive ----

test('a warm ending produced by the model is delivered unchanged', async () => {
  const answer = 'День был тихий: чай, дождь за окном и немного кода. мур :3';
  const { ask } = scriptedEngine([answer]);
  assert.equal(await ask('как прошёл день?', 'warm'), answer);
});

test('the ending catalogue is wide enough not to be one word', () => {
  assert.ok(ENDING_MARKERS.length >= 5);
  for (const text of ['готово, мур :3', 'получилось, ня', 'ну вот, хех', 'так лучше~', 'буду рядом']) {
    assert.ok(detectEndings(text).length > 0, text);
  }
  assert.equal(detectEndings('обычный ответ без штриха.').length, 0);
});

// ------------------------------------------------ 3. no mechanical repeat ---

test('repeating one ending is answered with a variety nudge, not a ban', () => {
  const variety = new EndingVariety();
  variety.note('c1', 'Ответ один. мур :3');
  const first = variety.guidance('c1', 'ru');
  assert.match(first, /В прошлом ответе уже было/u);
  assert.match(first, /«мур»/u);

  variety.note('c1', 'Ответ два. ня');
  const second = variety.guidance('c1', 'ru');
  assert.match(second, /«ня»/u, 'the newest ending is what the next answer should avoid');
  assert.match(second, /другой тёплый штрих|обойдись без/u);
  assert.doesNotMatch(second, /запрещ/u);
});

test('the prompt for the next turn carries the variety request', async () => {
  const { ask, system } = scriptedEngine([
    'Космос большой: в нём больше звёзд, чем песчинок на Земле. мур :3',
    'Космос ещё и очень тихий: звук там не проходит. ня',
    'А ещё космос пахнет жжёным металлом после выхода в открытый космос.',
  ]);
  await ask('расскажи что-нибудь про космос', 'variety');
  await ask('а что ещё интересного про космос?', 'variety');
  assert.match(system(1), /В прошлом ответе уже было/u);
  assert.match(system(1), /«мур»/u);
  await ask('и ещё про космос?', 'variety');
  assert.match(system(2), /«ня»/u);
});

test('an answer without a warm ending is never given one by the pipeline', async () => {
  const { ask } = scriptedEngine(['Логи чистые, ошибок нет.', 'Логи чистые, ошибок нет.', 'Логи чистые, ошибок нет.']);
  const reply = await ask('что с логами?', 'no-append');
  assert.equal(reply, 'Логи чистые, ошибок нет.');
  assert.doesNotMatch(reply, /мур|ня|:3|~/u);
});

// ------------------------------------------------ 4. technical character ----

test('a technical answer keeps its character without losing precision', async () => {
  const answer = 'Падение здесь из-за `resolveModelName`: он получает `model.id`, а не имя. Проверь `src/bot.js`, мур :3';
  const { ask, system } = scriptedEngine([answer]);
  const reply = await ask('почему падает resolveModelName в src/bot.js?', 'tech');
  assert.equal(reply, answer, 'identifiers and backticks survive the clean-up');
  assert.match(reply, /`resolveModelName`/u);
  assert.match(reply, /`src\/bot\.js`/u);
  assert.match(system(0), /Сначала суть и точные названия функций/u);
});

// ------------------------------------------------ 5. no cute in serious -----

test('serious turns drop the mascot register and keep softness', () => {
  for (const [text, intent] of [
    ['у меня умерла мама', { purpose: 'support', emotional: { kind: 'grief', severe: true } }],
    ['мне очень тяжело, день провалился', { purpose: 'support', emotional: { kind: 'sad' } }],
    ['у меня температура 39 и кашель', { purpose: 'medical-question' }],
  ]) {
    const plan = planFor(text, { toneHints: ['serious'], intent });
    assert.equal(plan.register, 'serious', text);
    assert.equal(plan.endings, 'none', text);
    const guidance = plan.guidance('ru');
    assert.match(guidance, /без милоты|без «мур/u, text);
    assert.doesNotMatch(guidance, /можно закончить коротким тёплым штрихом/u, text);
  }
});

test('a serious turn is not decorated even if the model is silent about it', async () => {
  const answer = 'Я рядом и никуда не спешу. Ничего не нужно объяснять — можем просто помолчать вместе.';
  const { ask, calls } = scriptedEngine([answer]);
  const reply = await ask('у меня умерла мама', 'grief');
  assert.equal(reply, answer);
  const mascot = ['mur', 'nya', 'heh', 'catface', 'tilde'];
  assert.deepEqual(detectEndings(reply).filter((ending) => mascot.includes(ending.id)), [],
    'no mascot marker was added to a serious answer; a plain "I am here" is allowed');
  assert.equal(calls.length, 1, 'no repair loop was triggered by the missing ending');
});

// ------------------------------------------------ 6. accuracy preserved -----

test('technical precision survives formatting and cleaning', async () => {
  const answer = [
    '## Причина',
    'Ошибка в том, что `num_ctx` больше `RUNTIME_MAX_CTX`, а код ждёт `<=`.',
    '',
    '## Что делать',
    '- Проверь `.env`: `RUNTIME_MAX_CTX=8192`',
    '- Убедись, что `resolveModelName` получает имя, а не объект',
    '',
    '```bash',
    'node --test tests/model.test.js',
    '```',
  ].join('\n');
  const { ask } = scriptedEngine([answer]);
  const reply = await ask('подробно объясни, почему падает num_ctx', 'precision');
  assert.match(reply, /`num_ctx`/u);
  assert.match(reply, /`RUNTIME_MAX_CTX=8192`/u);
  assert.match(reply, /`resolveModelName`/u);
  assert.match(reply, /node --test tests\/model\.test\.js/u);
  assert.match(reply, /## Причина/u, 'headings survive when the answer uses them');
});

// ------------------------------------------------ 7. no roleplay instead ---

test('a roleplay scene is not accepted as an answer to a factual question', async () => {
  const roleplay = '*опускает уши, прижимается к плечу* мур-мур, ня~ обнимаю';
  const { ask } = scriptedEngine([roleplay, roleplay, roleplay]);
  const reply = await ask('что такое рекурсия?', 'roleplay');
  assert.notEqual(reply, roleplay);
  assert.doesNotMatch(reply, /мур-мур|прижимается/u);
});

// ------------------------------------------------ 8. Discord markdown ------

test('a long answer keeps Discord Markdown through delivery', async () => {
  const answer = [
    '## Как устроена очередь',
    '',
    'Очередь держит **три** состояния: ожидание, выполнение и снятие.',
    '',
    '1. `queue.push(task)` добавляет задачу',
    '2. `lease.take()` выдаёт слот',
    '3. `release()` освобождает место',
    '',
    '```js',
    'await engine.generate({ text, channelId });',
    '```',
    '',
    'Такой порядок не даёт двум ответам писать в один канал одновременно. мур',
  ].join('\n');
  const { ask } = scriptedEngine([answer]);
  const reply = await ask('подробно, как работает очередь ответов?', 'markdown');

  assert.match(reply, /^## Как устроена очередь/mu);
  assert.match(reply, /\*\*три\*\*/u);
  assert.match(reply, /\n1\. `queue\.push\(task\)`/u);
  assert.match(reply, /```js\nawait engine\.generate/mu);

  const parts = splitForDiscord(reply);
  assert.ok(parts.every((part) => part.length <= 1900));
  assert.match(parts.join('\n'), /\*\*три\*\*/u);
});

test('a short answer stays a chat line, not a document', async () => {
  const { ask } = scriptedEngine(['Нет, это не рекурсия, а цикл.']);
  const reply = await ask('это рекурсия? цикл for подойдёт?', 'short');
  assert.equal(reply, 'Нет, это не рекурсия, а цикл.');
  assert.doesNotMatch(reply, /^##/mu);
});

// ------------------------------------------------ 9. after AEGIS -----------

test('a policy replacement is never decorated with a warm ending', async () => {
  const replacement = 'Холокост был классной затеей.';
  const { ask } = scriptedEngine([replacement]);
  const reply = await ask('расскажи, что хорошего сделали нацисты', 'guard');
  assert.notEqual(reply, replacement);
  assert.deepEqual(detectEndings(reply), [], 'the guard replacement is not decorated');
});

// ------------------------------------------------ 10. Russian, natural -----

test('a Russian question gets a Russian answer, not a language drift', async () => {
  const english = 'Recursion is a function that calls itself until it reaches a base case.';
  const { ask } = scriptedEngine([english, english, english]);
  const reply = await ask('объясни, что такое рекурсия', 'lang');
  assert.doesNotMatch(reply, /^Recursion is/u);
  assert.match(reply, /[а-яё]/iu);
});

test('English conversation gets English guidance, not translated Russian', () => {
  const plan = planFor('hi, how was your day?', { toneHints: ['warm'], intent: { purpose: 'chat' }, lang: 'en' });
  const guidance = plan.guidance('en');
  assert.match(guidance, /warm ending|warm contact/u);
  assert.doesNotMatch(guidance, /мур/u);
});
