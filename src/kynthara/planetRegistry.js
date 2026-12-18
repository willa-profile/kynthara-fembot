'use strict';

/**
 * Planet Registry — declarative catalogue of KYNTHARA roles.
 *
 * A planet is an ephemeral worker definition, not a long-lived object:
 * the registry stores *descriptions* (role, charter, model, budget, orbit
 * slot), and the Lifecycle Manager creates an instance per request and
 * destroys it afterwards. Nothing here preserves state between requests.
 */

const { PLANET_ROLES, PLANET_ROLE_SET } = require('./constants');
const { ROLE_BUDGETS, ROLE_TASK_HINTS } = require('./plan');

const ROLE_META = Object.freeze({
  ANALYST: Object.freeze({
    label: 'Аналитик',
    temperature: 0.35,
    numPredict: 220,
    charter: 'Разбор задачи, условий, ограничений и вероятных ошибок.',
    requiredEntitlements: Object.freeze(['technical']),
  }),
  RESEARCHER: Object.freeze({
    label: 'Исследователь',
    temperature: 0.4,
    numPredict: 220,
    charter: 'Работа с предоставленными источниками; явная граница непокрытого.',
    requiredEntitlements: Object.freeze([]),
  }),
  CRITIC: Object.freeze({
    label: 'Критик',
    temperature: 0.25,
    numPredict: 200,
    charter: 'Независимая проверка выводов и поиск противоречий.',
    requiredEntitlements: Object.freeze([]),
  }),
  STRATEGIST: Object.freeze({
    label: 'Стратег',
    temperature: 0.45,
    numPredict: 240,
    charter: 'Исполнимый план с порядком, предпосылками и проверками.',
    requiredEntitlements: Object.freeze([]),
  }),
  SPECIALIST: Object.freeze({
    label: 'Специалист',
    temperature: 0.5,
    numPredict: 200,
    charter: 'Узкая часть, где остальные роли некомпетентны.',
    requiredEntitlements: Object.freeze([]),
  }),
});

const MODEL_NAME_PATTERN = /^[a-z0-9][a-z0-9._\-/:]{0,95}$/i;

class PlanetRegistry {
  /**
   * @param {object} options
   * @param {object} options.roleModels  role -> exact Ollama model name
   * @param {string} options.primaryModel fallback model for every role
   */
  constructor({ roleModels = {}, primaryModel = 'qwen3.5:4b' } = {}) {
    this.primaryModel = this.validModel(primaryModel) ?? 'qwen3.5:4b';
    this.baseRoles = new Map();
    this.roles = new Map();
    for (const role of PLANET_ROLES) {
      const meta = ROLE_META[role];
      const configured = this.validModel(roleModels[role]);
      const entry = Object.freeze({
        role,
        label: meta.label,
        charter: meta.charter,
        temperature: meta.temperature,
        numPredict: meta.numPredict,
        requiredEntitlements: meta.requiredEntitlements,
        perRequestBudget: ROLE_BUDGETS[role] ?? 1,
        taskHint: ROLE_TASK_HINTS[role] ?? '',
        model: configured ?? this.primaryModel,
        modelSource: configured ? 'configured' : 'primary',
      });
      this.baseRoles.set(role, entry);
      this.roles.set(role, entry);
    }
  }

  validModel(value) {
    const model = String(value ?? '').trim();
    return MODEL_NAME_PATTERN.test(model) ? model : null;
  }

  has(role) {
    return this.roles.has(String(role ?? '').toUpperCase());
  }

  get(role) {
    return this.roles.get(String(role ?? '').toUpperCase()) ?? null;
  }

  /** Every known role description, in fixed order. */
  list() {
    return [...this.roles.values()].map((entry) => ({ ...entry, requiredEntitlements: [...entry.requiredEntitlements] }));
  }

  /**
   * Roles that may be spawned for this request right now.
   * Entitlements come from the existing capability detection, not from the
   * planner model: a topic without code cannot summon ANALYST.
   */
  available({ entitlements = {}, remaining = null } = {}) {
    const result = [];
    for (const entry of this.roles.values()) {
      if (!entry.model) continue;
      if (!entry.requiredEntitlements.every((key) => Boolean(entitlements?.[key]))) continue;
      if (remaining && (Number(remaining[entry.role]) || 0) <= 0) continue;
      result.push(entry.role);
    }
    return result;
  }

  /** Roles whose model exists locally, ignoring topic entitlements. */
  modelAvailableRoles() {
    return [...this.roles.values()].filter((entry) => Boolean(entry.model)).map((entry) => entry.role);
  }

  /**
   * Computes a filtered role map against the locally installed Ollama list
   * without mutating the registry's original configured definitions (`baseRoles`).
   * Re-running with a different installed set always evaluates against the
   * original role definitions rather than a previously degraded state.
   */
  filterByInstalled(installed = []) {
    const names = new Set((Array.isArray(installed) ? installed : []).map((name) => String(name).toLowerCase()));
    const has = (model) => names.has(String(model).toLowerCase());
    const primaryInstalled = has(this.primaryModel);
    const fallbacks = [];
    const nextRoles = new Map();
    for (const [role, entry] of this.baseRoles) {
      if (has(entry.model)) {
        nextRoles.set(role, entry);
        continue;
      }
      fallbacks.push({ role, from: entry.model, to: primaryInstalled ? this.primaryModel : null });
      nextRoles.set(role, Object.freeze({
        ...entry,
        model: primaryInstalled ? this.primaryModel : null,
        modelSource: primaryInstalled ? 'primary-fallback' : 'unavailable',
      }));
    }
    this.roles = nextRoles;
    return fallbacks;
  }

  /**
   * Returns a new derived PlanetRegistry filtered for `installed` without
   * mutating this registry instance.
   */
  withInstalled(installed = []) {
    const roleModels = {};
    for (const [role, entry] of this.baseRoles) {
      if (entry.modelSource === 'configured') roleModels[role] = entry.model;
    }
    const copy = new PlanetRegistry({ roleModels, primaryModel: this.primaryModel });
    const fallbacks = copy.filterByInstalled(installed);
    return { registry: copy, fallbacks };
  }

  isRoleAvailableForModel(role) {
    return Boolean(this.get(role)?.model);
  }
}

module.exports = { MODEL_NAME_PATTERN, PlanetRegistry, ROLE_META };
