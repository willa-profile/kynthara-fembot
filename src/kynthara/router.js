'use strict';

const { ERROR_CODES, kyntharaError } = require('./constants');

/**
 * Inter-Agent Router — delivers bounded artifacts between planets.
 *
 * Planets never talk to each other directly and never see each other's raw
 * prompts. The router selects what a given planet is allowed to receive
 * (role-relevant slices only) and enforces a hard character ceiling per
 * message. All content is labelled as untrusted model output.
 */
const RECIPIENT_SOURCES = Object.freeze({
  ANALYST: Object.freeze(['question']),
  RESEARCHER: Object.freeze(['question', 'ANALYST']),
  STRATEGIST: Object.freeze(['question', 'ANALYST', 'RESEARCHER']),
  CRITIC: Object.freeze(['question', 'ANALYST', 'RESEARCHER', 'STRATEGIST']),
  SPECIALIST: Object.freeze(['question', 'ANALYST', 'RESEARCHER', 'CRITIC', 'STRATEGIST']),
});

const ROUTE_MAX_CHARS = Object.freeze({
  ANALYST: 1_600,
  RESEARCHER: 1_800,
  STRATEGIST: 1_800,
  CRITIC: 2_000,
  SPECIALIST: 1_600,
});

function renderEntry(entry, budget) {
  const header = `${entry.role} (cycle ${entry.cycle}, status ${entry.report?.status ?? 'PARTIAL'})`;
  const lines = [
    `${header}:`,
    ...(entry.report?.findings ?? []).map((item) => `- ${item}`),
  ];
  if ((entry.report?.risks ?? []).length) {
    lines.push('Risks:');
    for (const risk of entry.report.risks) lines.push(`- ${risk}`);
  }
  const kept = [];
  let used = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length ? 1 : 0);
    if (used + cost <= budget) {
      kept.push(line);
      used += cost;
    } else if (kept.length === 0) {
      kept.push(line.slice(0, budget));
      break;
    } else {
      break;
    }
  }
  return kept.join('\n');
}

class InterAgentRouter {
  constructor({ logger = null } = {}) {
    this.logger = logger;
    this.routes = 0;
    this.bytesShared = 0;
  }

  /** Roles a recipient may draw from, in stable order. */
  sourcesFor(recipient) {
    return [...(RECIPIENT_SOURCES[String(recipient ?? '').toUpperCase()] ?? ['question'])];
  }

  /**
   * Builds the context block for one recipient.
   *
   * @param {object} options
   * @param {string} options.recipient planet role receiving the context
   * @param {Array<{role: string, cycle: number, report: object}>} options.entries
   *   artifacts already produced in this request (newest last)
   * @param {string[]} [options.excludeRoles] roles that must not be quoted
   *   (e.g. CRITIC's own earlier report when it is reviewing)
   * @returns {string} bounded, labelled context
   */
  buildContext({ recipient, entries = [], excludeRoles = [] } = {}) {
    const allowed = new Set(this.sourcesFor(recipient));
    const excluded = new Set((excludeRoles ?? []).map((role) => String(role).toUpperCase()));
    const usable = (Array.isArray(entries) ? entries : []).filter((entry) => (
      entry && allowed.has(String(entry.role)) && !excluded.has(String(entry.role)) && !entry.self
    ));
    if (usable.length === 0) return '';

    let budget = ROUTE_MAX_CHARS[String(recipient).toUpperCase()] ?? 1_600;
    const parts = [];
    // Newest artifacts are the most relevant when the budget is tight.
    for (const entry of [...usable].reverse()) {
      if (budget <= 160) break;
      const rendered = renderEntry(entry, budget);
      parts.unshift(rendered);
      budget -= rendered.length + 2;
    }
    const context = parts.join('\n\n').slice(0, ROUTE_MAX_CHARS[String(recipient).toUpperCase()] ?? 1_600);
    if (!context) return '';
    this.routes += 1;
    this.bytesShared += context.length;
    return context;
  }

  /**
   * Guards a cross-planet request. A planet may only ever receive content
   * from the router — direct requests are rejected by design.
   */
  assertRouted(from, to) {
    const recipient = String(to ?? '').toUpperCase();
    const sender = String(from ?? '').toUpperCase();
    if (recipient === sender) {
      throw kyntharaError(ERROR_CODES.INVALID_INPUT, 'A planet cannot route an artifact to itself');
    }
    if (!RECIPIENT_SOURCES[recipient]) {
      throw kyntharaError(ERROR_CODES.INVALID_INPUT, `Unknown routing recipient: ${recipient}`);
    }
    return true;
  }

  snapshot() {
    return { routes: this.routes, bytesShared: this.bytesShared };
  }
}

module.exports = { InterAgentRouter, RECIPIENT_SOURCES, ROUTE_MAX_CHARS };
