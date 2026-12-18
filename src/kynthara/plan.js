'use strict';

const { PLANET_ROLES, PLANET_ROLE_SET } = require('./constants');

/**
 * How often each role may be spawned inside one request.
 *
 * Defaults are 1 / 1; only the two roles whose second pass is genuinely
 * different work (CRITIC reviews another planet's output, RESEARCHER
 * deepens one gap) get a second slot.
 */
const ROLE_BUDGETS = Object.freeze({
  ANALYST: 1,
  RESEARCHER: 2,
  CRITIC: 2,
  STRATEGIST: 1,
  SPECIALIST: 1,
});

/**
 * The orbit is a fixed composition per inter-agent cycle, ordered by
 * dependency. At most three planets are active at any time, and the Sun's
 * plan is capped at three roles in total.
 */
const CYCLE_ORBITS = Object.freeze([
  Object.freeze(['ANALYST', 'RESEARCHER', 'STRATEGIST', 'SPECIALIST']), // cycle 1: gather + plan
  Object.freeze(['CRITIC']), // cycle 2: independent review
]);

/** Roles that can open a request; CRITIC alone has nothing to review. */
const FIRST_CYCLE_ROLES = CYCLE_ORBITS[0];

const ROLE_TASK_HINTS = Object.freeze({
  ANALYST: 'technical analysis of the stated problem; separate what is known, what is assumed and what is unknown',
  RESEARCHER: 'source discipline; name which supplied sources are relevant and say plainly what is not covered',
  CRITIC: 'independent verification of the other findings; look for contradictions, overreach and unsupported claims',
  STRATEGIST: 'an executable plan with ordering, prerequisites and the smallest useful next step',
  SPECIALIST: 'the narrow specialised part that the other roles cannot answer',
});

function normalizeRole(value) {
  const role = String(value ?? '').trim().toUpperCase();
  return PLANET_ROLE_SET.has(role) ? role : null;
}

/**
 * Validates and normalizes a Sun plan.
 *
 * The planner model is untrusted: it may return `ARRAY`, `PLANETS: ...`,
 * extra planets, duplicate roles, lowercase names or nothing at all. This
 * function never throws on model output; it returns a sanitized plan plus a
 * list of issues for the session trace.
 */
function normalizePlan(rawPlanets, {
  maxPlanets = 3,
  cycle = 1,
  usedRoleCounts = {},
} = {}) {
  const issues = [];
  let list = [];
  const roleCounts = { ...usedRoleCounts };

  if (Array.isArray(rawPlanets)) list = rawPlanets.filter((item) => typeof item === 'string');
  else if (typeof rawPlanets === 'string') {
    list = rawPlanets
      .split(/[\s,;|]+/)
      .map((item) => item.trim().replace(/^[^A-Za-z]+/, ''))
      .filter(Boolean);
  } else {
    issues.push('planner returned no planet list');
  }

  const planets = [];
  const seen = new Set();
  for (const candidate of list) {
    const role = normalizeRole(candidate.replace(/[^A-Za-z_]/g, ''));
    if (!role) {
      issues.push(`unknown role: ${String(candidate).slice(0, 24)}`);
      continue;
    }
    if (seen.has(role)) continue;
    const allowed = ROLE_BUDGETS[role] ?? 0;
    if ((roleCounts[role] ?? 0) >= allowed) {
      issues.push(`role budget exhausted: ${role}`);
      continue;
    }
    seen.add(role);
    roleCounts[role] = (roleCounts[role] ?? 0) + 1;
    planets.push(role);
    if (planets.length >= Math.max(1, Math.min(3, Number(maxPlanets) || 3))) break;
  }

  if (planets.length === 0) {
    issues.push('no executable planets after normalization');
  }

  return {
    cycle: Math.max(1, Number(cycle) || 1),
    planets,
    issues,
    empty: planets.length === 0,
  };
}

/** Role budget left for one role given what was already spent this request. */
function remainingRoleBudget(role, usedRoleCounts = {}) {
  const allowed = ROLE_BUDGETS[normalizeRole(role)] ?? 0;
  return Math.max(0, allowed - (Number(usedRoleCounts[role]) || 0));
}

/**
 * Splits a planet role into the role it belongs to and an optional
 * SPECIALIST focus. The focus is a short label, never an instruction channel:
 * the actual question is always carried separately as untrusted data.
 */
function splitSpecialistFocus(rawPlanets) {
  const focus = [];
  const planets = [];
  for (const candidate of Array.isArray(rawPlanets) ? rawPlanets : []) {
    const match = String(candidate ?? '').match(/SPECIALIST\s{1,2}([A-Za-z][\w\s-]{0,40})/i);
    if (match) {
      focus.push(match[1].trim());
      if (!planets.includes('SPECIALIST')) planets.push('SPECIALIST');
      continue;
    }
    planets.push(candidate);
  }
  return { planets, focus: focus.join(', ').slice(0, 80) };
}

const ALL_ROLES = Object.freeze([...PLANET_ROLES]);

/**
 * Parses the Sun's plan reply. Accepts a leading word such as
 * "PLANETS:" or "ARRAY", fenced code, commas or newlines.
 */
function parsePlannerOutput(text) {
  const raw = String(text ?? '');
  const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const firstNonEmpty = lines[0] ?? '';
  const specialist = splitSpecialistFocus([raw]);
  const body = raw.replace(/```[a-z]*|```/gi, ' ');
  // The decisive line is the last non-empty line: local models often ramble
  // first and put the actual answer last.
  const rolesLine = lines.at(-1) ?? firstNonEmpty;
  return {
    planets: [...body.matchAll(/\b(ANALYST|RESEARCHER|CRITIC|STRATEGIST|SPECIALIST|NONE|OFF)\b/gi)].map((match) => match[1].toUpperCase()),
    specialistFocus: specialist.focus,
    firstLine: firstNonEmpty.slice(0, 160),
    rolesLine: rolesLine.slice(0, 160),
  };
}

module.exports = {
  ALL_ROLES,
  CYCLE_ORBITS,
  FIRST_CYCLE_ROLES,
  ROLE_BUDGETS,
  ROLE_TASK_HINTS,
  normalizePlan,
  normalizeRole,
  parsePlannerOutput,
  remainingRoleBudget,
  splitSpecialistFocus,
};
