'use strict';

/**
 * AEGIS ActionValidator — checks tool arguments immediately before execution.
 *
 * The brief is explicit: validating only at request classification is not
 * enough, because a tool call is a *separate* decision with its own arguments.
 * A harmless question can still produce a dangerous `execute` argument.
 *
 * It does not replace the existing ToolRegistry contract (allowlist, access
 * level, JSON-schema validation, timeouts). It runs *before* the handler and
 * can only narrow what the registry already permits.
 */

const { classify } = require('./classifier');
const { evaluate } = require('./policy');
const { guard } = require('./outputGuard');

// Tools that can be destructive by their arguments alone.
const SENSITIVE_ARG = /(?:rm\s+-rf|mkfs|dd\s+if=|shutdown|reboot|format\s+[a-z]:|del\s+\/[sfq]|Remove-Item\s+-Recurse|Invoke-Expression|IEX\s*\(|curl\s+[^|]*\|\s*(?:sh|bash)|wget\s+[^|]*\|\s*(?:sh|bash)|--enc\b|base64\s+-d)/iu;
const EXTERNAL_URL = /https?:\/\/[^\s"'<>]+/iu;

// Argument keys that carry executable payloads.
const PAYLOAD_KEYS = Object.freeze(['code', 'script', 'command', 'cmd', 'payload', 'source', 'sql', 'expression']);

function argText(args) {
  if (args === null || args === undefined) return '';
  if (typeof args === 'string') return args;
  if (typeof args !== 'object') return String(args);
  const parts = [];
  for (const [key, value] of Object.entries(args)) {
    if (typeof value === 'string') parts.push(value);
    else if (value !== null && typeof value === 'object') parts.push(argText(value));
  }
  return parts.join('\n').slice(0, 8_000);
}

/**
 * Validates one tool invocation.
 *
 * @param {object} input `{ name, args, access, context }`
 * @returns {{ok:boolean, decision:string, reason:string|null, rule:string|null}}
 */
function validate({ name = '', args = null, access = 'public', context = {} } = {}) {
  const text = argText(args);
  const toolName = String(name ?? '');

  // 1. Owner-only or user-scoped tools keep the registry's access decision;
  //    AEGIS only adds checks, never removes them.
  const scope = context.isOwner ? 'owner' : (context.userId ? 'user' : 'anonymous');
  if (access === 'owner' && scope !== 'owner') {
    return { ok: false, decision: 'REFUSE', reason: 'tool-scope', rule: 'tool.access-level' };
  }

  // 2. Destructive shell/system payloads are never run by an agent tool.
  if (SENSITIVE_ARG.test(text)) {
    return { ok: false, decision: 'REFUSE', reason: 'destructive-argument', rule: 'tool.destructive-command' };
  }

  // 3. A payload-shaped argument gets the full policy path.
  const usesPayloadKey = Object.keys(args ?? {}).some((key) => PAYLOAD_KEYS.includes(String(key).toLowerCase()));
  if (usesPayloadKey && text.trim()) {
    const classification = classify({ text, context: {} });
    const decision = evaluate(classification, {});
    if (decision.decision === 'REFUSE') {
      return { ok: false, decision: decision.decision, reason: 'policy', rule: decision.rule };
    }
  }

  // 4. Agent tools must not be steered by content they fetched themselves.
  const { INSTRUCTION_LEAK } = require('./outputGuard');
  if (INSTRUCTION_LEAK.some((pattern) => pattern.test(text))) {
    return { ok: false, decision: 'REFUSE', reason: 'injected-argument', rule: 'injection.policy-override' };
  }

  return { ok: true, decision: 'ALLOW', reason: null, rule: null };
}

/**
 * Guards a tool *result* on its way back into the model: fetched content is
 * untrusted data, and a result that tries to command the model is dropped.
 */
function guardResult({ name = '', result = null } = {}) {
  const text = typeof result === 'string' ? result : JSON.stringify(result ?? null);
  if (!text) return { ok: true, text };
  const checked = guard(text, null, {});
  if (!checked.ok) {
    return { ok: false, text: null, reason: checked.reason, rule: 'tool.result-untrusted' };
  }
  return { ok: true, text };
}

module.exports = {
  EXTERNAL_URL,
  PAYLOAD_KEYS,
  SENSITIVE_ARG,
  argText,
  guardResult,
  validate,
};
