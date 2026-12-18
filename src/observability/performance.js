'use strict';

/**
 * Request-scoped performance instrumentation.
 *
 * Rules that keep this safe to ship:
 *  - Only numbers, stage names and fixed labels are stored. Never message text,
 *    prompts, documents, user IDs, tokens or API keys.
 *  - Timing uses the monotonic clock (`performance.now`), not wall-clock time,
 *    so a system clock adjustment cannot produce a negative duration.
 *  - A trace belongs to one request. Nothing is stored on a shared object, so a
 *    concurrent request cannot read or overwrite another request's numbers.
 *
 * When no trace is supplied anywhere, call sites use `NOOP_TRACE`, which costs a
 * branch and allocates nothing.
 */

const { performance } = require('node:perf_hooks');

/** Stages measured on the message path, in the order they normally occur. */
const STAGES = Object.freeze([
  'queue_wait',
  'request_preprocess',
  'aegis_request',
  'context_retrieval',
  'rag_search',
  'prompt_build',
  'ollama_load',
  'time_to_first_token',
  'prompt_eval',
  'generation',
  'output_guard',
  'discord_delivery',
  'total_request',
]);

function now() {
  return performance.now();
}

function round(value) {
  return Math.round(value * 1000) / 1000;
}

function randomId() {
  const { randomBytes } = require('node:crypto');
  return randomBytes(4).toString('hex');
}

/** Ollama reports nanoseconds. Absent fields stay absent rather than becoming 0. */
function deriveOllama(metrics = {}) {
  const out = {};
  const ms = (key) => (typeof metrics[key] === 'number' && metrics[key] >= 0 ? round(metrics[key] / 1e6) : null);
  const loadMs = ms('load_duration');
  const promptEvalMs = ms('prompt_eval_duration');
  const evalMs = ms('eval_duration');
  if (loadMs !== null) out.ollama_load_ms = loadMs;
  if (promptEvalMs !== null) out.prompt_eval_ms = promptEvalMs;
  if (evalMs !== null) out.generation_ms = evalMs;
  if (Number.isFinite(metrics.prompt_eval_count)) out.prompt_tokens = metrics.prompt_eval_count;
  if (Number.isFinite(metrics.eval_count)) out.generated_tokens = metrics.eval_count;
  if (Number.isFinite(metrics.eval_count) && typeof metrics.eval_duration === 'number' && metrics.eval_duration > 0) {
    out.tokens_per_second = Math.round((metrics.eval_count / (metrics.eval_duration / 1e9)) * 10) / 10;
  }
  // A model that had to be loaded is a cold start; that is a different latency
  // class from a warm generation and must not be averaged with it.
  if (loadMs !== null) out.cold_start = loadMs > 1;
  return out;
}

class RequestTrace {
  constructor({ id = randomId(), label = 'message' } = {}) {
    this.id = id;
    this.label = String(label).slice(0, 32);
    this.startedAt = now();
    this.stageStart = new Map();
    this.durations = Object.create(null);
    this.counters = Object.create(null);
    this.finished = false;
  }

  begin(stage) {
    this.stageStart.set(stage, now());
    return this;
  }

  end(stage) {
    const started = this.stageStart.get(stage);
    if (started === undefined) return null;
    this.stageStart.delete(stage);
    this.durations[stage] = round(now() - started);
    return this.durations[stage];
  }

  /** Records a duration measured elsewhere (e.g. queue wait before this object existed). */
  record(stage, ms) {
    if (!Number.isFinite(ms) || ms < 0) return this;
    this.durations[stage] = round(ms);
    return this;
  }

  count(name, delta = 1) {
    this.counters[name] = (this.counters[name] || 0) + delta;
    return this;
  }

  /** Merges Ollama's own timing metadata (nanoseconds) into the trace. */
  recordOllama(metrics) {
    for (const [key, value] of Object.entries(deriveOllama(metrics))) {
      if (typeof value === 'number' && key.endsWith('_ms')) this.durations[key] = value;
      else this.counters[key] = value;
    }
    return this;
  }

  finish() {
    if (this.finished) return this.snapshot();
    this.durations.total_request = round(now() - this.startedAt);
    this.finished = true;
    return this.snapshot();
  }

  snapshot() {
    return {
      id: this.id,
      label: this.label,
      durations: { ...this.durations },
      counters: { ...this.counters },
    };
  }
}

/** Format a snapshot as one log line. Contains no user content by construction. */
function formatTrace(snapshot) {
  const parts = [`perf id=${snapshot.id} kind=${snapshot.label}`];
  const order = ['queue_wait', 'request_preprocess', 'context_retrieval', 'rag_search', 'prompt_build', 'ollama_load', 'generation', 'output_guard', 'discord_delivery', 'total_request'];
  for (const stage of order) {
    const value = snapshot.durations[stage];
    if (typeof value === 'number') parts.push(`${stage}=${value}ms`);
  }
  for (const key of ['prompt_tokens', 'generated_tokens', 'tokens_per_second', 'retries', 'model_loads', 'model']) {
    const value = snapshot.counters[key];
    if (value !== undefined) parts.push(`${key}=${value}`);
  }
  return parts.join(' ');
}

const NOOP_TRACE = Object.freeze({
  id: 'none',
  label: 'noop',
  begin() { return this; },
  end() { return null; },
  record() { return this; },
  count() { return this; },
  recordOllama() { return this; },
  finish() { return { id: 'none', label: 'noop', durations: {}, counters: {} }; },
  snapshot() { return { id: 'none', label: 'noop', durations: {}, counters: {} }; },
});

/** Times an async or sync function into a stage. Returns the function's result. */
async function withStage(trace, stage, fn) {
  if (!trace || trace === NOOP_TRACE) return fn();
  trace.begin(stage);
  try {
    return await fn();
  } finally {
    trace.end(stage);
  }
}

module.exports = {
  NOOP_TRACE,
  RequestTrace,
  STAGES,
  deriveOllama,
  formatTrace,
  randomId,
  withStage,
};
