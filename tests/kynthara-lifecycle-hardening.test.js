'use strict';

/*
 * Targeted regression suite for KYNTHARA code integrity & lifecycle hardening:
 * 1. Orchestrator language selection (EN / RU) on policy refusal
 * 2. Case-sensitive Linux module resolution (including orbitScheduler.js)
 * 3. Session clock consistency with an injected fake clock
 * 4. NEGATION Unicode escape & Russian/English contradiction boundaries
 * 5. PlanetRegistry non-destructive filtering & session isolation
 * 6. AEGIS eager initialization & direct execute() safety
 * 7. Session destruction & personal-data reference cleanup
 */

const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const { KyntharaOrchestrator } = require('../src/kynthara/orchestrator');
const { KyntharaSession } = require('../src/kynthara/session');
const { PlanetRegistry } = require('../src/kynthara/planetRegistry');
const { detectContradictions } = require('../src/kynthara/reportParser');

test('1. Orchestrator policy refusal uses request language (EN and RU) without dead instance state', async () => {
  const denyAegis = {
    guardAgentTask: () => ({ allowed: false, decision: { decision: 'refuse' } }),
    guardAgentReport: ({ text }) => ({ allowed: true, text }),
    guardAgentSynthesis: ({ text }) => ({ allowed: true, text }),
  };
  const client = { async chat() { throw new Error('should not call model on policy refusal'); } };
  const orchestrator = new KyntharaOrchestrator({ client, config: { mode: 'manual' }, aegis: denyAegis });

  assert.equal('language' in orchestrator, false, 'orchestrator should not rely on uninitialized this.language');

  const enResult = await orchestrator.run({ text: 'blocked task', language: 'en' });
  assert.equal(enResult.stopReason, 'policy');
  assert.match(enResult.text, /will not run/i);

  const ruResult = await orchestrator.run({ text: 'blocked task', language: 'ru' });
  assert.equal(ruResult.stopReason, 'policy');
  assert.match(ruResult.text, /не буду запускать/i);
});

test('2. All Kynthara modules resolve with exact case on Linux, including orbitScheduler.js', () => {
  const kyntharaDir = path.join(__dirname, '..', 'src', 'kynthara');
  const files = fs.readdirSync(kyntharaDir).filter((f) => f.endsWith('.js')).sort();
  assert.ok(files.includes('orbitScheduler.js'), 'orbitScheduler.js must exist with exact spelling');
  assert.ok(!files.includes('orbiteScheduler.js'), 'misspelled orbiteScheduler.js must not exist');
  for (const file of files) {
    const mod = require(path.join(kyntharaDir, file));
    assert.ok(mod && typeof mod === 'object', `${file} must load cleanly`);
  }
});

test('3. KyntharaSession uses its injected clock consistently across remainingMs, deadlineExceeded, destroy, and summary', () => {
  let current = 10_000;
  const fakeNow = () => current;
  const session = new KyntharaSession({
    requestId: 'clock-test',
    question: 'Analyze cache eviction',
    config: { timeoutMs: 5_000 },
    now: fakeNow,
  });

  assert.equal(session.remainingMs(), 5_000);
  assert.equal(session.deadlineExceeded(), false);

  current = 12_500;
  assert.equal(session.remainingMs(), 2_500);
  assert.equal(session.remainingMs(), 2_500, 'repeated calls at same instant are stable');
  assert.equal(session.deadlineExceeded(), false);

  current = 15_000;
  assert.equal(session.remainingMs(), 0, 'exact deadline boundary yields 0');
  assert.equal(session.deadlineExceeded(), true);

  current = 17_000;
  assert.equal(session.remainingMs(), 0, 'past deadline clamps at 0');
  const summary = session.destroy('timeout');
  assert.equal(summary.durationMs, 7_000, 'durationMs uses injected clock, not Date.now()');
});

test('4. NEGATION Unicode escape matches Russian inflected forms and English negations without false positives', () => {
  const forms = [
    'Поддержка кэша отсутствует в текущей сборке.',
    'Поддержка кэша отсутствуют в текущей сборке.',
    'Поддержка кэша отсутствовала в ранней сборке.',
    'Поддержка кэша отсутствующий элемент сборки.',
  ];
  for (const negForm of forms) {
    const pairs = detectContradictions([
      { role: 'ANALYST', report: { findings: ['Поддержка кэша работает в текущей сборке.'] } },
      { role: 'CRITIC', report: { findings: [negForm] } },
    ]);
    assert.ok(pairs.length >= 1, `expected contradiction for "${negForm}"`);
  }

  const enPairs = detectContradictions([
    { role: 'ANALYST', report: { findings: ['The cache layer supports concurrent writes.'] } },
    { role: 'CRITIC', report: { findings: ['The cache layer does not support concurrent writes.'] } },
  ]);
  assert.ok(enPairs.length >= 1, 'English negation must still be detected');

  const neutralPairs = detectContradictions([
    { role: 'ANALYST', report: { findings: ['The cache layer supports concurrent writes.'] } },
    { role: 'CRITIC', report: { findings: ['The cache layer supports concurrent reads.'] } },
  ]);
  assert.equal(neutralPairs.length, 0, 'two affirmative findings must not trigger a polarity contradiction');
});

test('5. PlanetRegistry preserves original role definitions across repeated filterByInstalled calls and isolates derived views', () => {
  const registry = new PlanetRegistry({
    roleModels: { CRITIC: 'qwen3.5:0.8b', ANALYST: 'codellama:7b' },
    primaryModel: 'qwen3.5:4b',
  });

  // Set A: only primary model is installed
  const fallbacksA = registry.filterByInstalled(['qwen3.5:4b']);
  assert.equal(fallbacksA.length, 2);
  assert.equal(registry.get('CRITIC').model, 'qwen3.5:4b');
  assert.equal(registry.get('ANALYST').model, 'qwen3.5:4b');

  // Set B: both configured models are installed -> must recover original definitions
  const fallbacksB = registry.filterByInstalled(['qwen3.5:4b', 'qwen3.5:0.8b', 'codellama:7b']);
  assert.equal(fallbacksB.length, 0);
  assert.equal(registry.get('CRITIC').model, 'qwen3.5:0.8b');
  assert.equal(registry.get('ANALYST').model, 'codellama:7b');

  // Derived view via withInstalled() must not mutate the original registry
  const { registry: isolated, fallbacks: isolatedFallbacks } = registry.withInstalled(['qwen3.5:4b']);
  assert.equal(isolatedFallbacks.length, 2);
  assert.equal(isolated.get('ANALYST').model, 'qwen3.5:4b');
  assert.equal(registry.get('ANALYST').model, 'codellama:7b', 'original registry remains untouched');
});

test('6. AEGIS is eagerly initialized in constructor so direct execute() and injected aegis both work', async () => {
  let reportGuardCalls = 0;
  let synthesisGuardCalls = 0;
  const customAegis = {
    guardAgentTask: () => ({ allowed: true, decision: { decision: 'allow' } }),
    guardAgentReport: ({ text }) => { reportGuardCalls += 1; return { allowed: true, text }; },
    guardAgentSynthesis: ({ text }) => { synthesisGuardCalls += 1; return { ok: true, text }; },
  };
  let chatCall = 0;
  const client = {
    async chat() {
      chatCall += 1;
      if (chatCall === 1) return 'FINDINGS:\n- Direct execute finding.\nSTATUS: OK';
      return 'Direct synthesis answer.';
    },
  };

  // Default initialization (no aegis passed)
  const defaultOrch = new KyntharaOrchestrator({ client, config: { mode: 'manual', primaryModel: 'sun' } });
  assert.ok(defaultOrch.aegis && typeof defaultOrch.aegis.guardAgentSynthesis === 'function');

  // Direct execute() with injected aegis
  const injectedOrch = new KyntharaOrchestrator({ client, config: { mode: 'manual', primaryModel: 'sun' }, aegis: customAegis });
  const session = new KyntharaSession({ requestId: 'direct-exec', question: 'Test direct execute', config: { timeoutMs: 5_000 } }).start();
  const out = await injectedOrch.execute({
    session,
    question: 'Test direct execute',
    authorName: 'tester',
    language: 'en',
    forcePlanets: ['STRATEGIST'],
    suppliedSources: [],
    history: [],
    systemPrompt: '',
  });
  assert.equal(out.text, 'Direct synthesis answer.');
  assert.equal(reportGuardCalls, 1);
  assert.equal(synthesisGuardCalls, 1);
  session.destroy('completed');
});

test('7. KyntharaSession.destroy() clears personal-data references, stays idempotent, and blocks reuse', () => {
  const session = new KyntharaSession({
    requestId: 'cleanup-test',
    question: 'My private question with secret details',
    language: 'en',
    meta: { userId: 'user-999', channelId: 'chan-888', guildId: 'guild-777', trigger: 'command' },
  });
  session.start();

  const summary1 = session.destroy('completed');
  const summary2 = session.destroy('completed');

  assert.equal(session.question, null, 'question reference must be cleared');
  assert.equal(session.meta, null, 'meta reference must be cleared');
  assert.equal(session.workspace.destroyed, true);
  assert.deepEqual(summary1, summary2, 'repeated destroy() calls are idempotent');

  const serialized = JSON.stringify(summary1);
  assert.ok(!serialized.includes('user-999'), 'summary must not contain userId');
  assert.ok(!serialized.includes('chan-888'), 'summary must not contain channelId');
  assert.ok(!serialized.includes('guild-777'), 'summary must not contain guildId');
  assert.ok(!serialized.includes('secret details'), 'summary must not contain question');
  assert.equal(summary1.trigger, 'command');

  assert.throws(() => session.start(), /destroyed/i, 'destroyed session cannot be reused');
});
