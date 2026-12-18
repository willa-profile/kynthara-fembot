'use strict';

const path = require('node:path');

const { getAegis } = require('../aegis');
const { CODES, ResearchError } = require('./errors');
const { ensureResearchWorkspace } = require('./workspace');

const MODEL_CACHE_MS = 5 * 60 * 1000;
// TinyFish is the cost-safe default. The others are supported only when an
// administrator explicitly configures them; the runtime provider check still
// prevents an automatic switch away from the configured provider.
const SUPPORTED_SEARCH_PROVIDERS = new Set(['tinyfish', 'exa', 'parallel', 'firecrawl', 'tavily']);

class ResearchService {
  constructor({
    settings,
    client,
    sessions,
    logger = null,
    now = Date.now,
    projectRoot,
    workspaceImpl = ensureResearchWorkspace,
  } = {}) {
    if (!settings) throw new TypeError('ResearchService requires settings.');
    if (!client) throw new TypeError('ResearchService requires an OpenCode client.');
    if (!sessions) throw new TypeError('ResearchService requires a session store.');

    this.settings = settings;
    this.client = client;
    this.sessions = sessions;
    this.logger = logger;
    this.now = now;
    this.projectRoot = projectRoot || path.resolve(__dirname, '..', '..');
    this.workspaceImpl = workspaceImpl;

    this.ready = false;
    this.active = new Map();
    this.modelCache = null;
  }

  get searchSupported() {
    return SUPPORTED_SEARCH_PROVIDERS.has(this.settings.researchSearchProvider);
  }

  get searchAvailable() {
    return this.searchUnavailableReason() === null;
  }

  searchUnavailableReason() {
    if (!this.searchSupported) return CODES.SEARCH_UNSUPPORTED;

    const provider = this.settings.researchSearchProvider;
    if (provider === 'tinyfish') {
      // TinyFish is only wired into OpenCode 2. OpenCode 1.x silently falls
      // back to another provider, so reject it before any search happens.
      try {
        this.client.resolveBinary?.();
      } catch (error) {
        return error?.code || CODES.BIN_MISSING;
      }
      if (typeof this.client.versionMajor === 'number' && this.client.versionMajor < 2) {
        return CODES.SEARCH_UNSUPPORTED;
      }
      // The TinyFish key is optional in OpenCode 2: anonymous searches use the
      // free tier, and a configured key raises the limits. Never fall back to
      // a paid provider when it is absent.
      return null;
    }

    return null;
  }

  ensureWorkspace() {
    return this.workspaceImpl({
      dir: this.settings.opencodeResearchDir,
      model: this.settings.opencodeResearchModel,
      provider: this.settings.researchSearchProvider,
      projectRoot: this.projectRoot,
    });
  }

  async initialize() {
    this.ensureWorkspace();
    this.ready = true;
  }

  async verifyModel({ force = false } = {}) {
    const now = this.now();
    if (!force && this.modelCache && now - this.modelCache.at < MODEL_CACHE_MS) {
      return this.modelCache.value;
    }

    let value;
    try {
      const result = await this.client.verifyModel(this.settings.opencodeResearchModel);
      value = { ...result, checkedAt: now };
    } catch (error) {
      value = {
        available: false,
        free: false,
        model: null,
        error: error?.code || CODES.MODEL_CATALOG,
        checkedAt: now,
      };
    }

    this.modelCache = { at: now, value };
    return value;
  }

  async status() {
    let binary;
    try {
      this.client.resolveBinary();
      binary = { ok: true };
    } catch (error) {
      binary = { ok: false, error: error?.code || CODES.BIN_MISSING };
    }

    const model = binary.ok
      ? await this.verifyModel()
      : { available: false, free: false, model: null, error: CODES.BIN_MISSING };

    return {
      binary,
      model,
      modelId: this.settings.opencodeResearchModel,
      searchProvider: this.settings.researchSearchProvider,
      searchSupported: this.searchSupported,
      searchAvailable: this.searchAvailable,
      searchReason: this.searchUnavailableReason(),
      tinyfishConfigured: Boolean(this.settings.tinyfishApiKey),
      activeJobs: this.active.size,
      maxConcurrent: this.settings.researchMaxConcurrent,
      sessionCount: this.sessions.count(),
      timeoutMs: this.settings.opencodeTimeoutMs,
    };
  }

  isBusy() {
    return this.active.size >= this.settings.researchMaxConcurrent;
  }

  async runResearch({ key, query, title, signal } = {}) {
    const text = String(query ?? '').trim();
    if (!text) throw new ResearchError(CODES.INVALID_INPUT, 'Empty research query.');
    if (!key) throw new ResearchError(CODES.INVALID_INPUT, 'Missing research session key.');
    // AEGIS is the single policy border. This path hands the query to an
    // external model without passing through the reply engine, so it asks the
    // same question here, before a slot is reserved or a provider is contacted.
    // The refusal is decided by the same engine as a chat message; no second
    // rule set lives in this file.
    const assessment = getAegis({ logger: this.logger }).assessRequest({ text, stage: 'research' });
    if (assessment.decision.decision === 'REFUSE') {
      throw new ResearchError(CODES.POLICY_REFUSED, 'Refused by the AEGIS policy.', {
        details: { rule: assessment.decision.rule ?? null, reason: assessment.decision.reason ?? null },
      });
    }
    const searchReason = this.searchUnavailableReason();
    if (searchReason) {
      throw new ResearchError(searchReason, 'Research web search is unavailable.');
    }
    if (this.active.has(key) || this.isBusy()) {
      throw new ResearchError(CODES.BUSY, 'Too many concurrent research jobs.');
    }

    const controller = new AbortController();
    const job = { controller, startedAt: this.now(), query: text };
    // Reserve the slot synchronously so concurrent calls cannot both pass the
    // busy check while the model catalog is being verified.
    this.active.set(key, job);

    const onAbort = () => {
      try {
        controller.abort();
      } catch {
        // Ignore.
      }
    };

    if (signal) {
      if (signal.aborted) onAbort();
      else if (typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    const sessionTitle = title
      ? String(title).slice(0, 120)
      : `FemBot research ${new Date(this.now()).toISOString()}`;

    try {
      if (!this.ready) await this.initialize();

      const model = await this.verifyModel();
      if (!model.available) {
        throw new ResearchError(CODES.MODEL_MISSING, 'Configured OpenCode model is unavailable.', {
          details: { model: this.settings.opencodeResearchModel },
        });
      }
      if (!model.free) {
        throw new ResearchError(CODES.MODEL_NOT_FREE, 'Configured OpenCode model is not free.', {
          details: { model: this.settings.opencodeResearchModel },
        });
      }

      const existing = this.sessions.get(key);

      let result;
      try {
        result = await this.client.run({
          message: text,
          sessionId: existing ? existing.sessionId : undefined,
          title: existing ? undefined : sessionTitle,
          signal: controller.signal,
        });
      } catch (error) {
        if (error?.code === CODES.SESSION_INVALID && existing) {
          // A stale session id should not block the user forever.
          this.sessions.reset(key);
          result = await this.client.run({
            message: text,
            title: sessionTitle,
            signal: controller.signal,
          });
        } else {
          throw error;
        }
      }

      if (result.sessionId) {
        this.sessions.set(key, {
          sessionId: result.sessionId,
          model: this.settings.opencodeResearchModel,
          title: existing ? existing.title : sessionTitle,
        });
      }

      return { ...result, model: this.settings.opencodeResearchModel };
    } finally {
      if (this.active.get(key) === job) this.active.delete(key);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  cancel(key) {
    const job = this.active.get(key);
    if (!job) return false;
    try {
      job.controller.abort();
    } catch {
      // Ignore.
    }
    return true;
  }

  cancelAll() {
    for (const job of this.active.values()) {
      try {
        job.controller.abort();
      } catch {
        // Ignore.
      }
    }
  }

  resetSession(key) {
    return this.sessions.reset(key);
  }

  getSession(key) {
    return this.sessions.get(key);
  }
}

const DISCORD_LIMIT = 2000;
const SAFE_LIMIT = 1900;

/**
 * Removes control characters, neutralises mass mentions and normalises
 * line endings. The report stays Markdown, links are preserved.
 */
function sanitizeReport(text) {
  let value = String(text ?? '').replace(/\r\n?/g, '\n');
  value = value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  value = value.replace(/[\u200B\uFEFF]/g, '');
  value = value.replace(/@(everyone|here)/gi, '@\u200B$1');
  return value.trim();
}

function splitMessage(text, limit = SAFE_LIMIT) {
  const value = String(text ?? '');
  if (!value) return [];
  if (value.length <= limit) return [value];

  const chunks = [];
  let rest = value;

  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit);
    if (cut < Math.floor(limit / 2)) cut = rest.lastIndexOf(' ', limit);
    if (cut < Math.floor(limit / 2)) cut = limit;

    chunks.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).replace(/^\n+/, '');
  }

  if (rest.trim()) chunks.push(rest.trim());
  return chunks.filter(Boolean);
}


module.exports = {
  DISCORD_LIMIT,
  MODEL_CACHE_MS,
  ResearchService,
  SAFE_LIMIT,
  SUPPORTED_SEARCH_PROVIDERS,
  sanitizeReport,
  splitMessage,
};