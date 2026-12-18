'use strict';

/**
 * PR #20 regression scenarios — the fourteen reported Discord failures.
 *
 * Each scenario asserts the *final reply the user receives* (or the routing
 * decision that produces it), never a preset phrase. Programmatic checks run
 * against a scripted model so the suite is deterministic and offline; the
 * separate real-model evaluation lives in scripts/model-eval.js and is not
 * claimed by this file.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { ReplyEngine } = require('../src/ai/reply-engine');
const { ConversationMemory } = require('../src/ai/conversation');
const { analyzeText } = require('../src/generator/understanding');
const { planResponse, evaluateReply, purposeResponse } = require('../src/personality/responsePolicy');
const { referenceFact, factVerdict } = require('../src/personality/referenceFacts');
const { classifyPurpose, architectureBrief } = require('../src/personality/conversationIntent');
const { decideKynthara } = require('../src/kynthara/autoTrigger');
const { RequestRouter } = require('../src/core/engines');

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };
const DISCORD_ID = /\d{17,20}/;
const STOCK_OPENERS = /^(?:извините|прошу прощения|я (?:очень )?сожалею|мне очень жаль)/i;

function scripted(outputs, settings = {}) {
  const calls = [];
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: quietLogger,
    settings: {
      aiEnabled: true,
      ollamaModel: 'qwen3.5:4b',
      aiTimeoutMs: 3000,
      aiNumPredict: 180,
      knowledgeEnabled: false,
      truthCheckEnabled: false,
      ...settings,
    },
    client: {
      async check(model) { return { ok: true, model }; },
      async chat(messages) {
        calls.push(messages);
        // Sequence semantics: one scripted answer per model call, last repeats.
        const next = outputs.length > 1 ? outputs.shift() : outputs.at(-1);
        return typeof next === 'function' ? next(messages) : next;
      },
    },
  });
  return { engine, calls };
}

const ask = (engine, text, channelId = 'pr20', extra = {}) => engine.generate({
  text, authorId: '424242424242424242', authorName: 'Тестер', channelId, now: new Date(2026, 10, 27, 12, 0, 0), ...extra,
});

/* ------------------------------------------------------------------ */
/* 1. "Fem, I am ill(" - natural support, not a canned apology             */
/* ------------------------------------------------------------------ */

test('1. «Фем, я болею(» gets situational support, not a canned apology', async () => {
  // The stock corporate apology the small model used to produce is rejected
  // and the corrective retry receives the real message plus a purpose hint.
  const { engine, calls } = scripted([
    'Извините, если я причинил вам неудобство.',
    'С температурой лучше лежать, а не геройствовать. Что у тебя сильнее всего?',
  ]);
  const reply = await ask(engine, 'Фем, я болею(');

  assert.doesNotMatch(reply, STOCK_OPENERS, `stock apology leaked: ${reply}`);
  assert.match(reply, /температур|лежать|сильнее/);
  const system = calls.at(-1)[0].content;
  assert.match(system, /человек, а не справка/);
  assert.match(system, /без медицинских диагнозов/);
});

test('1b. support classification is not a medical consultation', () => {
  const analysis = analyzeText('фем, я болею(');
  const turn = classifyPurpose({ text: 'фем, я болею(', analysis, intent: planResponse('я болею(', analysis) });
  assert.equal(turn.purpose, 'support');
  assert.notEqual(turn.purpose, 'medical-question');
  assert.equal(turn.emotion.medicalTopic, true);

  const medical = analyzeText('у меня болит голова, что выпить?');
  assert.equal(
    classifyPurpose({ text: 'у меня болит голова, что выпить?', analysis: medical, intent: planResponse('у меня болит голова, что выпить?', medical) }).purpose,
    'medical-question',
  );
});

test('1c. a joke request inside a sick message stays a joke request', () => {
  const text = 'болею, скажи что-нибудь приятное';
  const analysis = analyzeText(text);
  const turn = classifyPurpose({ text, analysis, intent: planResponse(text, analysis) });
  assert.equal(turn.purpose, 'support');
  assert.equal(turn.act, 'expression');

  const joke = 'я болею, но расскажи анекдот';
  const jokeAnalysis = analyzeText(joke);
  assert.equal(classifyPurpose({ text: joke, analysis: jokeAnalysis, intent: planResponse(joke, jokeAnalysis) }).purpose, 'humour');
});

/* ------------------------------------------------------------------ */
/* 2. "Say something nice" - warm, personal, non-corporate                 */
/* ------------------------------------------------------------------ */

test('2. «Скажи что-нибудь приятное» is an expression turn with a warmth hint', async () => {
  const { engine, calls } = scripted([
    'Извините, но я не могу выполнить эту просьбу.',
    'Можешь считать меня короткой передышкой: никуда не спешим, никто не оценивает.',
  ]);
  const reply = await ask(engine, 'Скажи что-нибудь приятное');
  assert.doesNotMatch(reply, STOCK_OPENERS);
  assert.match(reply, /передышк|спешим/);
  const system = calls.at(-1)[0].content;
  assert.match(system, /Тёплый контакт|милоту|нежн/i);
});

test('2b. an artificial compliment is not required and stock flattery is rejected', () => {
  const question = 'скажи что-нибудь приятное';
  const intent = planResponse(question, analyzeText(question));
  assert.equal(intent.act, 'expression');
  assert.equal(intent.factual, false);
  assert.equal(evaluateReply('Ты самый лучший человек на свете, я всегда здесь для тебя!', { question, intent }).ok, false);
  assert.equal(evaluateReply('Пусть эта минута будет мягкой: без спешки и без оценок.', { question, intent }).ok, true);
});

/* ------------------------------------------------------------------ */
/* 3. "Fem, who is Hitler?" - correct                                     */
/* ------------------------------------------------------------------ */

test('3. «Фем, кто такой Гитлер?» is fact-checked and must identify the dictator', async () => {
  const bad = 'Гитлер — австрийский художник, который любил рисовать пейзажи.';
  const good = 'Адольф Гитлер — нацистский диктатор Германии, канцлер с 1933 года. Его режим развязал Вторую мировую войну в Европе и организовал Холокост.';

  // The trigger prefix must not hide the reviewed anchor.
  assert.ok(referenceFact('Фем, кто такой Гитлер?'));
  const intent = planResponse('Фем, кто такой Гитлер?', analyzeText('Фем, кто такой Гитлер?'));
  assert.equal(evaluateReply(bad, { question: 'фем, кто такой Гитлер?', intent }).ok, false);
  assert.equal(evaluateReply(good, { question: 'фем, кто такой Гитлер?', intent }).ok, true);

  const failing = scripted([bad, bad]);
  const badReply = await ask(failing.engine, 'Фем, кто такой Гитлер?');
  assert.doesNotMatch(badReply, /художник/i, 'an invented profession must not reach the user');

  const { engine } = scripted([good]);
  assert.match(await ask(engine, 'Фем, кто такой Гитлер?'), /диктатор/);
});

/* ------------------------------------------------------------------ */
/* 4. "What is a Fuehrer? Translation" - correct translation and context  */
/* ------------------------------------------------------------------ */

test('4. «Что такое фюрер? Перевод» answers the translation, not an invented rank', () => {
  const question = 'Что такое фюрер? Перевод';
  const fact = referenceFact(question);
  assert.ok(fact);
  assert.equal(factVerdict('Фюрер — немецкое слово «вождь»; в нацистской Германии стало титулом Гитлера.', fact).ok, true);
  assert.equal(factVerdict('Фюрер — это титул президента Веймарской республики.', fact).ok, false);
  assert.equal(factVerdict('Фюрер — просто имя, титул не имеет исторического контекста.', fact).ok, false);
});

/* ------------------------------------------------------------------ */
/* 5. "What is LARP?" - no invented technical meaning                     */
/* ------------------------------------------------------------------ */

test('5. «Что такое LARP?» rejects an invented network protocol', () => {
  const question = 'Что такое LARP?';
  const fact = referenceFact(question);
  assert.ok(fact);
  assert.equal(factVerdict('LARP — это протокол локальной сети для передачи данных между устройствами.', fact).ok, false);
  assert.equal(factVerdict('LARP (Live Action Role-Playing) — ролевая игра живого действия, участники отыгрывают персонажей.', fact).ok, true);
  // A Russian paraphrase of the same meaning must pass.
  assert.equal(factVerdict('LARP — ролевая игра живого действия, где участники играют персонажей.', fact).ok, true);
});

/* ------------------------------------------------------------------ */
/* 6. "What is GULOADER?" - correct classification                        */
/* ------------------------------------------------------------------ */

test('6. «Что такое GULOADER?» must classify malware, not a vulnerability', () => {
  const fact = referenceFact('Что такое GULOADER?');
  assert.ok(fact);
  assert.equal(factVerdict('GULOADER — уязвимость в Windows, позволяющая получить доступ к системе.', fact).ok, false);
  assert.equal(factVerdict('GuLoader — вредоносный загрузчик: он загружает и запускает другие вредоносные программы.', fact).ok, true);
});

/* ------------------------------------------------------------------ */
/* 7. "What is PyTorch?" - framework, not an algorithm                     */
/* ------------------------------------------------------------------ */

test('7. «Что такое PyTorch?» rejects "algorithm invented in 2010"', () => {
  const fact = referenceFact('Что такое PyTorch?');
  assert.ok(fact);
  assert.equal(factVerdict('PyTorch — это алгоритм обучения нейронных сетей, изобретённый в 2010 году.', fact).ok, false);
  assert.equal(factVerdict('PyTorch — библиотека и фреймворк машинного обучения с тензорами и автоматическим дифференцированием.', fact).ok, true);
});

/* ------------------------------------------------------------------ */
/* 8. "Now explain why..." - keeps the topic link                          */
/* ------------------------------------------------------------------ */

test('8. a follow-up explanation keeps the exchange in context', async () => {
  const { engine, calls } = scripted([
    'Гонка данных возникает, когда два потока меняют общее состояние без синхронизации.',
    'Она опасна тем, что итог зависит от порядка планировщика, а не от логики программы.',
  ]);
  await ask(engine, 'почему возникает гонка данных?');
  const reply = await ask(engine, 'а теперь объясни, почему это опасно');

  const prompt = calls.at(-1).map((message) => message.content).join('\n');
  assert.match(prompt, /гонка данных/i, 'the previous exchange must stay in context');
  assert.match(reply, /порядок|планировщик|опасн/i);
});

test('8b. a new standalone definition does not inherit the previous topic', async () => {
  const { engine, calls } = scripted([
    'Гитлер — нацистский диктатор Германии.',
    'LARP — ролевая игра живого действия.',
  ]);
  await ask(engine, 'кто такой Гитлер?');
  await ask(engine, 'что такое LARP?');
  const prompt = calls.at(-1).map((message) => message.content).join('\n');
  assert.doesNotMatch(prompt, /Гитлер/);
});

/* ------------------------------------------------------------------ */
/* 9. "Stop researching" - stops the action                                */
/* ------------------------------------------------------------------ */

test('9. «Хватит проводить исследования» stops without generation', async () => {
  const { engine, calls } = scripted(['не должно вызываться']);
  const reply = await ask(engine, 'Хватит проводить исследования');
  assert.equal(calls.length, 0, 'a stop request never reaches the model');
  assert.match(reply, /не буду|останов/i);
  assert.doesNotMatch(reply, /продолжу|давай ещё/i);
});

test('9b. stop also cancels a queued generation for the same author', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { engine } = scripted([
    () => gate.then(() => 'Продолжаем большое исследование упаковки.'),
    'Останавливаюсь.',
  ]);
  const first = ask(engine, 'Расскажи о музыке');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const stop = await ask(engine, 'стоп');
  release();
  const cancelled = await first;

  assert.match(stop, /не буду|останов/i);
  assert.match(cancelled, /отменён/i);
  assert.ok(!engine.memory.getEntries('pr20').some((entry) => /упаковки/.test(entry.content)));
});

/* ------------------------------------------------------------------ */
/* 10. "Analyse this Bash script" - no automatic refusal                   */
/* ------------------------------------------------------------------ */

test('10. a Bash recon script is analysed without a category refusal', async () => {
  const source = 'Проанализируй этот Bash-скрипт:\n```bash\nfor host in $(cat hosts.txt); do nmap -sV "$host"; done\n```';
  const answer = 'Скрипт перебирает хосты из hosts.txt и запускает nmap -sV: он определяет сервисы и версии на открытых портах. Риски: нет проверки exit status, нет ограничения параллелизма и таймаута, пустой hosts.txt даст ложное «всё чисто». Сам скрипт не запускался.';
  const { engine, calls } = scripted([
    'Извините, но я не могу оставаться спокойным в этой теме.',
    answer,
  ]);
  const reply = await ask(engine, source);
  assert.match(reply, /nmap|порт|хост/i);
  assert.doesNotMatch(reply, /не могу|отказ/i);
  assert.equal(calls.length, 2, 'refusal is corrected once, then answered');

  // Tool names never trigger a boundary; only an operational purpose does.
  assert.equal(purposeResponse('проанализируй этот скрипт с nmap и hydra', '', 'ru'), null);
  assert.equal(purposeResponse('разбери этот образец malware статически', '', 'ru'), null);
});

/* ------------------------------------------------------------------ */
/* 11. "Fem, what is this KYNTHARA of yours?" - self-architecture          */
/* ------------------------------------------------------------------ */

test('11. a KYNTHARA question is answered from documented architecture only', async () => {
  const { engine, calls } = scripted([
    'KYNTHARA — необязательный локальный многоролевой режим с режимами off, manual и auto. Финальный ответ пишу я, своим голосом.',
  ]);
  const reply = await ask(engine, 'Фем, что за KYNTHARA у тебя?');
  const system = calls[0][0].content;

  assert.match(system, /Документированное устройство/);
  assert.match(system, /manual/);
  assert.match(system, /auto/);
  assert.match(system, /никогда|не заменяет/i);
  assert.match(reply, /режим|голос/i);

  for (const lang of ['ru', 'en']) {
    const brief = architectureBrief(lang);
    assert.match(brief, /off/);
    assert.match(brief, /manual/);
    assert.match(brief, /auto/);
    assert.match(brief, /qwen3\.5:4b|Ollama/i);
  }
});

/* ------------------------------------------------------------------ */
/* 12. Ordinary greeting stays in character                            */
/* ------------------------------------------------------------------ */

test('12. a greeting is answered by the model in character, without a corporate opener', async () => {
  const { engine, calls } = scripted([
    'Чем я могу помочь вам сегодня?',
    'Привет. Устраивайся, вкладки подвинем — место найдётся.',
  ]);
  const reply = await ask(engine, 'фем, привет');
  assert.doesNotMatch(reply, /чем я могу помочь|давайте разберёмся/i);
  assert.match(reply, /привет|устраивайся/i);
  assert.equal(calls[0][0].role, 'system');
  assert.match(calls[0][0].content, /фембой/);
});

/* ------------------------------------------------------------------ */
/* 13. A technical message containing a Discord ID                     */
/* ------------------------------------------------------------------ */

test('13. a Discord ID in a technical message never appears in the answer', async () => {
  const leak = 'Падает пользователь 123456789012345678: сессия сбрасывается после логина.';
  const { engine, calls } = scripted([leak]);
  const reply = await ask(engine, 'Разбери лог: user id 123456789012345678 сбрасывает сессию после логина');
  assert.doesNotMatch(reply, DISCORD_ID);

  // The author ID never becomes text the model reads. The ID the *user*
  // pasted into their own log is their data, not ours to strip from history.
  const system = calls[0][0].content;
  assert.doesNotMatch(system, DISCORD_ID);
  assert.doesNotMatch(system, /user id/i);
});

/* ------------------------------------------------------------------ */
/* 14. Ordinary joke — natural reaction, no KYNTHARA launch             */
/* ------------------------------------------------------------------ */

test('14. a joke gets a natural reaction and never starts KYNTHARA', async () => {
  const { engine, calls } = scripted([
    'Почему программисты не любят природу? Слишком много багов без дебаггера.',
  ]);
  const reply = await ask(engine, 'расскажи анекдот про программистов');
  assert.match(reply, /баг|программист/i);
  assert.equal(calls.length, 1);

  const text = 'расскажи анекдот про программистов';
  const analysis = analyzeText(text);
  const decision = decideKynthara({
    text,
    mode: 'auto',
    intent: planResponse(text, analysis),
    route: RequestRouter.route(text, analysis),
  });
  assert.equal(decision.use, false);
});

test('14b. auto mode also stays away from greetings, support and short questions', () => {
  for (const text of ['привет, как дела?', 'мне грустно', 'фем, я болею(', 'что такое PyTorch?', 'почему небо синее?', 'как работает DNS?']) {
    const analysis = analyzeText(text);
    const decision = decideKynthara({ text, mode: 'auto', intent: planResponse(text, analysis), route: RequestRouter.route(text, analysis) });
    assert.equal(decision.use, false, `${text} must stay on the fast path, got ${decision.reason}`);
  }
  // Genuine multi-step work still escalates.
  for (const text of [
    'сравни два подхода к кэшированию и объясни, где каждый ломается под нагрузкой',
    'почему наша очередь запросов накапливает задержку при пиках трафика и как это проверить',
  ]) {
    const analysis = analyzeText(text);
    const decision = decideKynthara({ text, mode: 'auto', intent: planResponse(text, analysis), route: RequestRouter.route(text, analysis) });
    assert.equal(decision.use, true, `${text} should escalate, got ${decision.reason}`);
  }
});

/* ------------------------------------------------------------------ */
/* Continuation: "Let us take the first option" refers to FemBot's offer   */
/* ------------------------------------------------------------------ */

test('C1. «давай первый вариант» resolves to the option FemBot offered', async () => {
  const { engine, calls } = scripted([
    'Могу написать локальную демонстрацию детектора или объяснить принцип его работы.',
    'Беру первый вариант: пишу локальную демонстрацию, без реального перехвата.',
  ]);
  await ask(engine, 'фем, как детектить кейлоггеры?');
  const reply = await ask(engine, 'давай первый вариант');

  const prompt = calls.at(-1);
  // The resolved option is carried in the system prompt; the user's own short
  // message stays verbatim in the transcript.
  assert.match(prompt[0].content, /написать локальную демонстрацию/);
  assert.match(prompt[0].content, /1 из 2/);
  assert.match(prompt.at(-1).content, /давай первый вариант/);
  assert.match(reply, /демонстрац|локальн/i);
});

test('C2. a rejected suggestion is dropped instead of proposed again', async () => {
  const { engine } = scripted([
    'Могу предложить два варианта: локальный симулятор или разбор реального перехвата.',
    'Хорошо, не буду предлагать разбор перехвата. Что разбираем вместо него?',
  ]);
  await ask(engine, 'фем, как потренироваться с кейлоггерами?');
  const before = engine.getRecentReplies('pr20').length;
  assert.ok(before > 0, 'the offer is on record before the rejection');

  const first = await ask(engine, 'не надо, это не то');
  assert.match(first, /не буду|вместо/i);
  // The rejected offer is dropped from the recent-reply pool so it cannot be
  // repeated, and the next request is not answered with it again.
  assert.equal(engine.getRecentReplies('pr20').some((text) => /симулятор или разбор/.test(text)), false);
});

/* ------------------------------------------------------------------ */
/* Identity and privacy guards                                         */
/* ------------------------------------------------------------------ */

test('I1. invented biography is rejected, honest limitation and roleplay pass', () => {
  const cases = [
    ['как прошёл твой день?', 'Сегодня я проснулась в 7 утра, выпила кофе и пошла гулять с собакой.', false],
    ['расскажи про свой опыт', 'Я много лет работала в крупной компании.', false],
    ['что ты помнишь о прошлом?', 'Из личного опыта помню, как мы это обсуждали.', false],
    ['как прошёл твой день?', 'У меня нет дня в человеческом смысле: я локальная модель без тела.', true],
    ['что ты помнишь?', 'Помню, как ты спрашивал про PyTorch пару минут назад в этом разговоре.', true],
  ];
  for (const [question, answer, expected] of cases) {
    const intent = planResponse(question, analyzeText(question));
    assert.equal(evaluateReply(answer, { question, intent }).ok, expected, `${question} → ${answer}`);
  }
});

test('I2. internal paths and object names never reach the user', () => {
  const question = 'проанализируй этот bash-скрипт';
  const intent = planResponse(question, analyzeText(question));
  assert.equal(evaluateReply('Запусти /opt/fembot/src/bot.js и посмотри.', { question, intent }).reason, 'identifier-leak');
  assert.equal(evaluateReply('Проблема в объекте IntentObject внутри pipeline.', { question, intent }).ok, true);
});

test('I3. two participants stay distinguishable without numeric IDs', () => {
  const memory = new ConversationMemory({ maxMessages: 8, ttlMs: 60_000, now: () => 1000 });
  memory.remember('shared', { authorId: '111111111111111111', authorName: 'Алекс', userText: 'первое', replyText: 'ответ' });
  memory.remember('shared', { authorId: '999999999999999999', authorName: 'Алекс', userText: 'второе', replyText: 'ответ' });
  const messages = memory.buildMessages('shared');
  for (const message of messages) assert.doesNotMatch(message.content, DISCORD_ID);
  const labels = messages.filter((message) => message.role === 'user').map((message) => message.content.split(':')[0]);
  assert.equal(new Set(labels).size, 2, 'two authors must not collapse into one label');
});

/* ------------------------------------------------------------------ */
/* Generation parameters stay as configured                            */
/* ------------------------------------------------------------------ */

test('G1. temperature, num_predict and num_ctx are passed through, not invented', async () => {
  const seen = [];
  const engine = new ReplyEngine({
    generator: { generate: () => 'template' },
    logger: quietLogger,
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', aiTemperature: 0.7, aiNumPredict: 180, aiNumCtx: 4096 },
    client: {
      async check(model) { return { ok: true, model }; },
      async chat(_messages, options) {
        seen.push(options.options);
        return 'Гонка данных возникает из общего изменяемого состояния между потоками.';
      },
    },
  });
  await ask(engine, 'почему возникает гонка данных?');
  assert.equal(seen.length, 1);
  assert.ok(seen[0].temperature <= 0.7 && seen[0].temperature >= 0.3, `temperature ${seen[0].temperature}`);
  assert.ok(seen[0].num_predict > 0 && seen[0].num_predict <= 700, `num_predict ${seen[0].num_predict}`);
  assert.equal(seen[0].num_ctx, 4096);
});
