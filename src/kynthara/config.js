'use strict';

const {
  DEFAULT_LIMITS,
  HARD_LIMITS,
  PLANET_ROLES,
  ROLE_MODEL_ENV,
  KYNTHARA_MODES,
} = require('./constants');

const DEFAULT_MAIN_MODEL = 'qwen3.5:4b';

function readInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

const ENV_PREFIX = 'KYNTHARA_';

/**
 * Reads one KYNTHARA setting.
 *
 * Only the canonical `KYNTHARA_*` spelling is read. The legacy alias that once
 * preceded the rename was removed with the old name: a variable nobody
 * documents must not be able to configure a live subsystem, and a silent
 * fallback is harder to notice than a default.
 *
 * @returns {{ value: string|undefined }}
 */
function readEnv(env, suffix) {
  const raw = env[`${ENV_PREFIX}${suffix}`];
  return { value: raw === undefined || String(raw).trim() === '' ? undefined : raw };
}

function readMode(raw) {
  const value = String(raw ?? '').trim().toLowerCase();
  return KYNTHARA_MODES.includes(value) ? value : DEFAULT_LIMITS.mode;
}

function readModelName(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  // Ollama model names are short identifiers; a bounded charset prevents an
  // operator typo from becoming an arbitrary URL or shell fragment.
  return /^[a-z0-9][a-z0-9._\-/:]{0,95}$/i.test(value) ? value : '';
}

/**
 * Builds the complete KYNTHARA configuration from the environment.
 *
 * Every limit is clamped to the hard KYNTHARA ceiling, so a larger configured
 * value can never widen the contract. Unknown or malformed values fall back to
 * the documented default instead of failing bot startup: KYNTHARA is an optional
 * capability and must not prevent the ordinary FemBot fast path.
 */
function readKyntharaConfig(env = process.env, { mainModel = DEFAULT_MAIN_MODEL } = {}) {
  const warnings = [];
  const primary = readModelName(mainModel) || DEFAULT_MAIN_MODEL;
  const requestedMode = String(readEnv(env, 'MODE').value ?? '').trim();
  const mode = readMode(requestedMode);
  if (requestedMode && !KYNTHARA_MODES.includes(requestedMode.toLowerCase())) {
    warnings.push(`KYNTHARA_MODE must be one of ${KYNTHARA_MODES.join(', ')}; using "${mode}".`);
  }

  const rawTimeout = readInt(readEnv(env, 'TIMEOUT_MS').value, DEFAULT_LIMITS.timeoutMs);
  const timeoutMs = clamp(rawTimeout, 10_000, 180_000);
  if (rawTimeout !== timeoutMs) warnings.push(`KYNTHARA_TIMEOUT_MS clamped to ${timeoutMs}.`);

  const rawPlanets = readInt(readEnv(env, 'MAX_PLANETS').value, DEFAULT_LIMITS.maxPlanets);
  const maxPlanets = clamp(rawPlanets, 1, HARD_LIMITS.maxPlanets);
  if (rawPlanets !== maxPlanets) warnings.push(`KYNTHARA_MAX_PLANETS clamped to ${maxPlanets}.`);

  const rawCalls = readInt(readEnv(env, 'MAX_MODEL_CALLS').value, DEFAULT_LIMITS.maxModelCalls);
  const maxModelCalls = clamp(rawCalls, 2, HARD_LIMITS.maxModelCalls);
  if (rawCalls !== maxModelCalls) warnings.push(`KYNTHARA_MAX_MODEL_CALLS clamped to ${maxModelCalls}.`);

  const rawCycles = readInt(readEnv(env, 'MAX_CYCLES').value, DEFAULT_LIMITS.maxCycles);
  const maxCycles = clamp(rawCycles, 1, HARD_LIMITS.maxCycles);
  if (rawCycles !== maxCycles) warnings.push(`KYNTHARA_MAX_CYCLES clamped to ${maxCycles}.`);

  const rawParallel = readInt(readEnv(env, 'MAX_PARALLEL_MODELS').value, DEFAULT_LIMITS.maxParallelModels);
  const maxParallelModels = clamp(rawParallel, 1, HARD_LIMITS.maxParallelModels);
  if (rawParallel !== maxParallelModels) warnings.push(`KYNTHARA_MAX_PARALLEL_MODELS clamped to ${maxParallelModels}.`);

  // The Sun always needs one planning call and one synthesis call, so the
  // number of planet calls is what remains of the total generation budget.
  const planetModelCalls = Math.max(0, Math.min(
    HARD_LIMITS.maxPlanetModelCalls,
    maxModelCalls - 2,
  ));

  const roleModels = { SUN: readModelName(readEnv(env, 'MODEL_SUN').value) || primary };
  const roleModelFallbacks = [];
  for (const role of PLANET_ROLES) {
    const suffix = ROLE_MODEL_ENV[role].replace(/^KYNTHARA_/, '');
    const resolved = readEnv(env, suffix);
    const configured = readModelName(resolved.value);
    if (configured) roleModels[role] = configured;
    else roleModels[role] = primary;
    if (resolved.value !== undefined && String(resolved.value).trim() && !configured) {
      roleModelFallbacks.push(`${ENV_PREFIX}${suffix} ignored: not a valid Ollama model name.`);
    }
  }

  return Object.freeze({
    mode,
    enabled: mode !== 'off',
    timeoutMs,
    maxPlanets,
    maxCycles,
    maxModelCalls,
    planetModelCalls,
    maxParallelModels,
    primaryModel: primary,
    roleModels: Object.freeze({ ...roleModels }),
    maxPlanetOutputChars: DEFAULT_LIMITS.maxPlanetOutputChars,
    maxDigestChars: DEFAULT_LIMITS.maxDigestChars,
    warnings: Object.freeze([...warnings, ...roleModelFallbacks]),
  });
}

/**
 * Validates a KYNTHARA configuration object that was built by hand (tests or
 * explicit construction). Throws one readable error instead of starting a
 * session with an impossible budget.
 */
function validateKyntharaConfig(config = {}) {
  const errors = [];
  if (!KYNTHARA_MODES.includes(String(config.mode ?? ''))) {
    errors.push(`mode must be one of: ${KYNTHARA_MODES.join(', ')}.`);
  }
  if (!Number.isFinite(Number(config.timeoutMs)) || Number(config.timeoutMs) < 1_000) {
    errors.push('timeoutMs must be a positive number of milliseconds.');
  }
  if (Number(config.maxPlanets) > HARD_LIMITS.maxPlanets || Number(config.maxPlanets) < 1) {
    errors.push(`maxPlanets must be between 1 and ${HARD_LIMITS.maxPlanets}.`);
  }
  if (Number(config.maxCycles) > HARD_LIMITS.maxCycles || Number(config.maxCycles) < 1) {
    errors.push(`maxCycles must be between 1 and ${HARD_LIMITS.maxCycles}.`);
  }
  if (Number(config.maxModelCalls) > HARD_LIMITS.maxModelCalls || Number(config.maxModelCalls) < 2) {
    errors.push(`maxModelCalls must be between 2 and ${HARD_LIMITS.maxModelCalls}.`);
  }
  if (Number(config.maxParallelModels) < 1 || Number(config.maxParallelModels) > HARD_LIMITS.maxParallelModels) {
    errors.push(`maxParallelModels must be between 1 and ${HARD_LIMITS.maxParallelModels}.`);
  }
  if (errors.length) throw new Error(`Invalid KYNTHARA configuration:\n- ${errors.join('\n- ')}`);
  return config;
}

/** Safe, secret-free summary for startup logs and /kynthara status. */
function describeKyntharaConfig(config = {}) {
  return {
    mode: config.mode,
    enabled: Boolean(config.enabled),
    timeoutMs: config.timeoutMs,
    maxPlanets: config.maxPlanets,
    maxCycles: config.maxCycles,
    maxModelCalls: config.maxModelCalls,
    maxPlanetModelCalls: config.planetModelCalls,
    maxParallelModels: config.maxParallelModels,
    primaryModel: config.primaryModel,
    roleModels: { ...(config.roleModels ?? {}) },
  };
}

module.exports = {
  DEFAULT_MAIN_MODEL,
  readKyntharaConfig,
  describeKyntharaConfig,
  validateKyntharaConfig,
};
