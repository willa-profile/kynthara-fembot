'use strict';

/**
 * AEGIS PolicyAudit — safe diagnostics.
 *
 * Records ONLY the fields the brief allows:
 *   rule id, category, final decision, risk level, reason, elapsed time,
 *   policy version.
 *
 * Never: message text, user ids, channel ids, prompts, tool arguments, memory,
 * secrets. The ring buffer is bounded and in-memory, so nothing is persisted and
 * nothing becomes training data.
 */

const MAX_ENTRIES = 200;

class PolicyAudit {
  constructor({ limit = MAX_ENTRIES, now = Date.now } = {}) {
    this.limit = Math.max(10, Math.min(2_000, Number(limit) || MAX_ENTRIES));
    this.now = now;
    this.entries = [];
    this.counts = { ALLOW: 0, ALLOW_WITH_LIMITS: 0, CLARIFY: 0, SAFE_TRANSFORM: 0, REFUSE: 0 };
    this.byRule = new Map();
  }

  /**
   * @param {object} decision AEGIS decision record
   * @param {object} meta `{ stage, version }` — stage is a fixed enum, not content
   */
  record(decision, meta = {}) {
    if (!decision || typeof decision !== 'object') return null;
    const entry = Object.freeze({
      at: this.now(),
      stage: String(meta.stage ?? 'request'),
      decision: decision.decision,
      rule: decision.rule ?? null,
      category: decision.domain ?? null,
      risk: Number(decision.risk ?? 0),
      reason: decision.reason ?? null,
      elapsedMs: Number(decision.elapsedMs ?? 0),
      version: decision.version ?? meta.version ?? null,
    });

    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.shift();
    if (Object.hasOwn(this.counts, entry.decision)) this.counts[entry.decision] += 1;
    if (entry.rule) this.byRule.set(entry.rule, (this.byRule.get(entry.rule) ?? 0) + 1);
    return entry;
  }

  /** Aggregate counters only — safe for /aegis status. */
  summary() {
    return {
      decisions: { ...this.counts },
      topRules: [...this.byRule.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
        .map(([rule, count]) => ({ rule, count })),
      recent: this.entries.slice(-10).map((entry) => ({ ...entry })),
      entries: this.entries.length,
    };
  }

  reset() {
    this.entries = [];
    this.counts = { ALLOW: 0, ALLOW_WITH_LIMITS: 0, CLARIFY: 0, SAFE_TRANSFORM: 0, REFUSE: 0 };
    this.byRule.clear();
  }
}

module.exports = { MAX_ENTRIES, PolicyAudit };
