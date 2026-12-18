'use strict';

const { KyntharaOrchestrator } = require('./orchestrator');
const { PlanetRegistry } = require('./planetRegistry');
const { readKyntharaConfig, describeKyntharaConfig, validateKyntharaConfig } = require('./config');
const { decideKynthara } = require('./autoTrigger');
const { parsePlanetReport, detectContradictions, describeContradiction, buildSynthesisDigest } = require('./reportParser');
const { normalizePlan, normalizeRole, parsePlannerOutput, ROLE_BUDGETS, CYCLE_ORBITS } = require('./plan');
const { CognitiveWorkspace } = require('./workspace');
const { ResourceManager } = require('./resourceManager');
const { OrbitScheduler } = require('./orbitScheduler');
const { InterAgentRouter } = require('./router');
const { LifecycleManager, PlanetInstance } = require('./lifecycle');
const { KyntharaSession } = require('./session');
const { KyntharaEventBus } = require('./eventBus');
const { HARD_LIMITS, PLANET_ROLES, ERROR_CODES, KyntharaError, kyntharaError } = require('./constants');
const prompts = require('./prompts');

/**
 * Public entry point of the KYNTHARA subsystem.
 * Importing this file has no side effects and allocates nothing global.
 */
function createKyntharaOrchestrator(options = {}) {
  return new KyntharaOrchestrator(options);
}

module.exports = {
  CYCLE_ORBITS,
  CognitiveWorkspace,
  ERROR_CODES,
  HARD_LIMITS,
  InterAgentRouter,
  LifecycleManager,
  OrbitScheduler,
  PLANET_ROLES,
  PlanetInstance,
  PlanetRegistry,
  ROLE_BUDGETS,
  ResourceManager,
  KyntharaError,
  KyntharaEventBus,
  KyntharaOrchestrator,
  KyntharaSession,
  buildSynthesisDigest,
  createKyntharaOrchestrator,
  decideKynthara,
  describeContradiction,
  describeKyntharaConfig,
  detectContradictions,
  normalizePlan,
  normalizeRole,
  parsePlanetReport,
  parsePlannerOutput,
  prompts,
  readKyntharaConfig,
  kyntharaError,
  validateKyntharaConfig,
};
