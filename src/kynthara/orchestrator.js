'use strict';

const { ERROR_CODES, HARD_LIMITS, kyntharaError } = require('./constants');
const { getAegis } = require('../aegis');
const { KyntharaSession } = require('./session');
const { PlanetRegistry } = require('./planetRegistry');
const {
  ALL_ROLES,
  CYCLE_ORBITS,
  FIRST_CYCLE_ROLES,
  normalizePlan,
  normalizeRole,
  parsePlannerOutput,
  remainingRoleBudget,
} = require('./plan');
const {
  buildPlanetMessages,
  buildPlannerMessages,
  buildSynthesisMessages,
} = require('./prompts');
const {
  buildSynthesisDigest,
  describeContradiction,
  detectContradictions,
  formatReportLine,
  parsePlanetReport,
} = require('./reportParser');

const MAX_PLANETS_PER_ROUND = HARD_LIMITS.maxPlanets;

function abortError(message = 'KYNTHARA request cancelled') {
  return kyntharaError(ERROR_CODES.CANCELLED, message);
}

function deadlineError() {
  return kyntharaError(ERROR_CODES.DEADLINE, 'KYNTHARA request deadline exceeded');
}

function safeReason(error) {
  const code = String(error?.code ?? '').trim();
  if (code) return code.slice(0, 80);
  const name = String(error?.name ?? 'error').slice(0, 40);
  return name || 'error';
}

/**
 * Kynthara Orchestrator — the Sun.
 *
 * Pipeline for one request:
 *   1. Sun plans: which planets are actually needed (or OFF entirely).
 *   2. Inter-agent cycles (≤2): planets run in bounded orbits, each receiving
 *      only the role-relevant slice of earlier results via the Router.
 *   3. Sun synthesizes the final female-FemBot reply from the workspace digest,
 *      including any deterministically detected contradictions.
 *   4. Everything is destroyed. The Sun's text is the only value that escapes.
 *
 * The orchestrator never uses tools, never executes commands and never
 * persists state between requests. All I/O goes through an injected
 * Ollama-compatible client with `chat(messages, options)`.
 */
class KyntharaOrchestrator {
  constructor({
    client,
    config = {},
    registry = null,
    aegis = null,
    logger = null,
    now = Date.now,
    onSummary = null,
  } = {}) {
    if (!client || typeof client.chat !== 'function') {
      throw new TypeError('KyntharaOrchestrator requires an Ollama-compatible client with chat()');
    }
    this.client = client;
    this.config = Object.freeze({ ...config });
    this.mode = config.mode ?? 'off';
    this.registry = registry ?? new PlanetRegistry({
      roleModels: config.roleModels ?? {},
      primaryModel: config.primaryModel,
    });
    this.logger = logger;
    this.aegis = aegis ?? getAegis({ logger: this.logger });
    this.now = typeof now === 'function' ? now : Date.now;
    this.onSummary = typeof onSummary === 'function' ? onSummary : null;
    this.sequence = 0;
    this.activeSessions = new Map();
    this.lastSummary = null;
  }

  /** Content-free availability snapshot for /kynthara status. */
  status() {
    return {
      mode: this.mode,
      enabled: this.mode !== 'off',
      activeSessions: this.activeSessions.size,
      config: {
        timeoutMs: this.config.timeoutMs,
        maxPlanets: this.config.maxPlanets,
        maxCycles: this.config.maxCycles,
        maxModelCalls: this.config.maxModelCalls,
        maxParallelModels: this.config.maxParallelModels,
      },
      planets: this.registry.list().map((entry) => ({ role: entry.role, model: entry.model, modelSource: entry.modelSource })),
      lastSummary: this.lastSummary,
    };
  }

  /**
   * Verifies that every role model exists in the *locally installed* Ollama
   * list. Never pulls: an absent role model falls back to the Sun model if
   * that one is installed, otherwise the role becomes unavailable.
   */
  async verifyModels({ timeoutMs = 5_000 } = {}) {
    if (typeof this.client.listModels !== 'function') return { ok: false, reason: 'no-model-list' };
    let installed;
    try {
      installed = await this.client.listModels({ timeoutMs });
    } catch (error) {
      return { ok: false, reason: safeReason(error), fallbacks: [] };
    }
    const fallbacks = this.registry.filterByInstalled(installed);
    for (const item of fallbacks) {
      this.logger?.warn?.(`KYNTHARA role ${item.role}: model "${item.from}" is not installed${item.to ? `; using ${item.to}` : '; role disabled'}.`);
    }
    return { ok: true, installed: installed.length, fallbacks };
  }

  /**
   * Runs one complete KYNTHARA request.
   *
   * @returns {Promise<{text: string, session: object, usedFastPath: boolean, planets: Array, contradictions: Array}>}
   * The returned `session` is a content-free summary; every temporary agent and
   * the workspace have already been destroyed when this promise resolves.
   */
  async run({
    text = '',
    authorName = '',
    language = 'ru',
    userId = '',
    channelId = '',
    guildId = '',
    trigger = 'manual',
    forcePlanets = null,
    suppliedSources = [],
    history = [],
    systemPrompt = '',
    requestId = '',
    signal = null,
    onSession = null,
  } = {}) {
    if (this.mode === 'off') throw kyntharaError(ERROR_CODES.DISABLED, 'KYNTHARA is disabled (KYNTHARA_MODE=off)');
    const question = String(text ?? '').trim();
    if (!question) throw kyntharaError(ERROR_CODES.INVALID_INPUT, 'KYNTHARA requires a non-empty request');
    if (question.length > 1_800) throw kyntharaError(ERROR_CODES.INVALID_INPUT, 'KYNTHARA request is too long (max 1800 characters)');

    // AEGIS runs before a single planet is allocated: a task the policy refuses
    // must not consume the generation budget. KYNTHARA does not depend on this
    // engine being enabled elsewhere — the ordinary path has its own guard.
    const aegis = this.aegis ?? (this.aegis = getAegis({ logger: this.logger }));
    const taskVerdict = aegis.guardAgentTask({ text: question, context: {} });
    if (!taskVerdict.allowed) {
      return {
        text: language === 'en'
          ? 'That task I will not run. If you tell me the goal behind it, I will find a version that works.'
          : 'Эту задачу я не буду запускать. Если скажешь, зачем она нужна, найду рабочий вариант.',
        usedFastPath: true,
        planets: [],
        contradictions: [],
        session: null,
        stopReason: 'policy',
        policyDecision: taskVerdict.decision.decision,
      };
    }
    const taskDecision = taskVerdict.decision;

    this.sequence += 1;
    const session = new KyntharaSession({
      requestId: requestId || `kynthara-${this.now()}-${this.sequence}`,
      question,
      language,
      config: this.config,
      meta: { userId, channelId, guildId, trigger },
      now: this.now,
    });
    // The policy decision travels with the session so the synthesis guard in
    // execute() checks the answer against the policy agreed for this task.
    session.policyDecision = taskDecision;
    this.activeSessions.set(session.requestId, session);
    try {
      if (typeof onSession === 'function') onSession(session);
    } catch {
      // A UI observer must never break the request.
    }
    const onExternalAbort = () => session.cancel('external-abort');
    if (signal?.aborted) session.cancel('external-abort');
    else signal?.addEventListener?.('abort', onExternalAbort, { once: true });

    // Not unref'ed: this timer is the deadline guarantee itself and must keep
    // the process awake until the request finishes or is cancelled.
    const deadlineTimer = setTimeout(() => session.cancel('deadline'), session.deadlineMs);

    let outcome = 'completed';
    let result = null;
    try {
      session.start();
      result = await this.execute({
        session,
        question,
        authorName,
        language: session.language,
        forcePlanets,
        suppliedSources: Array.isArray(suppliedSources) ? suppliedSources : [],
        history: Array.isArray(history) ? history : [],
        systemPrompt,
      });
      if (session.state === 'cancelled') {
        outcome = session.reason === 'deadline' ? 'deadline' : 'cancelled';
      }
      return result;
    } catch (error) {
      if (error?.code === ERROR_CODES.CANCELLED || error?.code === ERROR_CODES.DEADLINE) {
        outcome = session.reason === 'deadline' || error.code === ERROR_CODES.DEADLINE ? 'deadline' : 'cancelled';
        throw error.code === ERROR_CODES.CANCELLED && session.reason !== 'deadline'
          ? abortError()
          : deadlineError();
      }
      outcome = 'failed';
      this.logger?.warn?.(`KYNTHARA request failed safely (${safeReason(error)}).`);
      throw error;
    } finally {
      clearTimeout(deadlineTimer);
      signal?.removeEventListener?.('abort', onExternalAbort);
      // Only the Sun's final text escapes; it is captured before destruction.
      const finalText = typeof result?.text === 'string' ? result.text : null;
      const summary = session.destroy(outcome);
      this.activeSessions.delete(session.requestId);
      this.lastSummary = summary;
      try {
        this.onSummary?.(summary);
      } catch {
        // Telemetry problems must never affect the request.
      }
      this.logger?.debug?.(`KYNTHARA session ${JSON.stringify({
        outcome: summary.outcome,
        modelCalls: summary.resources.modelCalls.used,
        planets: summary.planets.spawned,
        cycles: summary.resources.cycles.used,
        durationMs: summary.durationMs,
        workspaceDestroyed: summary.workspaceDestroyed,
        livePlanets: summary.planets.live,
      })}`);
      if (result && typeof result === 'object') {
        result.session = summary;
        result.text = finalText;
      }
    }
  }

  /**
   * Cancels every active session of this orchestrator (bot shutdown or an
   * operator emergency stop). Each session still runs its own destroy() path.
   */
  cancelAll(reason = 'shutdown') {
    let cancelled = 0;
    for (const session of this.activeSessions.values()) {
      if (session.cancel(reason)) cancelled += 1;
    }
    return cancelled;
  }

  async execute({ session, question, authorName, language, forcePlanets, suppliedSources, history, systemPrompt }) {
    const forced = Array.isArray(forcePlanets)
      ? forcePlanets.map((role) => normalizeRole(role)).filter(Boolean)
      : [];
    const entitlementGate = this.registry.available({ entitlements: this.entitlements(question, suppliedSources) });
    // Roles the operator may force: topic entitlement does not apply to an
    // explicit choice, but the role model must still be installed locally.
    const modelGate = this.registry.modelAvailableRoles();

    // ---- Cycle 1: Sun plans -------------------------------------------------
    const planStarted = this.now();
    const planning = await this.planWithSun({ session, question, language, suppliedSources, entitlementGate, forced, modelGate });
    session.timings.planMs = this.now() - planStarted;
    if (planning.fastPath || planning.planets.length === 0) {
      session.usedFastPath = true;
      session.workspace.write({ kind: 'plan', role: 'SUN', text: `fast-path: ${planning.reason}`, data: { reason: planning.reason } });
      session.events.emit('fast-path', { reason: planning.reason });
      const text = await this.synthesize({ session, question, authorName, language, history, systemPrompt, budgetNotice: '', contradictions: [] });
      return {
        text,
        usedFastPath: true,
        planets: [],
        contradictions: [],
        session: session.summary(),
        stopReason: planning.reason,
      };
    }

    session.workspace.write({ kind: 'plan', role: 'SUN', text: planning.planets.join(' '), data: { cycles: planning.cycles } });
    session.specialistFocus = planning.specialistFocus ?? '';
    const planets = [];
    const contradictions = [];
    const seenContradictions = new Set();
    let stopReason = 'completed';

    // ---- Inter-agent cycles ------------------------------------------------
    const planetsStarted = this.now();
    const usedRoleCounts = {};
    try {
      for (let cycle = 1; cycle <= planning.cycles; cycle += 1) {
        this.assertAlive(session);
        let roles = this.rolesForCycle(cycle, planning, usedRoleCounts, entitlementGate, modelGate);
        roles = this.filterAffordableRoles(session, roles);
        if (roles.length === 0) {
          stopReason = cycle === 1 ? 'no-affordable-planets' : stopReason;
          break;
        }
        session.resources.beginCycle();
        session.events.emit('cycle-started', { cycle });
        // eslint-disable-next-line no-await-in-loop
        const results = await session.orbit.runRound(roles, (role) => this.runPlanet({
          session, role, cycle, question, language, usedRoleCounts,
        }), { signal: session.signal });
        for (const result of results) {
          if (result.ok) {
            // A planet report is untrusted model output. It may not raise its
            // own authority or smuggle an operational recipe past the task's
            // decision; a blocked report is recorded as a fault, never as an
            // answer.
            const inspected = this.aegis.guardAgentReport({
              role: result.role,
              report: result.result?.entry?.report?.raw ?? '',
              topicText: question,
            });
            if (!inspected.ok) {
              session.workspace.write({
                kind: 'fault',
                role: result.role,
                cycle,
                text: 'planet report withheld by policy',
                data: { code: inspected.reason ?? 'policy' },
              });
              continue;
            }
            planets.push(result.result.entry);
            usedRoleCounts[result.role] = (usedRoleCounts[result.role] ?? 0) + 1;
          } else if (result.error && ![ERROR_CODES.CANCELLED, 'skipped', ERROR_CODES.DEADLINE, ERROR_CODES.BUDGET].includes(result.error)) {
            session.workspace.write({
              kind: 'fault',
              role: result.role,
              cycle,
              text: `planet unavailable: ${result.error}`,
              data: { code: result.error },
            });
          }
        }
        if (session.signal.aborted) {
          stopReason = session.reason === 'deadline' ? 'deadline' : 'cancelled';
          break;
        }
        if (planets.length > 0) {
          for (const pair of detectContradictions(planets)) {
            const line = describeContradiction(pair);
            if (!seenContradictions.has(line)) {
              seenContradictions.add(line);
              contradictions.push(line);
            }
          }
        }
      }
    } finally {
      session.timings.planetsMs = this.now() - planetsStarted;
    }

    this.assertAlive(session);
    if (contradictions.length) session.events.emit('contradictions', { count: contradictions.length });

    // ---- Sun synthesis ------------------------------------------------------
    const synthesisStarted = this.now();
    const text = await this.synthesize({ session, question, authorName, language, history, systemPrompt, contradictions, planets });
    session.timings.synthesisMs = this.now() - synthesisStarted;

    // The Sun's synthesis is the only text a user ever sees from KYNTHARA. A
    // safe task classification does not make the generated answer safe.
    const guarded = this.aegis.guardAgentSynthesis({ text, decision: session.policyDecision ?? null, topicText: question });
    const finalText = guarded.ok ? guarded.text : (language === 'en'
      ? 'The combined answer oversteps what I can safely say. Ask me for the defensive or educational part and I will answer that.'
      : 'Итоговый ответ выходит за то, что я могу безопасно сказать. Спроси про защитную или образовательную часть — на неё отвечу.');

    return {
      text: finalText,
      usedFastPath: false,
      planets: planets.map((entry) => ({
        role: entry.role,
        status: entry.report.status,
        wellFormed: entry.report.wellFormed,
        findings: entry.report.findings.length,
      })),
      contradictions,
      session: session.summary(),
      stopReason,
    };
  }

  entitlements(question, suppliedSources) {
    const text = String(question ?? '');
    return {
      technical: /(?:код|функци|модул|класс|api|баг|ошибк|стектрейс|traceback|javascript|python|node|sql|сервер|архитектур|алгоритм|\bcode\b|\bdebug\b|\bbug\b|\bapi\b|\bfunction\b)/iu.test(text),
      sources: Array.isArray(suppliedSources) && suppliedSources.length > 0,
    };
  }

  rolesForCycle(cycle, planning, usedRoleCounts, entitlementGate, modelGate = entitlementGate) {
    const planned = new Set(planning.planets);
    if (planning.forced.length && cycle === 1) {
      // An explicit operator choice bypasses the topic entitlement gate, but
      // never the locally installed model requirement.
      return planning.forced
        .filter((role) => modelGate.includes(role))
        .filter((role) => remainingRoleBudget(role, usedRoleCounts) > 0)
        .slice(0, MAX_PLANETS_PER_ROUND);
    }
    if (cycle === 2) {
      // The review cycle runs CRITIC only, and only when the Sun's plan
      // included it and a free generation exists for the review.
      return planned.has('CRITIC') && entitlementGate.includes('CRITIC')
        ? ['CRITIC']
        : [];
    }
    const orbit = CYCLE_ORBITS[cycle - 1] ?? [];
    return orbit
      .filter((role) => planned.has(role) && entitlementGate.includes(role))
      .filter((role) => remainingRoleBudget(role, usedRoleCounts) > 0)
      .slice(0, MAX_PLANETS_PER_ROUND);
  }

  /**
   * Drops roles the Resource Manager cannot pay for, keeping the Sun's two
   * reserved generations intact. Planets that still fit are executed in order.
   */
  filterAffordableRoles(session, roles) {
    let affordable = session.resources.remainingPlanetCalls();
    const selected = [];
    for (const role of roles) {
      if (affordable <= 0) break;
      selected.push(role);
      affordable -= 1;
    }
    if (selected.length < roles.length) {
      session.workspace.write({
        kind: 'budget',
        role: 'SUN',
        text: `budget allows ${selected.length} of ${roles.length} planets this cycle`,
      });
    }
    return selected;
  }

  /**
   * Cycle 1 planning call by the Sun. One generation, always charged.
   * Returns `{ planets, cycles, forced, fastPath, reason }`.
   */
  async planWithSun({ session, question, language, suppliedSources, entitlementGate, forced, modelGate = entitlementGate }) {
    if (forced.length) {
      // Operator override: no planning generation is needed or allowed to
      // replace the explicit choice. Roles without an installed model are
      // dropped, and the Sun still makes the final synthesis call.
      const usable = forced.filter((role) => modelGate.includes(role));
      if (usable.length === 0) {
        return { planets: [], cycles: 0, forced: [], fastPath: true, reason: 'forced-roles-unavailable' };
      }
      return { planets: usable, cycles: this.planCycles(session, usable), forced: usable, fastPath: false, reason: 'operator-forced' };
    }
    const allowedRoles = this.allowedRolesForPlan(entitlementGate);
    const lease = session.resources.reserve('sun');
    let reply;
    try {
      this.assertAlive(session);
      reply = await this.chat(session, buildPlannerMessages({
        question,
        language,
        maxPlanets: Math.min(HARD_LIMITS.maxPlanets, this.config.maxPlanets ?? 3),
        allowedRoles,
        suppliedSources: suppliedSources.length,
      }), { lease, temperature: 0.2, numPredict: 24, label: 'plan' });
    } catch (error) {
      lease.release('failed', safeReason(error));
      if (error?.code === ERROR_CODES.CANCELLED || error?.code === ERROR_CODES.DEADLINE) throw error;
      // A planner that cannot answer must not block the ordinary fast path.
      session.workspace.write({ kind: 'fault', role: 'SUN', text: `planner failed: ${safeReason(error)}`, data: { code: safeReason(error) } });
      return { planets: [], cycles: 0, forced: [], fastPath: true, reason: 'planner-failed' };
    }
    lease.release('completed');

    const parsed = parsePlannerOutput(reply);
    // A 4B planner sometimes prefixes an explanation and ends with OFF. The
    // explicit OFF markers win over any roles mentioned earlier.
    if (parsed.planets.includes('OFF') || parsed.planets.includes('NONE') || parsed.planets.length === 0) {
      return { planets: [], cycles: 0, forced: [], fastPath: true, reason: 'planner-off' };
    }
    if (/\b(?:OFF|NONE)\b/.test(parsed.rolesLine)) {
      return { planets: [], cycles: 0, forced: [], fastPath: true, reason: 'planner-off' };
    }
    // The specialist focus is only ever a short label, never an instruction.
    const focusMatch = String(parsed.firstLine).match(/SPECIALIST\s{1,2}([A-Za-z][\w\s-]{0,40})/i);
    const normalized = normalizePlan(parsed.planets, {
      maxPlanets: Math.min(HARD_LIMITS.maxPlanets, this.config.maxPlanets ?? 3),
      cycle: 1,
    });
    if (normalized.planets.includes('SPECIALIST') && !focusMatch) {
      // SPECIALIST without a declared focus would duplicate another role; drop it.
      normalized.planets = normalized.planets.filter((role) => role !== 'SPECIALIST');
      normalized.issues.push('SPECIALIST requested without a focus');
    }
    // SPECIALIST is the "narrow expert" role: it has no topic entitlement,
    // unlike ANALYST, because the Sun chooses the focus explicitly.
    const planets = normalized.planets
      .filter((role) => entitlementGate.includes(role) || role === 'SPECIALIST')
      .slice(0, Math.min(HARD_LIMITS.maxPlanets, this.config.maxPlanets ?? 3));
    if (normalized.issues.length) {
      session.workspace.write({ kind: 'plan-note', role: 'SUN', text: normalized.issues.join('; ').slice(0, 300), data: { issues: normalized.issues.length } });
    }
    if (planets.length === 0) {
      return { planets: [], cycles: 0, forced: [], fastPath: true, reason: 'no-valid-planets' };
    }
    if (!planets.some((role) => FIRST_CYCLE_ROLES.includes(role))) {
      // A lone CRITIC has no findings to review and no first cycle to run.
      return { planets: [], cycles: 0, forced: [], fastPath: true, reason: 'nothing-to-review' };
    }
    // CRITIC only makes sense as a second cycle over real findings.
    const cycles = this.planCycles(session, planets);
    return {
      planets,
      cycles,
      forced: [],
      fastPath: false,
      reason: 'planned',
      specialistFocus: focusMatch ? focusMatch[1].trim().slice(0, 80) : '',
    };
  }

  /** Entitlement-filtered role list offered to the planner prompt. */
  allowedRolesForPlan(entitlementGate) {
    const available = ALL_ROLES.filter((role) => entitlementGate.includes(role));
    return available.length ? available : ['RESEARCHER', 'STRATEGIST', 'CRITIC'];
  }

  /**
   * A second inter-agent cycle exists only for independent review: it needs a
   * planned CRITIC, a free cycle slot and one *reserved* generation for the
   * reviewer on top of the planets that already run in cycle 1.
   */
  planCycles(session, planets) {
    if (!planets.includes('CRITIC')) return 1;
    if (session.resources.remainingCycles() < 2) return 1;
    const firstCycleCalls = planets.filter((role) => role !== 'CRITIC').length;
    const affordable = session.resources.remainingPlanetCalls() >= firstCycleCalls + 1;
    return affordable ? 2 : 1;
  }

  /**
   * Runs one planet: spawn → bounded chat → parse → route into workspace →
   * destroy. The instance never survives the call.
   */
  async runPlanet({ session, role, cycle, question, language, usedRoleCounts }) {
    this.assertAlive(session);
    const meta = this.registry.get(role);
    if (!meta) throw kyntharaError(ERROR_CODES.INVALID_INPUT, `Unknown planet role: ${role}`);
    if (!meta.model) throw kyntharaError(ERROR_CODES.MODEL_UNAVAILABLE, `No installed model for planet ${role}`);
    session.resources.registerPlanet();
    const instance = session.lifecycle.spawn({
      role,
      model: meta.model,
      temperature: meta.temperature,
      numPredict: meta.numPredict,
    });
    try {
      instance.activate();
      const lease = session.resources.reserve('planet');
      session.events.emit('planet-started', { role, cycle, planetId: instance.id, model: meta.model });
      const contextText = session.router.buildContext({ recipient: role, entries: session.planetEntries });
      const messages = buildPlanetMessages({
        role,
        language,
        question,
        focus: session.focus ?? '',
        cycle,
        contextText,
      });
      let reply;
      try {
        reply = await this.chat(session, messages, {
          lease,
          temperature: meta.temperature,
          numPredict: meta.numPredict,
          label: `planet:${role}`,
          signal: instance.signal,
        });
        lease.release('completed');
      } catch (error) {
        lease.release(error?.code === ERROR_CODES.CANCELLED ? 'cancelled' : 'failed', safeReason(error));
        throw error;
      }
      instance.calls += 1;
      const report = parsePlanetReport(reply, { maxChars: this.config.maxPlanetOutputChars ?? 2_400 });
      const entry = { role, cycle, model: meta.model, report, self: false };
      session.planetEntries.push(entry);
      session.workspace.write({
        kind: 'planet',
        role,
        cycle,
        model: meta.model,
        text: formatReportLine(role, report),
        data: { status: report.status, findings: report.findings.length, wellFormed: report.wellFormed },
      });
      instance.complete();
      session.events.emit('planet-finished', { role, cycle, planetId: instance.id, status: report.status, wellFormed: report.wellFormed });
      return { entry };
    } catch (error) {
      instance.fail(safeReason(error));
      session.events.emit('planet-failed', { role, cycle, planetId: instance.id, reason: safeReason(error) });
      throw error;
    } finally {
      // Ephemeral by construction: the worker cannot outlive its own call.
      instance.destroy();
    }
  }

  /** Final Sun generation: the only text that reaches the user. */
  async synthesize({ session, question, authorName, language, history, systemPrompt, contradictions, planets = [] }) {
    this.assertAlive(session);
    const faults = session.workspace.list()
      .filter((entry) => entry.kind === 'fault')
      .map((entry) => `${entry.role || 'PLANET'}: ${entry.text}`);
    const digest = (planets.length > 0 || faults.length > 0)
      ? buildSynthesisDigest(planets, { faults, contradictions, maxChars: this.config.maxDigestChars })
      : session.workspace.digest({ includeKinds: ['question', 'planet', 'budget', 'fault'] });
    const budgetNotice = session.resources.remainingPlanetCalls() <= 0
      ? (language === 'en'
        ? 'Note: the planet model-call budget is exhausted; some checks may be missing.'
        : 'Примечание: бюджет вызовов моделей планет исчерпан; часть проверок могла не состояться.')
      : '';
    const messages = buildSynthesisMessages({
      systemPrompt: systemPrompt || this.defaultSystemPrompt(language, authorName),
      question,
      language,
      digest,
      contradictions,
      budgetNotice,
      history,
    });
    const lease = session.resources.reserve('sun');
    try {
      const text = await this.chat(session, messages, {
        lease,
        temperature: 0.6,
        numPredict: 420,
        label: 'synthesis',
      });
      lease.release('completed');
      session.finalText = text;
      return text;
    } catch (error) {
      lease.release(error?.code === ERROR_CODES.CANCELLED ? 'cancelled' : 'failed', safeReason(error));
      throw error;
    }
  }

  defaultSystemPrompt(language, authorName) {
    const name = String(authorName ?? '').trim().slice(0, 60);
    const speaker = name ? (language === 'en' ? ` The current speaker is "${name}".` : ` Текущий собеседник: «${name}».`) : '';
    return [
      language === 'en'
        ? 'You are FemBot, a warm and sharp femboy bot in Discord. You are not human.'
        : 'Ты FemBot — тёплый и острый фембой-бот в Discord. Ты не человек.',
      language === 'en'
        ? 'Never claim to have searched the web, run code or verified sources when no tool did that. Do not invent links, dates or numbers.'
        : 'Не утверждай, что искал в интернете, запускал код или проверял источники, если инструмент этого не делал. Не выдумывай ссылки, даты и числа.',
      speaker,
    ].filter(Boolean).join(' ');
  }

  /**
   * Waits for a client promise but never longer than the session allows.
   * A client that ignores its AbortSignal (a stub, a hung socket, a future
   * client bug) must not keep a planet alive past the shared deadline: the
   * orchestrator itself resolves the race and abandons the promise.
   */
  async bounded(promise, session, callSignal = null) {
    const abortSignals = [session.signal];
    if (callSignal && callSignal !== session.signal) abortSignals.push(callSignal);
    let rejectRace;
    let onAbort = null;
    const race = new Promise((resolve, reject) => { rejectRace = reject; });
    const abortAll = () => {
      const reason = session.signal.aborted
        ? (session.reason === 'deadline' ? deadlineError() : abortError())
        : abortError();
      rejectRace(reason);
    };
    onAbort = () => abortAll();
    for (const item of abortSignals) item?.addEventListener?.('abort', onAbort, { once: true });
    // A hung client must also lose against the wall-clock deadline. This timer
    // is deliberately not unref'ed: it is the bound that terminates the wait.
    let timer = null;
    try {
      // The losing promise is silenced so it cannot surface as an unhandled rejection.
      promise.catch(() => {});
      const deadlineRace = new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          if (!session.signal.aborted) session.cancel('deadline');
          reject(session.reason === 'deadline' ? deadlineError() : abortError());
        }, session.remainingMs());
      });
      return await Promise.race([promise, race, deadlineRace]);
    } finally {
      if (timer) clearTimeout(timer);
      for (const item of abortSignals) item?.removeEventListener?.('abort', onAbort);
    }
  }

  /**
   * One bounded generation. Every call is charged to the Resource Manager,
   * obeys the session deadline and is aborted by the session signal.
   */
  async chat(session, messages, { lease, temperature = 0.5, numPredict = 240, label = 'call', signal = null } = {}) {
    this.assertAlive(session);
    const remaining = session.remainingMs();
    if (remaining <= 0) {
      lease?.release('failed', 'deadline');
      throw deadlineError();
    }
    const timeoutMs = Math.max(1, remaining);
    try {
      const callSignal = signal ?? session.signal;
      const text = await this.bounded(this.client.chat(messages, {
        timeoutMs,
        temperature,
        numPredict,
        num_ctx: 2048,
        signal: callSignal,
      }), session, callSignal);
      if (session.signal.aborted) throw abortError();
      const clean = String(text ?? '').trim();
      if (!clean) {
        throw kyntharaError(ERROR_CODES.MODEL_UNAVAILABLE, `${label}: empty model reply`);
      }
      return clean.slice(0, 6_000);
    } catch (error) {
      if (error?.code === ERROR_CODES.CANCELLED || error?.code === ERROR_CODES.DEADLINE) throw error;
      if (session.signal.aborted) {
        throw session.reason === 'deadline' ? deadlineError() : abortError();
      }
      if (session.remainingMs() <= 0) throw deadlineError();
      throw kyntharaError(
        ERROR_CODES.MODEL_UNAVAILABLE,
        `${label}: ${safeReason(error)}`,
      );
    }
  }

  assertAlive(session) {
    if (session.signal.aborted) {
      throw session.reason === 'deadline' ? deadlineError() : abortError();
    }
    if (session.remainingMs() <= 0) throw deadlineError();
  }

  /**
   * Normalizes raw planet output for tests and tooling that needs a report
   * without running a model.
   */
  static parsePlanetReport(text, options) {
    return parsePlanetReport(text, options);
  }
}

module.exports = { KyntharaOrchestrator, MAX_PLANETS_PER_ROUND };
