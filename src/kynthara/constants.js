'use strict';

/**
 * KYNTHARA — Ephemeral Multi-Agent Intelligence System.
 *
 * Fixed vocabulary and hard limits. The hard limits are part of the design,
 * not a configuration surface: no environment variable can raise them.
 */

const PLANET_ROLES = Object.freeze(['ANALYST', 'RESEARCHER', 'CRITIC', 'STRATEGIST', 'SPECIALIST']);

const PLANET_ROLE_SET = new Set(PLANET_ROLES);

/**
 * Absolute ceilings required by the KYNTHARA contract.
 * - at most three active planets at once
 * - at most two inter-agent interaction cycles
 * - at most three additional planet model calls
 * - at most five generations in total, including the Sun
 */
const HARD_LIMITS = Object.freeze({
  maxPlanets: 3,
  maxCycles: 2,
  maxPlanetModelCalls: 3,
  maxModelCalls: 5,
  maxParallelModels: 3,
});

const DEFAULT_LIMITS = Object.freeze({
  mode: 'off',
  timeoutMs: 90_000,
  maxPlanets: 3,
  maxCycles: 2,
  maxModelCalls: 5,
  maxParallelModels: 1,
  maxPlanetOutputChars: 2_400,
  maxDigestChars: 1_800,
});

const KYNTHARA_MODES = Object.freeze(['off', 'manual', 'auto']);

const ROLE_MODEL_ENV = Object.freeze({
  SUN: 'KYNTHARA_MODEL_SUN',
  ANALYST: 'KYNTHARA_MODEL_ANALYST',
  RESEARCHER: 'KYNTHARA_MODEL_RESEARCHER',
  CRITIC: 'KYNTHARA_MODEL_CRITIC',
  STRATEGIST: 'KYNTHARA_MODEL_STRATEGIST',
  SPECIALIST: 'KYNTHARA_MODEL_SPECIALIST',
});

const ERROR_CODES = Object.freeze({
  DISABLED: 'KYNTHARA_DISABLED',
  CANCELLED: 'KYNTHARA_CANCELLED',
  DEADLINE: 'KYNTHARA_DEADLINE',
  BUDGET: 'KYNTHARA_BUDGET',
  PLANET_LIMIT: 'KYNTHARA_PLANET_LIMIT',
  CYCLE_LIMIT: 'KYNTHARA_CYCLE_LIMIT',
  MODEL_UNAVAILABLE: 'KYNTHARA_MODEL_UNAVAILABLE',
  WORKSPACE_DESTROYED: 'KYNTHARA_WORKSPACE_DESTROYED',
  INVALID_INPUT: 'KYNTHARA_INVALID_INPUT',
  SESSION_ACTIVE: 'KYNTHARA_SESSION_ACTIVE',
});

/**
 * One error-code spelling. The pre-rename prefix is gone: recognising a name the
 * subsystem no longer emits only made a stale caller look healthy.
 */
function isErrorCode(value, key) {
  return value !== undefined && value === ERROR_CODES[key];
}

class KyntharaError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'KyntharaError';
    this.code = code;
  }
}

function kyntharaError(code, message) {
  return new KyntharaError(code, message);
}

module.exports = {
  DEFAULT_LIMITS,
  ERROR_CODES,
  isErrorCode,
  HARD_LIMITS,
  PLANET_ROLES,
  PLANET_ROLE_SET,
  ROLE_MODEL_ENV,
  KYNTHARA_MODES,
  KyntharaError,
  kyntharaError,
};
