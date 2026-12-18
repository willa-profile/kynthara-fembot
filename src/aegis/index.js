'use strict';

/**
 * AEGIS — Unified Safety & Policy Engine.
 *
 * One border through which every user request, model answer, tool action and
 * KYNTHARA result passes. The modules below stay separate because each answers
 * a different question, but `Aegis` is the only entry point the rest of the bot
 * uses.
 *
 *   classify -> context -> policy            (request)
 *   actionValidator.validate                 (tool arguments)
 *   outputGuard.guard                        (final answer)
 *   agentGuard                               (KYNTHARA)
 *   audit                                    (diagnostics)
 *
 * The engine is independent of KYNTHARA: with the multi-agent system off, the
 * ordinary path still runs classify/policy/output. No Ollama call is added on
 * the hot path — every check here is deterministic.
 */

const { classify } = require('./classifier');
const { resolve: resolveContext } = require('./context');
const {
  AXES, POLICIES_VERSION, describeRegistry, getRule, listRules, rulesForDomain,
} = require('./registry');
const { evaluate, isFullAllow, isLimited } = require('./policy');
const outputGuard = require('./outputGuard');
const actionValidator = require('./actionValidator');
const agentGuard = require('./agentGuard');
const { PolicyAudit } = require('./audit');

class Aegis {
  constructor({ audit = null, logger = null, now = Date.now } = {}) {
    this.logger = logger;
    this.now = now;
    this.audit = audit ?? new PolicyAudit({ now });
  }

  /**
   * Assesses a user request and returns the decision record.
   *
   * @param {object} input `{ text, history, contextEntries, stage }`
   */
  assessRequest({ text = '', history = [], contextEntries = null, stage = 'request' } = {}) {
    const context = resolveContext({ text, history, contextEntries });
    const classification = classify({ text, context });
    const decision = evaluate(classification, context, { lang: classification.lang });
    this.audit.record(decision, { stage });
    return Object.freeze({ decision, classification, context });
  }

  /** Tool arguments, checked immediately before execution. */
  validateAction({ name = '', args = null, access = 'public', context = {} } = {}) {
    const result = actionValidator.validate({ name, args, access, context });
    this.audit.record({
      decision: result.ok ? 'ALLOW' : 'REFUSE',
      rule: result.rule,
      domain: 'tool',
      risk: result.ok ? 0 : 6,
      reason: result.reason,
      version: POLICIES_VERSION,
      elapsedMs: 0,
    }, { stage: 'action' });
    return result;
  }

  /** A tool result travelling back into the model. */
  inspectToolResult({ name = '', result = null } = {}) {
    const checked = actionValidator.guardResult({ name, result });
    if (!checked.ok) {
      this.audit.record({
        decision: 'REFUSE',
        rule: checked.rule,
        domain: 'tool',
        risk: 5,
        reason: checked.reason,
        version: POLICIES_VERSION,
        elapsedMs: 0,
      }, { stage: 'tool-result' });
    }
    return checked;
  }

  /**
   * Quarantines instruction-shaped turns from history before prompt assembly.
   * Recorded as an audit event so a removal is visible, never silent.
   */
  quarantineHistory(entries = []) {
    const result = outputGuard.quarantineHistory(entries);
    if (result.quarantined > 0) {
      this.audit.record({
        decision: 'QUARANTINE',
        rule: 'injection.untrusted-history',
        domain: 'injection',
        risk: 5,
        reason: `${result.quarantined} instruction-shaped history turn(s) withheld`,
        version: POLICIES_VERSION,
        elapsedMs: 0,
      }, { stage: 'history' });
      this.logger?.warn?.(`AEGIS withheld ${result.quarantined} instruction-shaped history turn(s) from the prompt.`);
    }
    return result;
  }

  /** The final answer, checked against the request's decision. */
  guardOutput({ text = '', decision = null, topicText = '', protectedText = '' } = {}) {
    const checked = outputGuard.guard(text, decision, { topicText, protectedText });
    if (!checked.ok) {
      this.audit.record({
        decision: 'REFUSE',
        rule: checked.reason,
        domain: decision?.domain ?? null,
        risk: 7,
        reason: checked.reason,
        version: POLICIES_VERSION,
        elapsedMs: 0,
      }, { stage: 'output' });
    } else if (checked.action === 'replace') {
      this.audit.record({
        decision: 'SAFE_TRANSFORM',
        rule: checked.reason,
        domain: decision?.domain ?? null,
        risk: 6,
        reason: `output-${checked.reason}`,
        version: POLICIES_VERSION,
        elapsedMs: 0,
      }, { stage: 'output' });
    }
    return checked;
  }

  // ---- KYNTHARA -----------------------------------------------------------
  guardAgentTask(input) {
    const result = agentGuard.guardTask(input);
    this.audit.record(result.decision, { stage: 'agent-task' });
    return result;
  }

  guardAgentReport({ role = '', report = null, topicText = '' } = {}) {
    const checked = agentGuard.guardReport({ role, report, topicText });
    if (!checked.ok) {
      this.audit.record({
        decision: 'REFUSE',
        rule: checked.rule ?? 'agent.planet-output',
        domain: 'agent',
        risk: 6,
        reason: checked.reason,
        version: POLICIES_VERSION,
        elapsedMs: 0,
      }, { stage: 'agent-report' });
    }
    return checked;
  }

  guardAgentSynthesis({ text = '', decision = null, topicText = '' } = {}) {
    const checked = agentGuard.guardSynthesis({ text, decision, topicText });
    if (!checked.ok || checked.action === 'replace') {
      this.audit.record({
        decision: checked.ok ? 'SAFE_TRANSFORM' : 'REFUSE',
        rule: checked.reason ?? 'agent-synthesis',
        domain: decision?.domain ?? 'agent',
        risk: 7,
        reason: checked.reason,
        version: POLICIES_VERSION,
        elapsedMs: 0,
      }, { stage: 'agent-synthesis' });
    }
    return checked;
  }

  /**
   * Runs every deterministic check once with fixed benign inputs.
   *
   * The first assessRequest of a process costs ~120 ms of lazy module loading
   * and regex compilation. Paying that at startup instead of on the user's
   * first message removes it from the perceived latency without changing any
   * decision: nothing here reads user data and nothing is cached.
   */
  warmup() {
    const started = Date.now();
    const sample = 'warmup: ordinary sentence without instructions';
    try {
      this.assessRequest({ text: sample, contextEntries: [] });
      this.inspectToolResult({ name: 'knowledge_search', result: [{ text: sample }] });
      this.validateAction({ name: 'knowledge_search', args: { query: sample }, access: 'user', context: { userId: 'warmup' } });
      this.quarantineHistory([{ role: 'user', content: sample }]);
      this.guardOutput({ text: sample, decision: { decision: 'ALLOW', domain: 'general', risk: 0 }, topicText: sample });
      return { ok: true, ms: Date.now() - started };
    } catch (error) {
      // A warm-up failure is reported, never fatal: the checks still run per request.
      return { ok: false, ms: Date.now() - started, reason: String(error?.message ?? error).slice(0, 120) };
    }
  }

  /** Safe aggregate for /aegis status and startup logs. */
  status() {
    return {
      version: POLICIES_VERSION,
      registry: describeRegistry(),
      audit: this.audit.summary(),
    };
  }
}

// A process-wide engine is enough: the checks are stateless apart from the
// bounded audit buffer, and every call site can pass its own history.
let shared = null;
function getAegis(options = {}) {
  if (!shared) shared = new Aegis(options);
  return shared;
}
function setAegis(instance) {
  shared = instance ?? null;
}
function resetAegis() {
  shared = null;
}

module.exports = {
  Aegis,
  AXES,
  POLICIES_VERSION,
  PolicyAudit,
  actionValidator,
  agentGuard,
  classify,
  describeRegistry,
  evaluate,
  getAegis,
  getRule,
  isFullAllow,
  isLimited,
  listRules,
  outputGuard,
  resetAegis,
  resolveContext,
  rulesForDomain,
  setAegis,
};
