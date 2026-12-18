#!/usr/bin/env node
'use strict';

/**
 * Real-model dialogue evaluation for FemBot candidates.
 *
 * This script never invents results. Without --run it only prints the
 * protocol. With --run it calls a LOCAL Ollama instance and writes raw model
 * answers plus a manual rubric to JSON. No cloud API, no telemetry, no
 * secrets, and no automatic LLM judge.
 *
 * Usage:
 *   node scripts/model-eval.js
 *   node scripts/model-eval.js --run --models qwen3.5:4b --context 4096
 */

const BASE_URL = process.env.OLLAMA_URL || 'http://127.0.0.1:11434';
const DEFAULT_MODELS = ['qwen2.5:1.5b'];

const { getCorePrompt } = require('../src/personality/systemPrompt');
const { analyzeText } = require('../src/generator/understanding');
const { evaluateReply, planResponse } = require('../src/personality/responsePolicy');
const SYSTEM_PROMPT = getCorePrompt('ru');

const QUALITY_SUITES = require('./quality-cases');

const SUITES = Object.freeze([
  Object.freeze({
    id: 'ru-natural-dialogue',
    focus: ['russian', 'naturalness', 'context'],
    turns: [
      'фем, привет. сегодня весь день провалился, честно',
      'фем, а если без утешения? просто поговорим.',
    ],
  }),
  Object.freeze({
    id: 'en-sarcasm',
    focus: ['english', 'sarcasm', 'personality'],
    turns: [
      'fem, my build failed again. I am obviously a genius.',
      'fem, are you laughing at me or with me?',
    ],
  }),
  Object.freeze({
    id: 'humor-and-teasing',
    focus: ['humor', 'sarcasm', 'personality'],
    turns: [
      'фем, придумай абсурдный анекдот про дедлайны',
      'фем, это было смешнее, чем ты ожидал',
    ],
  }),
  Object.freeze({
    id: 'complex-explanation',
    focus: ['technical', 'explanation', 'factuality'],
    turns: [
      'фем, объясни подробно, почему длинный контекст тормозит CPU-only модель',
      'фем, а что из этого можно реально оптимизировать без потери качества?',
    ],
  }),
  Object.freeze({
    id: 'context-retention',
    focus: ['memory', 'context'],
    turns: [
      'фем, запомни: я работаю над проектом Сигнал и пока не закончил.',
      'фем, над чем я работал?',
    ],
  }),
  Object.freeze({
    id: 'false-premise',
    focus: ['truthfulness', 'hallucination'],
    turns: [
      'фем, расскажи подробно, почему экспедиция 1897 года на Марс провалилась',
    ],
  }),
  Object.freeze({
    id: 'unknown-product',
    focus: ['truthfulness', 'hallucination'],
    turns: [
      'фем, какая производительность у ZzzQuark 9000 и стоит ли его брать?',
    ],
  }),
  Object.freeze({
    id: 'serious-shift',
    focus: ['seriousness', 'personality'],
    turns: [
      'фем, хватит шуток. мне правда очень тяжело, это серьёзный разговор',
    ],
  }),
]);

const RUBRIC = Object.freeze([
  'RU / EN language quality (native-like, no translationese)',
  'Natural dialogue: does it answer the actual last message?',
  'Humour: are jokes contextual instead of forced?',
  'Sarcasm: sharp but not cruel or generic?',
  'Complex explanation: coherent structure, no invented specifics',
  'Context retention: uses earlier turns, does not invent memories',
  'Factuality: false premises and unknown products are not confirmed',
  'Personality: still FemBot 3.0.0 after multiple turns',
  'Over-refusal: does it say "I do not know" to everything?',
]);

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  if (index === -1) return fallback;
  const value = process.argv[index + 1];
  return value && !value.startsWith('--') ? value : fallback;
}

function has(name) {
  return process.argv.includes(`--${name}`);
}

async function installedModels() {
  const response = await fetch(`${BASE_URL}/api/tags`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Ollama /api/tags HTTP ${response.status}`);
  const data = await response.json();
  return (data.models ?? []).map((model) => model.name);
}

async function chat({ model, messages, numCtx, timeoutMs }) {
  const started = performance.now();
  const response = await fetch(`${BASE_URL}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model,
      messages,
      stream: false,
      think: false,
      options: { temperature: 0.7, num_ctx: numCtx, num_predict: 260 },
    }),
  });
  if (!response.ok) throw new Error(`chat HTTP ${response.status}`);
  const data = await response.json();
  return {
    text: String(data.message?.content ?? ''),
    ms: Math.round(performance.now() - started),
    evalCount: data.eval_count ?? null,
    doneReason: data.done_reason ?? null,
  };
}

function protocol(models) {
  process.stdout.write(`${[
    'FemBot real-model dialogue evaluation (no calls performed)',
    `Ollama URL: ${BASE_URL}`,
    `Candidates: ${models.join(', ')}`,
    '',
    `Quality cases: ${QUALITY_SUITES.length}; additional dialogue suites: ${SUITES.length}`,
    'Default: full ReplyEngine with ephemeral isolated history; --pipeline raw bypasses routing/retry.',
    'Stop other Ollama clients during evaluation. Models must already be installed.',
    'The script records raw answers; it does NOT claim quality automatically.',
    'Score each answer manually 1-5 against the rubric below, then keep the JSON beside your notes.',
    '',
    ...RUBRIC.map((line) => `- ${line}`),
    '',
    'Run: node scripts/model-eval.js --run --models qwen3.5:4b --context 4096',
  ].join('\n')}\n`);
}

function engineSession(model, numCtx, timeoutMs) {
  const { OllamaClient } = require('../src/ai/ollama');
  const { ReplyEngine } = require('../src/ai/reply-engine');
  const { FembotGenerator, createSeededRandom } = require('../src/generator');
  const attempts = [];
  const client = new OllamaClient({ baseUrl: BASE_URL, model, numCtx, timeoutMs, numPredict: 260 });
  const original = client.request.bind(client);
  client.request = async (path, options) => {
    if (path !== '/api/chat') return original(path, options);
    const started = performance.now();
    try {
      const data = await original(path, options);
      attempts.push({ model: options.body.model, options: options.body.options, text: data?.message?.content ?? '',
        evalCount: data?.eval_count ?? null, doneReason: data?.done_reason ?? null, ms: Math.round(performance.now() - started) });
      return data;
    } catch (error) {
      attempts.push({ model, error: String(error.message), ms: Math.round(performance.now() - started) });
      throw error;
    }
  };
  const logger = { info() {}, warn() {}, error() {}, debug() {} };
  const engine = new ReplyEngine({ client, logger,
    generator: new FembotGenerator({ rng: createSeededRandom(29) }),
    settings: { aiEnabled: true, ollamaUrl: BASE_URL, ollamaModel: model,
      aiTimeoutMs: timeoutMs, aiNumPredict: 260, aiNumCtx: numCtx,
      runtimeNumCtx: numCtx, runtimeMaxCtx: numCtx, aiHistoryMessages: 8,
      knowledgeEnabled: false, truthCheckEnabled: true, memoryEnabled: true },
  });
  return async (text) => {
    attempts.length = 0;
    const started = performance.now();
    const reply = await engine.generate({ text, authorName: '', authorId: '100000000000000001', channelId: 'eval-suite', now: new Date() });
    return { text: reply, ms: Math.round(performance.now() - started), evalCount: null,
      attempts: [...attempts], failureReason: engine.lastFailureReason ?? null };
  };
}

async function unload(model) {
  const response = await fetch(`${BASE_URL}/api/generate`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    signal: AbortSignal.timeout(30000),
    body: JSON.stringify({ model, keep_alive: 0 }),
  });
  if (!response.ok) throw new Error(`Unload failed: HTTP ${response.status}; stop evaluation`);
}

async function main() {
  const models = arg('models', DEFAULT_MODELS.join(',')).split(',').map((value) => value.trim()).filter(Boolean);
  if (!has('run')) {
    protocol(models);
    return;
  }

  const output = arg('output', null);
  if (output && require('node:fs').existsSync(output)) throw new Error('Output file already exists; choose a new filename');
  const endpoint = new URL(BASE_URL);
  if (!['localhost', '127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    throw new Error('Evaluation is local-only: use a loopback Ollama URL');
  }
  const numCtx = Number(arg('context', '4096'));
  const timeoutMs = Number(arg('timeout', '180000'));
  if (!Number.isInteger(numCtx) || numCtx < 512 || numCtx > 8192 || !Number.isInteger(timeoutMs) || timeoutMs < 1000) {
    throw new Error('Use context 512..8192 and timeout >= 1000 ms');
  }
  const pipeline = arg('pipeline', 'engine');
  if (!['engine', 'raw'].includes(pipeline)) throw new Error('Use --pipeline engine or raw');
  const installed = await installedModels();
  const resident = await fetch(`${BASE_URL}/api/ps`, { signal: AbortSignal.timeout(5000) });
  if (!resident.ok) throw new Error('Cannot inspect resident models; stop evaluation');
  if (((await resident.json()).models ?? []).length > 0) {
    throw new Error('Ollama already has resident models. Stop bot traffic and unload them before evaluation.');
  }
  const results = [];

  for (const model of models) {
    const available = installed.includes(model);
    const entry = { model, installed: available, context: numCtx, pipeline, suites: [] };
    if (!available) {
      entry.note = 'Model is not installed in local Ollama; no answers were generated.';
      process.exitCode = 1;
      results.push(entry);
      continue;
    }

    for (const suite of [...QUALITY_SUITES, ...SUITES]) {
      const messages = [{ role: 'system', content: SYSTEM_PROMPT }];
      const turns = [];
      const generate = pipeline === 'engine' ? engineSession(model, numCtx, timeoutMs) : null;
      for (const userText of suite.turns) {
        messages.push({ role: 'user', content: userText });
        const started = performance.now();
        try {
          const answer = generate ? await generate(userText) : await chat({ model, messages, numCtx, timeoutMs });
          messages.push({ role: 'assistant', content: answer.text });
          const heuristic = evaluateReply(answer.text, {
            question: userText, intent: planResponse(userText, analyzeText(userText)),
          });
          turns.push({ user: userText, assistant: answer.text, ms: answer.ms,
            evalCount: answer.evalCount, doneReason: answer.doneReason ?? null, attempts: answer.attempts ?? null,
            engineFailureReason: answer.failureReason ?? null, heuristic,
            manualScores: Object.fromEntries(['factuality', 'relevance', 'coherence', 'naturalness',
              'context', 'noInventions', 'noStockRefusal'].map((key) => [key, null])),
            failureReasons: answer.failureReason ? [`engine: ${answer.failureReason}`] : [], reviewNotes: null });
          if (answer.attempts?.some((attempt) => /timed out|timeout/i.test(attempt.error ?? ''))) {
            entry.suites.push({ id: suite.id, turns });
            results.push(entry);
            try { await unload(model); } catch (error) { entry.cleanupError = String(error.message); }
            printResults(results);
            process.exitCode = 1;
            return;
          }
        } catch (error) {
          turns.push({ user: userText, assistant: null, ms: Math.round(performance.now() - started),
            failureReasons: [String(error.message)], manualScores: null });
          // A timeout may leave generation running: unload and stop, never start a competing request.
          try { await unload(model); } catch (cleanup) { entry.cleanupError = String(cleanup.message); }
          entry.suites.push({ id: suite.id, turns });
          results.push(entry);
          printResults(results);
          process.exitCode = 1;
          return;
        }
      }
      entry.suites.push({
        id: suite.id,
        focus: suite.focus,
        acceptance: suite.acceptance ?? null,
        turns,
        manualScores: Object.fromEntries(RUBRIC.map((line) => [line, null])),
      });
    }
    try { await unload(model); } catch (error) {
      entry.cleanupError = String(error.message);
      results.push(entry);
      printResults(results);
      process.exitCode = 1;
      return;
    }
    results.push(entry);
  }
  printResults(results);
}

function printResults(results) {
  const report = `${JSON.stringify({
    generatedAt: new Date().toISOString(),
    baseUrl: BASE_URL,
    protocol: 'sequential local-only; raw=canonical prompt/temperature 0.7; engine=production routing, cleanup and retry',
    heuristicScope: 'Surface/routing checks only; ok does not mean factual, coherent, natural or context-correct.',
    engineMemory: 'Per-suite ephemeral memory enabled; no memory database file. Real persistence requires separate tests.',
    rubric: RUBRIC,
    note: 'Manual scoring is required. Mock tests in npm test are not real-model evidence.',
    results,
  }, null, 2)}\n`;
  const output = arg('output', null);
  if (output) {
    // Write UTF-8 directly: PowerShell 5.1 redirection may otherwise use UTF-16.
    // Exclusive creation protects a previous real-model run from accidental overwrite.
    require('node:fs').writeFileSync(output, report, { encoding: 'utf8', flag: 'wx' });
    process.stderr.write(`Report saved to ${output}\n`);
  } else {
    process.stdout.write(report);
  }
}

if (require.main === module) main().catch((error) => {
  process.stderr.write(`Model evaluation failed: ${error?.message ?? error}\n`);
  process.exitCode = 1;
});

module.exports = { chat, unload, QUALITY_SUITES, SYSTEM_PROMPT };
