'use strict';

const { ERROR_CODES, HARD_LIMITS, kyntharaError } = require('./constants');

/**
 * Resource Manager — the single accounting point for every model generation.
 *
 * Two ceilings are enforced together:
 *   1. the KYNTHARA contract (≤5 generations total, ≤3 planet calls, ≤2 cycles,
 *      ≤3 active planets), which no configuration can raise; and
 *   2. one inter-agent cycle budget (2 Sun calls + planet calls), so a session
 *      that hangs on a slow local model cannot silently burn the whole
 *      deadline during a single cycle.
 *
 * A reservation is taken *before* the network call and released if the call
 * fails or is cancelled, so accounting reflects dispatched work even when a
 * model never answers.
 */
class ResourceManager {
  constructor({
    maxModelCalls = HARD_LIMITS.maxModelCalls,
    maxPlanetModelCalls = HARD_LIMITS.maxPlanetModelCalls,
    maxCycles = HARD_LIMITS.maxCycles,
    maxPlanets = HARD_LIMITS.maxPlanets,
    maxParallelModels = 1,
    now = Date.now,
  } = {}) {
    this.totalLimit = Math.max(2, Math.min(HARD_LIMITS.maxModelCalls, Number(maxModelCalls) || HARD_LIMITS.maxModelCalls));
    this.planetLimit = Math.max(0, Math.min(HARD_LIMITS.maxPlanetModelCalls, Number(maxPlanetModelCalls) || 0));
    this.cycleLimit = Math.max(1, Math.min(HARD_LIMITS.maxCycles, Number(maxCycles) || HARD_LIMITS.maxCycles));
    this.planetLimitTotal = Math.max(1, Math.min(HARD_LIMITS.maxPlanets, Number(maxPlanets) || HARD_LIMITS.maxPlanets));
    this.parallelLimit = Math.max(1, Math.min(HARD_LIMITS.maxParallelModels, Number(maxParallelModels) || 1));
    this.now = typeof now === 'function' ? now : Date.now;

    // Two Sun generations are reserved from the start (plan + synthesis); each
    // Sun reservation consumes one slot, so planets can never starve synthesis.
    this.sunReserve = 2;
    this.used = { total: 0, planet: 0, sun: 0 };
    this.cycles = 0;
    this.planetCount = 0;
    this.activeParallel = 0;
    this.rejected = { budget: 0, cycle: 0, parallel: 0 };
    this.dispatched = [];
    this.finishedAt = null;
  }

  remainingTotal() {
    return Math.max(0, this.totalLimit - this.used.total);
  }

  remainingPlanetCalls() {
    return Math.max(0, Math.min(
      this.planetLimit - this.used.planet,
      this.totalLimit - this.used.total - this.sunReserve,
    ));
  }

  remainingCycles() {
    return Math.max(0, this.cycleLimit - this.cycles);
  }

  beginCycle() {
    if (this.remainingCycles() <= 0) {
      this.rejected.cycle += 1;
      throw kyntharaError(ERROR_CODES.CYCLE_LIMIT, `KYNTHARA cycle limit reached (${this.cycleLimit})`);
    }
    this.cycles += 1;
    return this.cycles;
  }

  /**
   * Reserves one generation.
   * @param {'sun'|'planet'} kind
   * @returns {{ kind: string, index: number, release: (outcome?: string, reason?: string) => void }}
   */
  reserve(kind = 'planet') {
    const type = kind === 'sun' ? 'sun' : 'planet';
    if (this.used.total >= this.totalLimit) {
      this.rejected.budget += 1;
      throw kyntharaError(ERROR_CODES.BUDGET, `KYNTHARA model call budget exhausted (${this.totalLimit})`);
    }
    if (type === 'planet') {
      if (this.used.planet >= this.planetLimit) {
        this.rejected.budget += 1;
        throw kyntharaError(ERROR_CODES.BUDGET, `KYNTHARA planet model call budget exhausted (${this.planetLimit})`);
      }
      if (this.totalLimit - this.used.total < this.sunReserve) {
        this.rejected.budget += 1;
        throw kyntharaError(ERROR_CODES.BUDGET, 'KYNTHARA keeps two generations reserved for the Sun');
      }
    }
    if (this.activeParallel >= this.parallelLimit) {
      this.rejected.parallel += 1;
      throw kyntharaError(ERROR_CODES.BUDGET, `KYNTHARA parallel model limit reached (${this.parallelLimit})`);
    }

    this.used.total += 1;
    this.used[type] += 1;
    if (type === 'sun') this.sunReserve = Math.max(0, this.sunReserve - 1);
    this.activeParallel += 1;
    const record = { kind: type, index: this.used.total, startedAt: this.now(), outcome: 'pending' };
    this.dispatched.push(record);
    let released = false;

    return {
      kind: type,
      index: record.index,
      release: (outcome = 'completed', reason = '') => {
        if (released) return;
        released = true;
        record.outcome = String(outcome ?? 'completed').slice(0, 40);
        if (reason) record.reason = String(reason).slice(0, 80);
        record.finishedAt = this.now();
        record.durationMs = Math.max(0, record.finishedAt - record.startedAt);
        this.activeParallel = Math.max(0, this.activeParallel - 1);
      },
    };
  }

  /** Registers a spawned planet against the per-request planet ceiling. */
  registerPlanet() {
    if (this.planetCount >= this.planetLimitTotal) {
      throw kyntharaError(ERROR_CODES.PLANET_LIMIT, `KYNTHARA allows at most ${this.planetLimitTotal} planets per request`);
    }
    this.planetCount += 1;
    return this.planetCount;
  }

  /** Called exactly once when the request ends; freezes the counters. */
  finish() {
    this.finishedAt = this.now();
    return this.snapshot();
  }

  snapshot() {
    return {
      modelCalls: { used: this.used.total, limit: this.totalLimit },
      sunCalls: { used: this.used.sun },
      planetCalls: { used: this.used.planet, limit: this.planetLimit, remaining: this.remainingPlanetCalls() },
      cycles: { used: this.cycles, limit: this.cycleLimit },
      planets: { spawned: this.planetCount, limit: this.planetLimitTotal },
      parallel: { active: this.activeParallel, limit: this.parallelLimit },
      rejected: { ...this.rejected },
      cancelled: this.dispatched.some((entry) => entry.outcome === 'cancelled'),
      finishedAt: this.finishedAt,
    };
  }
}

module.exports = { ResourceManager };
