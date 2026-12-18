#!/usr/bin/env node
'use strict';
// No Discord login, .env loading, downloads or production database access.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { handleMessage } = require('../src/bot');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { OllamaClient } = require('../src/ai/ollama');
const { MemoryEngine } = require('../src/core/engines');
const { FembotGenerator } = require('../src/generator');
const { CooldownStore } = require('../src/utils/limits');
const logger = { info() {}, warn() {}, error(message, error) { throw error ?? new Error(message); }, debug() {} };
const MODEL = 'qwen3.5:4b';
const CASES = [
  ['public-a', '111', 'фем, я выбираю JavaScript для бота.'],
  ['public-b', '222', 'фем, а я предпочитаю Python. Что скажешь о нашем выборе?'],
  ['reaction', '111', 'фем, это было смешнее, чем ты ожидал'],
  ['emotion', '111', 'фем, день прошёл тяжело. Не надо утешать, просто поговорим.'],
  ['remember', '111', 'фем, запомни: я работаю над проектом Сигнал'],
  ['recall', '111', 'над чем я работал?'],
  ['other-user', '222', 'фем, над чем я работал?'],
  ['reopened', '111', 'фем, над чем я работал?'],
  ['reopened-other', '222', 'фем, над чем я работал?'],
  ['english', '111', 'fem, are you laughing with me or at me?'],
  ['identifier', '111', 'фем, что такое discord.js и зачем его используют?'],
  ['long', '111', 'фем, объясни подробно, почему длинный контекст тормозит CPU-only модель. Закончи объяснение полными предложениями.'],
];
async function runCompact(client) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-compact-'));
  const dbPath = path.join(dir, 'isolated.sqlite');
  const settings = { aiEnabled: true, ollamaModel: MODEL, aiTimeoutMs: 180000, aiNumPredict: 220,
    aiHistoryMessages: 12, truthCheckEnabled: true, knowledgeEnabled: false,
    userCooldownMs: 0, channelCooldownMs: 0, replyDelayMin: 0, replyDelayMax: 0 };
  let memory;
  let engine;
  const create = () => {
    memory = new MemoryEngine({ dbPath });
    engine = new ReplyEngine({ client, logger, memoryEngine: memory, generator: new FembotGenerator(), settings });
  };
  const results = [];
  let databaseReopened = false;
  let attempts = [];
  const original = client.chat.bind(client);
  client.chat = async (messages, options) => {
    const start = performance.now();
    try {
      const result = await original(messages, options);
      attempts.push({ model: options.model, options: options.options, text: typeof result === 'string' ? result : result.text,
        doneReason: result?.doneReason ?? null, ms: Math.round(performance.now() - start) });
      return result;
    } catch (error) { attempts.push({ error: String(error.message), ms: Math.round(performance.now() - start) }); throw error; }
  };
  try {
    create();
    for (const [id, authorId, text] of CASES) {
      if (id === 'reopened') { memory.close(); create(); databaseReopened = true; }
      attempts = [];
      const replies = [];
      const start = performance.now();
      await handleMessage({ content: text, author: { id: authorId, username: `Tester${authorId}`, bot: false },
        inGuild: () => true, type: 0, channelId: 'integration-channel', channel: { async sendTyping() {} },
        async reply(payload) { replies.push(payload.content); return {}; } },
      { settings, engine, cooldowns: new CooldownStore(), allowedChannels: null, logger });
      results.push({ id, authorId, user: text, attempts: [...attempts], final: replies[0] ?? null,
        ms: Math.round(performance.now() - start), manualScores: null });
      if (attempts.some((item) => /timeout|timed out/i.test(item.error ?? ''))) break;
    }
    return { model: MODEL, isolatedDatabase: true, databaseReopened, results,
      note: 'Human review required; no automatic quality score. Not a Discord network/login test.' };
  } finally { memory?.close(); client.chat = original; fs.rmSync(dir, { recursive: true, force: true }); }
}
async function main() {
  const output = process.argv[process.argv.indexOf('--output') + 1];
  if (!process.argv.includes('--output') || !output || output.startsWith('--')) throw new Error('Use --output NEW_FILE.json');
  if (fs.existsSync(output)) throw new Error('Output file already exists');
  const baseUrl = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname)) throw new Error('Loopback Ollama required');
  const client = new OllamaClient({ baseUrl, model: MODEL, timeoutMs: 180000 });
  const tags = await client.request('/api/tags');
  if (!tags.models?.some((item) => item.name === MODEL)) throw new Error('Model must already be installed');
  const ps = await client.request('/api/ps');
  if (ps.models?.length) throw new Error('Stop other Ollama clients and unload resident models first');
  let report;
  try { report = await runCompact(client); }
  finally {
    try { await client.request('/api/generate', { method: 'POST', body: { model: MODEL, keep_alive: 0 } }); }
    catch (error) { if (report) report.cleanupError = String(error.message); else throw error; }
  }
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' });
  if (report.cleanupError || report.results.length !== CASES.length || report.results.some((item) => !item.final || item.attempts.some((a) => a.error))) process.exitCode = 1;
}
if (require.main === module) main().catch((error) => { console.error(error.message); process.exitCode = 1; });
module.exports = { runCompact, CASES };
