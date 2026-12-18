'use strict';

/*
 * Comparative evaluation & regression suite for KYNTHARA synthesis,
 * auto-trigger routing, partial-failure degradation, and strict budgeting.
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { decideKynthara } = require('../src/kynthara/autoTrigger');
const { buildSynthesisDigest, parsePlanetReport } = require('../src/kynthara/reportParser');
const { KyntharaOrchestrator } = require('../src/kynthara/orchestrator');

test('buildSynthesisDigest separates established vs uncertain findings, flags same-model agreement, and preserves faults', () => {
  const digest = buildSynthesisDigest([
    {
      role: 'ANALYST',
      model: 'qwen3.5:4b',
      report: { status: 'OK', findings: ['SQLite WAL mode improves concurrent read throughput.'] },
    },
    {
      role: 'RESEARCHER',
      model: 'qwen3.5:4b',
      report: {
        status: 'UNKNOWN',
        findings: [
          'SQLite WAL mode improves concurrent read throughput.',
          'Exact disk IOPS limit on target host is unverified.',
        ],
      },
    },
  ], {
    faults: ['CRITIC: timeout'],
    contradictions: ['ANALYST ↔ CRITIC (wal, latency): "50 ms" / "500 ms"'],
    maxChars: 1_200,
  });

  assert.match(digest, /Established findings:/);
  assert.match(digest, /\[ANALYST\+RESEARCHER \[same-model\]\]/, 'same-model agreement must be flagged');
  assert.match(digest, /Uncertain \/ partial findings:/);
  assert.match(digest, /\[RESEARCHER\/UNKNOWN\]/);
  assert.match(digest, /Unresolved contradictions:/);
  assert.match(digest, /Unavailable \/ failed planets:/);
  assert.ok(digest.length <= 1_200);
});

test('autoTrigger keeps simple factual and casual turns on the fast path while routing complex multi-step analysis to KYNTHARA', () => {
  const fastCases = [
    'hi there',
    'what time is it?',
    'what is the capital of France?',
    'how are you doing today?',
  ];
  for (const text of fastCases) {
    const decision = decideKynthara({ text, mode: 'auto' });
    assert.equal(decision.use, false, `expected fast path for "${text}", got ${JSON.stringify(decision)}`);
  }

  const complex = decideKynthara({
    text: 'Compare PostgreSQL vs SQLite for our multi-tenant Discord bot: analyze concurrency, backup strategy, migration risks, and give a phased rollout plan.',
    mode: 'auto',
  });
  assert.equal(complex.use, true, 'complex multi-perspective comparison should activate KYNTHARA in auto mode');
});

test('partial planet failure preserves completed findings and surfaces the fault to Sun synthesis', async () => {
  let call = 0;
  let synthesisPrompt = '';
  const client = {
    async listModels() { return [{ name: 'sun-model' }]; },
    async chat(messages) {
      call += 1;
      if (call === 1) return 'FINDINGS:\n- Primary service bottleneck is synchronous DNS lookup.\nSTATUS: OK';
      if (call === 2) throw new Error('simulated planet timeout');
      synthesisPrompt = JSON.stringify(messages);
      return 'Synthesized answer noting the bottleneck and the unavailable strategist.';
    },
  };

  const orchestrator = new KyntharaOrchestrator({
    client,
    config: { mode: 'manual', primaryModel: 'sun-model', maxPlanets: 3, maxCycles: 2, maxModelCalls: 5, timeoutMs: 10_000 },
  });
  const result = await orchestrator.run({
    text: 'Investigate latency spikes in our webhook worker.',
    forcePlanets: ['ANALYST', 'STRATEGIST'],
    userId: 'u1',
    channelId: 'c1',
    language: 'en',
  });

  assert.equal(result.usedFastPath, false);
  assert.match(synthesisPrompt, /Established findings:/);
  assert.match(synthesisPrompt, /synchronous DNS lookup/);
  assert.match(synthesisPrompt, /Unavailable \/ failed planets:/);
  assert.equal(result.session.planets.live, 0, 'all ephemeral planets must be destroyed');
});

test('empty and malformed planet reports degrade gracefully without throwing', () => {
  const empty = parsePlanetReport('');
  assert.deepEqual(empty.findings, []);
  assert.equal(empty.status, 'PARTIAL');
  assert.equal(empty.wellFormed, false);

  const malformed = parsePlanetReport('Random prose without any structured headers.');
  assert.equal(malformed.findings.length, 1);
  assert.equal(malformed.wellFormed, false);
});
