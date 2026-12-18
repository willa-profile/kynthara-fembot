'use strict';

const { ERROR_CODES, HARD_LIMITS, kyntharaError } = require('./constants');
const { CognitiveWorkspace } = require('./workspace');
const { ResourceManager } = require('./resourceManager');
const { OrbitScheduler } = require('./orbitScheduler');
const { InterAgentRouter } = require('./router');
const { LifecycleManager } = require('./lifecycle');
const { KyntharaEventBus } = require('./eventBus');

/**
 * One KYNTHARA session = one user request.
 *
 * It owns every temporary resource of that request and has exactly one
 * mandatory exit path: destroy(). Nothing in this object is reused by a later
 * request, so "no thinking between requests" is structural rather than a rule.
 */
class KyntharaSession {
  constructor({
    requestId,
    question,
    language = 'ru',
    config = {},
    meta = {},
    now = Date.now,
  } = {}) {
    const cleanQuestion = String(question ?? '').trim();
    if (!cleanQuestion) throw kyntharaError(ERROR_CODES.INVALID_INPUT, 'KYNTHARA requires a non-empty request');
    if (cleanQuestion.length > 1_800) throw kyntharaError(ERROR_CODES.INVALID_INPUT, 'KYNTHARA request is too long');

    const clock = typeof now === 'function' ? now : Date.now;
    this.now = clock;
    this.requestId = String(requestId ?? '').slice(0, 80) || `kynthara-${clock()}`;
    this.question = cleanQuestion;
    this.language = language === 'en' ? 'en' : 'ru';
    this.trigger = String(meta.trigger ?? 'manual').slice(0, 16);
    this.meta = {
      userId: String(meta.userId ?? '').slice(0, 32),
      channelId: String(meta.channelId ?? '').slice(0, 32),
      guildId: String(meta.guildId ?? '').slice(0, 32),
      trigger: this.trigger,
    };
    this.startedAt = clock();
    this.deadlineMs = Math.max(1_000, Math.min(180_000, Number(config.timeoutMs) || 90_000));
    this.deadlineAt = this.startedAt + this.deadlineMs;

    this.workspace = new CognitiveWorkspace({
      requestId: this.requestId,
      question: this.question,
      maxTextChars: config.maxPlanetOutputChars,
      maxDigestChars: config.maxDigestChars,
      startedAt: this.startedAt,
      now: clock,
    });
    this.resources = new ResourceManager({
      maxModelCalls: config.maxModelCalls,
      maxPlanetModelCalls: config.planetModelCalls,
      maxCycles: config.maxCycles,
      maxPlanets: config.maxPlanets,
      maxParallelModels: config.maxParallelModels,
      now: clock,
    });
    this.orbit = new OrbitScheduler({
      maxActivePlanets: Math.min(HARD_LIMITS.maxPlanets, Number(config.maxPlanets) || 3),
      maxParallelModels: config.maxParallelModels,
      now: clock,
    });
    this.router = new InterAgentRouter();
    this.lifecycle = new LifecycleManager({ now: clock, maxPlanets: config.maxPlanets });
    this.events = new KyntharaEventBus({ now: clock });
    this.abortController = new AbortController();
    this.state = 'created';
    this.destroyed = false;
    this.destroyedAt = null;
    this.outcome = null;
    this.reason = null;
    this.timings = { queueMs: 0, planMs: 0, planetsMs: 0, synthesisMs: 0 };
    this.planetEntries = [];
    this.finalText = null;
    this.usedFastPath = false;
  }

  get signal() {
    return this.abortController.signal;
  }

  assertLive() {
    if (this.destroyed) throw kyntharaError(ERROR_CODES.CANCELLED, 'KYNTHARA session is already destroyed');
  }

  start() {
    this.assertLive();
    if (this.state !== 'created') throw kyntharaError(ERROR_CODES.SESSION_ACTIVE, 'KYNTHARA session already started');
    this.state = 'running';
    this.events.emit('session-started', { requestId: this.requestId, deadlineMs: this.deadlineMs });
    return this;
  }

  remainingMs(now = this.now()) {
    return Math.max(0, this.deadlineAt - now);
  }

  deadlineExceeded(now = this.now()) {
    return this.remainingMs(now) <= 0 || this.signal.aborted;
  }

  /**
   * Cancels the session: aborts every planet, marks the state and notifies
   * listeners. Cleanup itself happens in destroy().
   */
  cancel(reason = 'cancelled') {
    if (this.destroyed || this.state === 'finished') return false;
    this.reason = String(reason).slice(0, 40);
    this.state = 'cancelled';
    try {
      this.abortController.abort();
    } catch {
      // Abort is best-effort; state and lifecycle destruction still run.
    }
    for (const instance of this.lifecycle.instances.values()) instance.cancel();
    this.orbit.reset();
    this.events.emit('session-cancelled', { requestId: this.requestId, reason: this.reason });
    return true;
  }

  /**
   * Mandatory final step. Idempotent; returns a content-free summary that is
   * safe to log and to show in Discord.
   */
  destroy(outcome = null) {
    if (this.destroyed) return this.summary();
    this.destroyed = true;
    this.destroyedAt = this.now();
    this.state = 'finished';
    this.outcome = String(outcome ?? this.outcome ?? (this.reason ? 'cancelled' : 'completed')).slice(0, 40);

    const planetsDestroyed = this.lifecycle.destroyAll();
    this.orbit.reset();
    this.routerContext = null;
    this.planetEntries = [];
    if (!this.workspace.destroyed) this.workspace.destroy();
    const counters = this.resources.finish();
    this.events.emit('session-destroyed', {
      requestId: this.requestId,
      outcome: this.outcome,
      planetsDestroyed,
      modelCalls: counters.modelCalls.used,
    });
    this.events.close();
    this.finalText = null;
    this.question = null;
    if (this.meta) {
      this.meta.userId = '';
      this.meta.channelId = '';
      this.meta.guildId = '';
      this.meta = null;
    }
    return this.summary();
  }

  /** Content-free, bounded metadata for logs and /kynthara status. */
  summary() {
    return {
      requestId: this.requestId,
      state: this.state,
      outcome: this.outcome,
      reason: this.reason,
      language: this.language,
      trigger: this.trigger,
      durationMs: (this.destroyedAt ?? this.now()) - this.startedAt,
      deadlineMs: this.deadlineMs,
      resources: this.resources.snapshot(),
      planets: this.lifecycle.snapshot(),
      orbit: this.orbit.snapshot(),
      router: this.router.snapshot(),
      events: this.events.summary(),
      workspaceDestroyed: this.workspace.destroyed,
      timings: { ...this.timings },
    };
  }
}

module.exports = { KyntharaSession };
