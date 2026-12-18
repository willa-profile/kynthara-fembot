'use strict';

/**
 * Discord Markdown injection through user-controlled text.
 *
 * A Discord display name is a string the server owner controls and the bot
 * repeats: back in a burst complaint, in a template reply, and in the echo of
 * "here is what I read in your message". Markdown in that string is therefore
 * Markdown in a message the bot sends.
 *
 * The defect: three separate hand-written blacklists (`cleanName`,
 * `sanitizeName`, `buildEcho`) each removed a different subset of the syntax and
 * all three kept `[`, `]`, `(`, `)`. `[click](https://evil.test)` is a masked
 * link - the visible text says "click", the target is whatever the attacker
 * chose - and it survived every path.
 *
 * These tests attack each path on its own, then the real message handler, and
 * assert the same invariant everywhere: the rendered text cannot contain an
 * attacker-authored link, mention or formatting span.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  neutralizeDiscordMarkdown,
  isInertMarkdown,
} = require('../src/utils/discordMarkdown');
const { cleanName, composeInterrupt } = require('../src/conversation/interruptComposer');
const { FembotGenerator, createSeededRandom, sanitizeName } = require('../src/generator');
const { buildEcho } = require('../src/generator/understanding');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { BurstGuard } = require('../src/conversation/burst-guard');
const { handleMessage } = require('../src/bot');

const NOW = new Date(2026, 10, 9, 14, 35, 0);
const silent = { info() {}, warn() {}, error() {}, debug() {} };

// Every string an attacker can put in a display name or a message. The list is
// the acceptance criteria from the security review plus the variants that broke
// the old per-path blacklists.
const HOSTILE = [
  '[click](https://example.test)',
  '[[nested]](https://example.test)',
  '[a[b]c](https://example.test)',
  '[unmatched',
  'unmatched]',
  '[]()',
  '[x](//example.test)',
  '[x](mailto:nobody)',
  'Nick (AFK)',
  'back\\slash [x](https://example.test)',
  '**bold** _it_ ~~strike~~ ||spoiler|| `code`',
  '@everyone @here <@123456789012345678> <#987654321098765432>',
  '<https://example.test>',
  '# heading\n> quote',
  '[click](https://example.test) *and* `this`',
  '&#91;click](https://example.test)',
];

// --- the shared neutraliser ----------------------------------------------

test('a masked link becomes its label and nothing else', () => {
  assert.equal(neutralizeDiscordMarkdown('[click](https://example.test)'), 'click');
  assert.equal(neutralizeDiscordMarkdown('[[nested]](https://example.test)'), 'nested');
  assert.equal(neutralizeDiscordMarkdown('[a[b]c](https://example.test)'), 'abc');
  assert.equal(neutralizeDiscordMarkdown('[x](//example.test)'), 'x');
  assert.equal(neutralizeDiscordMarkdown('[]()'), '');
});

test('unmatched and stray brackets cannot pair up with later text', () => {
  assert.equal(neutralizeDiscordMarkdown('[unmatched'), 'unmatched');
  assert.equal(neutralizeDiscordMarkdown('unmatched]'), 'unmatched');
  // The dangerous shape: a stray `]` in the name and a `(url)` in the sentence
  // the bot writes around it. Brackets are gone, so they cannot meet.
  const name = neutralizeDiscordMarkdown('nick]');
  assert.equal(name, 'nick');
  assert.equal(`${name}(https://example.test)`.includes(']( '), false);
  assert.equal(isInertMarkdown(`[${name}](https://example.test)`), false);
});

test('parentheses and backslashes stay readable but stop being syntax', () => {
  assert.equal(neutralizeDiscordMarkdown('Nick (AFK)'), 'Nick (AFK)');
  assert.equal(neutralizeDiscordMarkdown('back\\slash'), 'backslash');
  // A backslash must not survive to re-enable a following character.
  assert.doesNotMatch(neutralizeDiscordMarkdown('\\*not italic\\*'), /\\/);
});

test('every hostile string comes out inert', () => {
  for (const hostile of HOSTILE) {
    const cleaned = neutralizeDiscordMarkdown(hostile);
    assert.ok(isInertMarkdown(cleaned), `not inert: ${JSON.stringify(hostile)} -> ${JSON.stringify(cleaned)}`);
    assert.doesNotMatch(cleaned, /\[[^[\]]*\]\(/, `masked link survived: ${JSON.stringify(cleaned)}`);
  }
});

test('the neutraliser keeps words, bounds length and never throws on junk', () => {
  assert.equal(neutralizeDiscordMarkdown('  Orion  '), 'Orion');
  assert.equal(neutralizeDiscordMarkdown(null), '');
  assert.equal(neutralizeDiscordMarkdown(undefined), '');
  assert.equal(neutralizeDiscordMarkdown({ toString: () => '[x](y)' }), 'x');
  assert.equal(neutralizeDiscordMarkdown('a'.repeat(400), { maxLength: 24 }).length, 24);
  assert.equal(neutralizeDiscordMarkdown('line\nbreak\u0000with\tcontrols'), 'line break with controls');
});

// --- path 1: the burst complaint -----------------------------------------

test('cleanName keeps the old mention guarantees and adds the link ones', () => {
  assert.equal(cleanName('@everyone<@123>'), 'everyone');
  assert.equal(cleanName('<@!987654321>bot'), 'bot');
  assert.equal(cleanName('[click](https://example.test)'), 'click');
  for (const hostile of HOSTILE) {
    const name = cleanName(hostile);
    assert.ok(name.length <= 24);
    assert.ok(isInertMarkdown(name), `${JSON.stringify(hostile)} -> ${JSON.stringify(name)}`);
  }
});

test('a complaint about a person with a masked-link name contains no link', () => {
  for (let seed = 1; seed <= 30; seed += 1) {
    const text = composeInterrupt({
      displayName: '[click](https://example.test)',
      count: 4 + (seed % 4),
      threshold: 3,
      windowSeconds: 10,
      seed,
    });
    assert.ok(text, 'a complaint is still produced');
    assert.doesNotMatch(text, /\[[^[\]]*\]\(/, `masked link in complaint: ${text}`);
    assert.doesNotMatch(text, /example\.test/, 'the target does not leak into the sentence either');
    assert.match(text, /click/i, 'the person is still addressed by their visible name');
  }
});

// --- path 2: template replies --------------------------------------------

test('sanitizeName neutralises the same strings', () => {
  assert.equal(sanitizeName('[click](https://example.test)'), 'click');
  for (const hostile of HOSTILE) {
    const name = sanitizeName(hostile);
    assert.ok(name.length <= 24);
    assert.ok(isInertMarkdown(name), `${JSON.stringify(hostile)} -> ${JSON.stringify(name)}`);
  }
});

test('rule-engine replies never carry an attacker link, even via {name}', () => {
  const texts = ['привет', 'просто сообщение', 'смотри [click](https://example.test)', 'что думаешь про пиццу?'];
  for (let seed = 1; seed <= 12; seed += 1) {
    const generator = new FembotGenerator({ rng: createSeededRandom(seed) });
    for (const text of texts) {
      const reply = generator.generate({
        text,
        authorName: '[click](https://example.test)',
        channelId: `channel-${seed}`,
        now: NOW,
      });
      assert.equal(typeof reply, 'string');
      assert.doesNotMatch(reply, /\[[^[\]]*\]\(/, `masked link in reply: ${reply}`);
      assert.doesNotMatch(reply, /@everyone|@here|<@|<#/, `mention in reply: ${reply}`);
    }
  }
});

// --- path 3: the echo ----------------------------------------------------

test('buildEcho unwraps links and keeps the words', () => {
  assert.equal(buildEcho('смотри [click](https://example.test) тут', 'ru'), 'смотри click тут');
  assert.equal(buildEcho('look [click](https://example.test) here', 'en'), 'look click here');
  assert.equal(buildEcho('https://example.test', 'en'), 'link');

  for (const hostile of HOSTILE) {
    for (const lang of ['ru', 'en']) {
      const echo = buildEcho(hostile, lang);
      if (echo === null) continue; // nothing readable left is a valid answer
      assert.ok(isInertMarkdown(echo), `${lang} ${JSON.stringify(hostile)} -> ${JSON.stringify(echo)}`);
      assert.doesNotMatch(echo, /\[[^[\]]*\]\(/);
    }
  }
});

test('the echo path through the reply engine stays inert', async () => {
  const engine = new ReplyEngine({
    logger: silent,
    generator: new FembotGenerator({ rng: createSeededRandom(5) }),
    settings: { aiEnabled: false },
  });
  for (const text of ['смотри [click](https://example.test)', '[a](https://example.test) [b](https://example.test)']) {
    const reply = await engine.generate({
      text,
      authorId: 'u1',
      authorName: '[click](https://example.test)',
      channelId: 'echo-channel',
      now: NOW,
    });
    assert.doesNotMatch(String(reply), /\[[^[\]]*\]\(/, `masked link through ReplyEngine: ${reply}`);
    assert.doesNotMatch(String(reply), /example\.test\]\(/);
  }
});

// --- the message handler -------------------------------------------------

function floodBot() {
  const sent = [];
  const engine = {
    async generate() { return 'ответ'; },
    getRuntimeStatus: () => ({ activeGeneration: false, queueDepth: 0 }),
  };
  const message = (overrides = {}) => ({
    id: 'm1',
    content: 'фем, объясни корреляцию событий',
    guildId: 'g',
    channelId: 'c',
    author: { id: 'u1', username: 'Orion', bot: false },
    member: { displayName: 'Orion' },
    createdTimestamp: Date.now(),
    inGuild: () => true,
    type: 0,
    system: false,
    webhookId: null,
    channel: { send: (payload) => { sent.push(payload); return Promise.resolve(); }, sendTyping: async () => {} },
    reply: async (payload) => { sent.push(payload); return { id: 'r' }; },
    ...overrides,
  });
  return { sent, engine, message };
}

test('a flood from a masked-link display name produces an inert complaint', async () => {
  const bot = floodBot();
  const state = { now: 0 };
  const burstGuard = new BurstGuard({ now: () => state.now });
  const context = {
    settings: {
      userCooldownMs: 0, channelCooldownMs: 0, replyDelayMin: 0, replyDelayMax: 0,
      burstThreshold: 3, burstWindowMs: 10_000,
    },
    engine: bot.engine,
    cooldowns: { tryConsume: () => true },
    allowedChannels: null,
    logger: silent,
    burstGuard,
  };

  for (let i = 0; i < 4; i += 1) {
    state.now += 400;
    await handleMessage(bot.message({
      id: `m${i}`,
      member: { displayName: '[click](https://example.test)' },
      author: { id: 'u1', username: '[click](https://example.test)', bot: false },
    }), context);
  }

  const complaint = bot.sent.find((payload) => /click/.test(String(payload?.content ?? '')));
  assert.ok(complaint, 'the complaint was sent');
  const content = String(complaint.content);
  assert.doesNotMatch(content, /\[[^[\]]*\]\(/, `masked link in the complaint: ${content}`);
  assert.doesNotMatch(content, /example\.test/, 'the target is not in the message');
  assert.doesNotMatch(content, /@everyone|@here|<@/, 'and nothing can ping the channel');
  assert.deepEqual(
    complaint.allowedMentions,
    { parse: [], repliedUser: false },
    'the delivery payload still forbids every mention',
  );
});
