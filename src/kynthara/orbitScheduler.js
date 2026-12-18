'use strict';

const { kyntharaError, ERROR_CODES } = require('./constants');

/**
 * Orbit Scheduler — decides *which* planets run *when*.
 *
 * Rules:
 * - At most `maxPlanets` planets are active simultaneously.
 * - Default execution is strictly sequential (`maxParallelModels = 1`);
 *   parallelism is opt-in and only for independent roles within one cycle.
 * - Each pass of the fixed orbit order is one "round". A round is the unit
 *   the Resource Manager reserves model calls for.
 * - A rejected or cancelled promise never leaves a planet marked active.
 */
class OrbitScheduler {
  constructor({
    maxActivePlanets = 3,
    maxParallelModels = 1,
    now = Date.now,
    logger = null,
  } = {}) {
    this.maxActivePlanets = Math.max(1, Math.min(3, Number(maxActivePlanets) || 3));
    this.maxParallelModels = Math.max(1, Math.min(3, Number(maxParallelModels) || 1));
    this.now = typeof now === 'function' ? now : Date.now;
    this.logger = logger;
    this.active = new Set();
    this.rounds = 0;
    this.launched = 0;
  }

  get activeCount() {
    return this.active.size;
  }

  /**
   * Runs one round of planets.
   *
   * @param {string[]} roles roles to run, in dependency order
   * @param {(role: string) => Promise<object>} task async runner
   * @param {object} options
   * @param {AbortSignal} [options.signal]
   * @param {(role: string) => boolean} [options.skip] predicate
   * @returns {Promise<Array<{role: string, ok: boolean, error?: string, result?: object}>>}
   */
  async runRound(roles, task, { signal = null, skip = null } = {}) {
    const wanted = (Array.isArray(roles) ? roles : [])
      .map((role) => String(role ?? '').toUpperCase())
      .filter((role, index, list) => role && list.indexOf(role) === index);
    if (wanted.length === 0) return [];
    if (wanted.length > this.maxActivePlanets) {
      throw kyntharaError(ERROR_CODES.PLANET_LIMIT, `KYNTHARA allows at most ${this.maxActivePlanets} concurrent planets`);
    }
    this.rounds += 1;
    const parallel = this.maxParallelModels > 1 && wanted.length > 1;
    const results = [];

    const runOne = async (role) => {
      if (signal?.aborted) {
        return { role, ok: false, error: ERROR_CODES.CANCELLED };
      }
      if (skip && skip(role)) return { role, ok: false, error: 'skipped' };
      if (this.active.size >= this.maxActivePlanets) {
        return { role, ok: false, error: ERROR_CODES.PLANET_LIMIT };
      }
      this.active.add(role);
      this.launched += 1;
      try {
        const result = await task(role);
        return { role, ok: true, result };
      } catch (error) {
        return {
          role,
          ok: false,
          error: String(error?.code ?? error?.message ?? 'planet-failed').slice(0, 120),
        };
      } finally {
        this.active.delete(role);
      }
    };

    if (!parallel) {
      for (const role of wanted) {
        // Sequential by default: each planet sees the previous planet's output.
        results.push(await runOne(role));
        if (signal?.aborted) break;
      }
      return results;
    }

    const chunkSize = this.maxParallelModels;
    for (let index = 0; index < wanted.length; index += chunkSize) {
      if (signal?.aborted) break;
      const chunk = wanted.slice(index, index + chunkSize);
      // eslint-disable-next-line no-await-in-loop
      results.push(...await Promise.all(chunk.map((role) => runOne(role))));
    }
    return results;
  }

  /** Snapshot for /kynthara status and the runtime log. Never contains content. */
  snapshot() {
    return {
      rounds: this.rounds,
      launched: this.launched,
      active: [...this.active],
      maxActivePlanets: this.maxActivePlanets,
      maxParallelModels: this.maxParallelModels,
    };
  }

  /** Cancellation guard: forget every planet immediately. */
  reset() {
    this.active.clear();
  }
}

module.exports = { OrbitScheduler };
