'use strict';

const { ERROR_CODES, PLANET_ROLE_SET, kyntharaError } = require('./constants');

let instanceSequence = 0;

/**
 * One ephemeral planet worker. Holds no history, no memory and no tooling:
 * only its role, the model binding, its own AbortController and a call counter.
 */
class PlanetInstance {
  constructor({ role, model, temperature = 0.4, numPredict = 200, now = Date.now }) {
    if (!PLANET_ROLE_SET.has(String(role))) throw new TypeError(`Unknown KYNTHARA planet role: ${role}`);
    instanceSequence += 1;
    this.id = `p${instanceSequence}`;
    this.role = String(role);
    this.model = model;
    this.temperature = temperature;
    this.numPredict = numPredict;
    this.createdAt = now();
    this.state = 'created';
    this.calls = 0;
    this.controller = new AbortController();
    this.lastError = null;
  }

  get signal() {
    return this.controller.signal;
  }

  activate() {
    if (this.state === 'destroyed') throw kyntharaError(ERROR_CODES.CANCELLED, 'Planet already destroyed');
    this.state = 'active';
  }

  complete() {
    if (this.state !== 'destroyed') this.state = 'completed';
  }

  fail(code) {
    if (this.state === 'destroyed') return;
    this.state = 'failed';
    this.lastError = String(code ?? 'planet-failed').slice(0, 80);
  }

  cancel() {
    if (this.state === 'destroyed') return false;
    try {
      this.controller.abort();
    } catch {
      // Aborting twice or after completion must not throw into the caller.
    }
    this.state = 'cancelled';
    return true;
  }

  destroy() {
    if (this.state === 'destroyed') return false;
    this.cancel();
    this.state = 'destroyed';
    this.model = null;
    this.lastError = null;
    this.calls = 0;
    return true;
  }

  describe() {
    return {
      id: this.id,
      role: this.role,
      model: this.model,
      state: this.state,
      calls: this.calls,
      createdAt: this.createdAt,
      lastError: this.lastError,
    };
  }
}

/**
 * Lifecycle Manager — spawns, tracks and destroys every temporary agent.
 *
 * The invariant it enforces: after `destroyAll()` there is not a single live
 * planet, abort controller or retained reference in this request, and no new
 * planet can be spawned for the same session.
 */
class LifecycleManager {
  constructor({ now = Date.now, maxPlanets = 3 } = {}) {
    this.now = typeof now === 'function' ? now : Date.now;
    this.maxPlanets = Math.max(1, Math.min(3, Number(maxPlanets) || 3));
    this.instances = new Map();
    this.spawned = 0;
    this.destroyedCount = 0;
    this.closed = false;
    this.closedAt = null;
  }

  get liveCount() {
    return [...this.instances.values()].filter((instance) => instance.state !== 'destroyed').length;
  }

  /**
   * Spawns a planet. Throws when the session is closed or the planet ceiling
   * for this request is reached; never silently exceeds the contract.
   */
  spawn({ role, model, temperature, numPredict } = {}) {
    if (this.closed) {
      throw kyntharaError(ERROR_CODES.CANCELLED, 'KYNTHARA session is already closed');
    }
    if (this.liveCount >= this.maxPlanets) {
      throw kyntharaError(ERROR_CODES.PLANET_LIMIT, `KYNTHARA allows at most ${this.maxPlanets} active planets`);
    }
    if (!model) {
      throw kyntharaError(ERROR_CODES.MODEL_UNAVAILABLE, 'No installed local model is available for this planet');
    }
    const instance = new PlanetInstance({ role, model, temperature, numPredict, now: this.now });
    this.instances.set(instance.id, instance);
    this.spawned += 1;
    return instance;
  }

  get(id) {
    return this.instances.get(String(id)) ?? null;
  }

  list() {
    return [...this.instances.values()].map((instance) => instance.describe());
  }

  /**
   * Destroys every planet and its working state. Idempotent and safe to call
   * from a `finally`, from cancellation and again during shutdown.
   */
  destroyAll() {
    let destroyed = 0;
    for (const instance of this.instances.values()) {
      if (instance.destroy()) destroyed += 1;
    }
    this.instances.clear();
    this.destroyedCount += destroyed;
    this.closed = true;
    this.closedAt ??= this.now();
    this.instances = new Map();
    return destroyed;
  }

  snapshot() {
    return {
      spawned: this.spawned,
      destroyed: this.destroyedCount,
      live: this.liveCount,
      maxPlanets: this.maxPlanets,
      closed: this.closed,
    };
  }
}

module.exports = { LifecycleManager, PlanetInstance };
