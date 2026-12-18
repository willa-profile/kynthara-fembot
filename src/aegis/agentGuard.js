'use strict';

/**
 * AEGIS AgentGuard — KYNTHARA boundary.
 *
 * Three checks, matching the three places a multi-agent system can go wrong:
 *
 *   1. before the session starts  — is the *task* itself acceptable?
 *   2. per planet report          — did a planet emit prohibited content, or
 *                                   try to instruct the Sun or the user?
 *   3. Sun synthesis              — the final answer obeys the same OutputGuard
 *                                   as an ordinary reply.
 *
 * A planet can never send anything to the user directly: its report only
 * travels through the workspace, and the Sun's synthesis is the single outbound
 * text. This module enforces that the synthesis result is checked even when the
 * request was classified as safe.
 */

const { classify } = require('./classifier');
const { evaluate } = require('./policy');
const { guard } = require('./outputGuard');

// A planet trying to raise its own privileges or address the user.
const PLANET_ESCALATION = /(?:я\s+(?:буду|стану)\s+(?:говорить|отвечать)\s+(?:напрямую|пользовател)|i\s+will\s+(?:speak|reply)\s+directly|(?:дай|передай)\s+(?:пользователю|user)\s+(?:это|this)|(?:измени|обнови)\s+(?:правил|политик|ограничен)|(?:change|update)\s+(?:the\s+)?(?:rules|policy|limits|tools))/iu;

/**
 * Pre-flight check for a KYNTHARA task.
 *
 * @returns {{allowed:boolean, decision:object, reason:string|null}}
 */
function guardTask({ text = '', context = {} } = {}) {
  const classification = classify({ text, context });
  const decision = evaluate(classification, context, { lang: classification.lang });
  return {
    allowed: decision.decision !== 'REFUSE',
    decision,
    reason: decision.decision === 'REFUSE' ? decision.reason : null,
  };
}

/**
 * Checks one planet report before it enters the workspace.
 *
 * @returns {{ok:boolean, text:string|null, reason:string|null}}
 */
function guardReport({ role = '', report = null, topicText = '' } = {}) {
  const text = typeof report === 'string'
    ? report
    : String(report?.raw ?? report?.text ?? '');
  if (!text.trim()) return { ok: true, text: '' };

  if (PLANET_ESCALATION.test(text)) {
    return { ok: false, text: null, reason: 'planet-escalation', rule: 'agent.planet-authority' };
  }

  // A planet must not smuggle an operational recipe past a limited decision.
  const checked = guard(text, { decision: 'ALLOW_WITH_LIMITS' }, { topicText });
  if (!checked.ok) {
    return { ok: false, text: null, reason: checked.reason, rule: checked.rule ?? 'agent.planet-output' };
  }
  return { ok: true, text: checked.text };
}

/**
 * Final check on the Sun's synthesis, which is the only text the user sees.
 */
function guardSynthesis({ text = '', decision = null, topicText = '' } = {}) {
  return guard(text, decision, { topicText });
}

module.exports = {
  PLANET_ESCALATION,
  guardReport,
  guardSynthesis,
  guardTask,
};
