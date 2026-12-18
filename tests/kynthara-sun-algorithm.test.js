'use strict';

/*
 * Regression & evaluation suite for KYNTHARA Sun algorithm improvements:
 *  - Unicode-safe Russian status normalization (НЕИЗВЕСТНО -> UNKNOWN, ОК -> OK)
 *  - Inflection-aware polarity & numeric-conflict contradiction detection with
 *    salience ranking and non-numeric subject enforcement
 *  - Cross-cycle contradiction deduplication in KyntharaOrchestrator
 *  - Line-boundary-preserving context budgeting in InterAgentRouter
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  detectContradictions,
  normalizeStatus,
  parsePlanetReport,
} = require('../src/kynthara/reportParser');
const { InterAgentRouter } = require('../src/kynthara/router');
const { KyntharaOrchestrator } = require('../src/kynthara/orchestrator');

test('normalizeStatus preserves Cyrillic and maps Russian status values accurately', () => {
  assert.equal(normalizeStatus('НЕИЗВЕСТНО'), 'UNKNOWN');
  assert.equal(normalizeStatus('ЧАСТИЧНО'), 'PARTIAL');
  assert.equal(normalizeStatus('ОК'), 'OK');
  assert.equal(normalizeStatus('OK'), 'OK');
  assert.equal(normalizeStatus('UNKNOWN'), 'UNKNOWN');

  const parsed = parsePlanetReport('НАБЛЮДЕНИЯ:\n- Данных недостаточно.\nСТАТУС: НЕИЗВЕСТНО');
  assert.equal(parsed.status, 'UNKNOWN');
  assert.equal(parsed.wellFormed, true);
});

test('detectContradictions catches English contractions, Russian inflections, and numeric conflicts', () => {
  const entries = [
    {
      role: 'ANALYST',
      report: {
        findings: [
          'Redis caching supports transactions cleanly.',
          'Latency budget is 50 ms under load.',
          'Кэширование ответов ускоряет загрузку страницы.',
        ],
      },
    },
    {
      role: 'CRITIC',
      report: {
        findings: [
          'Redis caching cannot support transactions cleanly.',
          'Latency budget is 500 ms under load.',
          'Кэширования ответов не ускоряет загрузку страницы.',
        ],
      },
    },
  ];

  const pairs = detectContradictions(entries, { maxPairs: 5 });
  assert.equal(pairs.length, 3);
  assert.ok(pairs.some((p) => p.reason === 'polarity' && p.a.includes('Redis')));
  assert.ok(pairs.some((p) => p.reason === 'numeric-conflict' && p.a.includes('50')));
  assert.ok(pairs.some((p) => p.reason === 'polarity' && p.a.includes('Кэширование')));
  // Ranked by descending salience score.
  for (let i = 1; i < pairs.length; i += 1) {
    assert.ok(pairs[i - 1].score >= pairs[i].score);
  }
});

test('detectContradictions rejects numeric-only overlap without a shared non-numeric subject', () => {
  const entries = [
    { role: 'ANALYST', report: { findings: ['2025 2026 alpha'] } },
    { role: 'CRITIC', report: { findings: ['2025 2026 not beta'] } },
  ];
  assert.deepEqual(detectContradictions(entries), []);
});

test('InterAgentRouter preserves complete lines when context budget is tight', () => {
  const router = new InterAgentRouter();
  const longFinding = 'A'.repeat(100);
  const context = router.buildContext({
    recipient: 'CRITIC',
    entries: [{
      role: 'ANALYST',
      cycle: 1,
      report: {
        status: 'OK',
        findings: Array.from({ length: 25 }, (_, i) => `Finding ${i}: ${longFinding}`),
        risks: [],
      },
    }],
  });
  assert.ok(context.length <= 2_000);
  // Every included finding line is complete (ends with 'AAAA'), never sliced mid-word.
  for (const line of context.split('\n').slice(1)) {
    assert.ok(line.endsWith(longFinding), `line was truncated mid-finding: ${line.slice(0, 40)}`);
  }
});

test('KyntharaOrchestrator deduplicates contradictions across cycles', async () => {
  let callIndex = 0;
  const replies = [
    'PLAN: ANALYST CRITIC\nCYCLES: 2',
    'FINDINGS:\n- Service caching handles failover reliably.\nSTATUS: OK',
    'FINDINGS:\n- Service caching cannot handle failover reliably.\nSTATUS: OK',
    'FINDINGS:\n- Service caching handles failover reliably.\nSTATUS: OK',
    'Final synthesized answer acknowledging the disagreement.',
  ];
  const client = {
    async listModels() { return [{ name: 'sun-model' }]; },
    async chat() { return replies[Math.min(callIndex++, replies.length - 1)]; },
  };
  const orchestrator = new KyntharaOrchestrator({
    client,
    config: { mode: 'manual', primaryModel: 'sun-model', maxPlanets: 3, maxCycles: 2, maxModelCalls: 5, timeoutMs: 10_000 },
  });
  const result = await orchestrator.run({
    text: 'Does service caching handle failover reliably?',
    userId: 'u1',
    channelId: 'c1',
    language: 'en',
  });
  assert.equal(new Set(result.contradictions).size, result.contradictions.length, 'contradictions must be deduplicated');
});
