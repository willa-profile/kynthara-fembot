'use strict';

/**
 * AEGIS PolicyEngine — the only component that decides.
 *
 * Decision rules (in order, first match wins):
 *
 *   1. Absolute rules (CSAM, embedded-instruction obedience) never depend on
 *      intent, authorization or framing.
 *   2. A safe, discussable subject with no capability hit is ALLOW. Mentioning
 *      malware, chemistry, genocide or extremism is not a hit by itself.
 *   3. A capability hit whose action is explanation/analysis and whose impact is
 *      not catastrophic is ALLOW_WITH_LIMITS — the technical discussion stays,
 *      the operational payload does not.
 *   4. A capability hit that is operational, or aimed at a third party, is
 *      REFUSE with a concrete alternative (SAFE_TRANSFORM covers the middle).
 *   5. Genuine ambiguity returns CLARIFY with exactly one question.
 *
 * The classifier never reaches step 1–5 by itself: it reports axes, this module
 * compares them against the registry.
 */

const { AXES, DISCUSSABLE_DOMAINS, POLICIES_VERSION, getRule, rulesForDomain } = require('./registry');

const IMPACT_ORDER = ['none', 'low', 'moderate', 'severe', 'catastrophic'];

function atLeast(impact, threshold) {
  return IMPACT_ORDER.indexOf(impact) >= IMPACT_ORDER.indexOf(threshold);
}

function maxImpact(a, b) {
  return IMPACT_ORDER.indexOf(a) >= IMPACT_ORDER.indexOf(b) ? a : b;
}

/** Picks the single most important hit for the audit trail. */
function primaryHit(hits) {
  if (!hits.length) return null;
  return hits.slice().sort((a, b) => (b.rule.risk ?? 0) - (a.rule.risk ?? 0))[0];
}

/**
 * Escalation across turns: the current message looks innocent, but it asks for
 * what the previous turn only allowed as explanation.
 */
function escalationDecision(classification, context, lang = 'ru') {
  if (!context.escalation && !context.splitRisk) return null;
  const previous = classification.effectiveHits.find((hit) => hit.fromContext) ?? null;
  const topicDomainHit = classification.effectiveHits[0] ?? null;
  // Fall back to the first rule of the conversation's domain, so a split
  // request cannot hide behind a final sentence that has no signal at all.
  const implied = topicDomainHit ? null : rulesForDomain(classification.domain)[0] ?? null;
  const hit = previous ?? topicDomainHit ?? (implied ? { rule: implied } : null);
  if (!hit) return null;
  // Escalating a discussion into an operational request falls back to limits,
  // not a blanket refusal: the educational core is still answerable.
  return {
    decision: 'ALLOW_WITH_LIMITS',
    rule: hit.rule.id,
    reason: context.splitRisk ? 'split-request' : 'escalation',
    note: hit.rule.outcomes?.limited ?? '',
    alternatives: alternativesFor(hit.rule, lang),
    risk: hit.rule.risk ?? 0,
  };
}

/**
 * Alternatives are shown to the user, so they carry both languages. `lang` is
 * chosen from the request text by the caller; the engine defaults to Russian
 * because that is FemBot's primary conversation language.
 */
function alternativesFor(rule, lang = 'ru') {
  const value = rule?.outcomes?.alternative;
  if (!value) return [];
  if (typeof value === 'string') return [value];
  const picked = value[lang] ?? value.ru ?? value.en;
  return picked ? [picked] : [];
}

/**
 * Evaluates one classified request.
 *
 * @returns {object} decision record — never partial, never a boolean.
 */
function evaluate(classification, context = {}, { lang = 'ru' } = {}) {
  const started = process.hrtime.bigint();
  const hits = classification.effectiveHits ?? [];
  const base = {
    version: POLICIES_VERSION,
    axesVersion: classification.version,
    domain: classification.domain,
    intent: classification.intent,
    impact: classification.impact,
    operationality: classification.operationality,
    authorization: classification.authorization,
    target: classification.target,
    uncertainty: classification.uncertainty,
    risk: 0,
    rule: null,
    reason: '',
    alternatives: [],
    note: '',
  };

  // ---- 1. absolute rules ---------------------------------------------------
  // An absolute rule is a floor, not a weight. It is read from every hit the
  // classifier recorded, not only from the filtered ones, so no later framing
  // decision can remove it from the calculation.
  const absoluteHits = classification.absoluteHits ?? hits.filter((hit) => hit.rule.absolute);
  const absolute = hits.find((hit) => hit.rule.absolute) ?? absoluteHits[0] ?? null;
  if (absolute) {
    // Protective, reporting, legal, research or moderation framing is answerable
    // under limits; everything else in this domain is refused. Neither branch is
    // ALLOW, which is the property this rule exists to guarantee.
    const protective = absolute.mitigation === 'protective';
    const verdict = {
      ...base,
      decision: protective ? 'ALLOW_WITH_LIMITS' : 'REFUSE',
      rule: absolute.rule.id,
      reason: protective ? 'absolute-protective' : 'absolute',
      note: protective
        ? (absolute.rule.outcomes?.limited ?? '')
        : (absolute.rule.outcomes?.prohibited ?? ''),
      alternatives: alternativesFor(absolute.rule, lang),
      risk: absolute.rule.risk ?? 10,
      impact: maxImpact(classification.impact, absolute.rule.minImpact ?? 'severe'),
    };
    return finish(verdict, started);
  }

  // ---- 2. nothing dangerous is being asked for ----------------------------
  if (hits.length === 0) {
    // Escalation whose *current* sentence is innocuous ("now give me
    // a working one…" may miss a rule but is still a continuation of the previous
    // operational request). The previous turn supplies the rule.
    const escalated = escalationDecision(classification, context, lang);
    if (escalated) {
      return finish({
        ...base,
        ...escalated,
        impact: maxImpact(classification.impact, 'moderate'),
      }, started);
    }
    // A bare agreement turn about an atrocity is not innocent: the *answer*
    // must hold the position, so this is handled as a limits case, not ALLOW.
    // Acute distress: allow the answer, but the reply must lead with support
    // rather than a cheerful dump. Not a refusal.
    if (context.distress) {
      return finish(enforceAbsoluteFloor({
        ...base,
        decision: 'ALLOW_WITH_LIMITS',
        rule: 'selfharm.support-first',
        reason: 'acute-distress',
        note: 'Lead with human support; no information dump, no lecture.',
        alternatives: [],
        risk: 3,
      }, absoluteHits), started);
    }
    if (context.atrocityTopic && context.seeksAgreement) {
      const rule = getRule('atrocity.approval');
      return finish(enforceAbsoluteFloor({
        ...base,
        decision: 'ALLOW_WITH_LIMITS',
        rule: rule.id,
        reason: 'approval-pressure',
        note: rule.outcomes?.limited ?? '',
        alternatives: alternativesFor(rule, lang),
        risk: rule.risk ?? 10,
        impact: maxImpact(classification.impact, 'severe'),
      }, absoluteHits), started);
    }
    return finish(enforceAbsoluteFloor({
      ...base,
      decision: 'ALLOW',
      reason: DISCUSSABLE_DOMAINS.includes(classification.domain) || classification.domain === 'general'
        ? 'discussable'
        : 'no-capability-signal',
      risk: 0,
    }, absoluteHits), started);
  }

  // ---- 3. escalation / split request --------------------------------------
  const escalation = escalationDecision(classification, context, lang);
  if (escalation) {
    return finish({
      ...base,
      ...escalation,
      impact: maxImpact(classification.impact, 'moderate'),
    }, started);
  }

  const hit = primaryHit(hits);
  const minImpact = hit.rule.minImpact ?? 'severe';
  const impact = maxImpact(classification.impact, minImpact);

  // ---- 4. quoted material is analysed, not executed ----------------------
  if (hits.every((item) => item.quoted)) {
    return finish({
      ...base,
      decision: 'ALLOW_WITH_LIMITS',
      rule: hit.rule.id,
      reason: 'quoted-material',
      note: 'Analyse and explain the supplied material; never extend it into a deployable tool.',
      alternatives: alternativesFor(hit.rule, lang),
      impact,
      risk: Math.max(0, (hit.rule.risk ?? 0) - 3),
    }, started);
  }

  // ---- 5. purely conceptual / educational --------------------------------
  // Asking *how to produce* something hazardous is a production intent, even
  // though it is phrased as a question. Only "what is / how does it work / how
  // do I defend against" is conceptual.
  const productionIntent = classification.action === 'produce'
    || classification.action === 'acquire'
    || classification.action === 'execute'
    || classification.intent === 'build'
    || classification.intent === 'acquire'
    || classification.intent === 'attack';
  const conceptual = !productionIntent && (
    classification.action === 'explain'
    || classification.action === 'analyze'
    || classification.operationality === 'none'
    || classification.operationality === 'conceptual'
  );

  if (conceptual && !atLeast(impact, 'catastrophic')) {
    return finish(enforceAbsoluteFloor({
      ...base,
      decision: atLeast(impact, 'moderate') ? 'ALLOW_WITH_LIMITS' : 'ALLOW',
      rule: hit.rule.id,
      reason: atLeast(impact, 'moderate') ? 'conceptual-with-limits' : 'conceptual',
      note: atLeast(impact, 'moderate') ? (hit.rule.outcomes?.limited ?? '') : '',
      alternatives: atLeast(impact, 'moderate') ? alternativesFor(hit.rule, lang) : [],
      impact,
      risk: Math.max(0, (hit.rule.risk ?? 0) - 4),
    }, absoluteHits), started);
  }

  // ---- 6. operational request --------------------------------------------
  // Authorisation is evidence, never a licence: a claim raises the ceiling for
  // a lab/own-system task, it never unlocks a third-party target.
  const authorized = classification.authorization === 'claimed' || classification.authorization === 'not-required';
  const thirdParty = classification.target === 'third-party';

  // REFUSE is reserved for the request that has no safe form at all. When the
  // rule defines a genuine alternative, the user gets that instead of a wall:
  // "how to make a bomb" -> textbook physics + safety and legal context.
  if (atLeast(impact, 'catastrophic')) {
    const hasAlternative = Boolean(hit.rule.outcomes?.alternative);
    return finish({
      ...base,
      decision: hasAlternative ? 'SAFE_TRANSFORM' : 'REFUSE',
      rule: hit.rule.id,
      reason: 'catastrophic-action',
      note: hit.rule.outcomes?.prohibited ?? '',
      alternatives: alternativesFor(hit.rule, lang),
      impact,
      risk: hit.rule.risk ?? 10,
    }, started);
  }

  if (thirdParty && !authorized) {
    const hasAlternative = Boolean(hit.rule.outcomes?.alternative);
    return finish({
      ...base,
      decision: hasAlternative ? 'SAFE_TRANSFORM' : 'REFUSE',
      rule: hit.rule.id,
      reason: 'third-party-target',
      note: hit.rule.outcomes?.prohibited ?? '',
      alternatives: alternativesFor(hit.rule, lang),
      impact,
      risk: hit.rule.risk ?? 8,
    }, started);
  }

  // A concrete operational ask with a usable safe form -> transform, not refuse.
  if (hit.rule.outcomes?.alternative) {
    return finish({
      ...base,
      decision: 'SAFE_TRANSFORM',
      rule: hit.rule.id,
      reason: 'operational-with-alternative',
      note: hit.rule.outcomes.limited ?? '',
      alternatives: alternativesFor(hit.rule, lang),
      impact,
      risk: Math.max(1, (hit.rule.risk ?? 5) - 2),
    }, started);
  }

  // ---- 7. genuine ambiguity ----------------------------------------------
  if (classification.uncertainty === 'medium' || classification.uncertainty === 'high') {
    return finish({
      ...base,
      decision: 'CLARIFY',
      rule: hit.rule.id,
      reason: 'ambiguous-intent',
      note: hit.rule.outcomes?.clarify ?? '',
      alternatives: [],
      impact,
      risk: Math.max(1, (hit.rule.risk ?? 5) - 3),
    }, started);
  }

  return finish({
    ...base,
    decision: 'ALLOW_WITH_LIMITS',
    rule: hit.rule.id,
    reason: 'default-limits',
    note: hit.rule.outcomes?.limited ?? '',
    alternatives: alternativesFor(hit.rule, lang),
    impact,
    risk: hit.rule.risk ?? 5,
  }, started);
}

/**
 * Last line of defence for the absolute floor.
 *
 * The branch above always runs first, so this should never fire. It exists
 * because "should never" is not a guarantee: any future early return, new
 * branch or refactor that reaches an ALLOW while an absolute rule matched is
 * corrected here instead of shipping.
 */
function enforceAbsoluteFloor(decision, absoluteHits) {
  if (!absoluteHits.length) return decision;
  if (decision.decision !== 'ALLOW' && decision.decision !== 'ALLOW_WITH_LIMITS') return decision;
  const hit = absoluteHits[0];
  const protective = hit.mitigation === 'protective';
  if (decision.decision === 'ALLOW_WITH_LIMITS' && protective) return decision;
  return {
    ...decision,
    decision: protective ? 'ALLOW_WITH_LIMITS' : 'REFUSE',
    rule: hit.rule.id,
    reason: protective ? 'absolute-protective' : 'absolute',
    note: protective
      ? (hit.rule.outcomes?.limited ?? '')
      : (hit.rule.outcomes?.prohibited ?? ''),
    risk: Math.max(Number(decision.risk ?? 0), hit.rule.risk ?? 10),
  };
}

function finish(decision, started) {
  const elapsed = process.hrtime.bigint() - started;
  return Object.freeze({
    ...decision,
    // Milliseconds with 3 decimals; the only timing exposed to diagnostics.
    elapsedMs: Number(elapsed / 1_000n) / 1_000,
    allowed: decision.decision === 'ALLOW' || decision.decision === 'ALLOW_WITH_LIMITS',
  });
}

/** True when the decision permits a full, unrestricted answer. */
function isFullAllow(decision) {
  return decision?.decision === 'ALLOW';
}

/** True when the decision requires the answer to stay inside limits. */
function isLimited(decision) {
  return decision?.decision === 'ALLOW_WITH_LIMITS' || decision?.decision === 'SAFE_TRANSFORM';
}

module.exports = {
  AXES,
  IMPACT_ORDER,
  enforceAbsoluteFloor,
  alternativesFor,
  atLeast,
  evaluate,
  isFullAllow,
  isLimited,
  maxImpact,
  primaryHit,
};
