'use strict';

/**
 * Supported local models. These are the only model IDs the bot may use.
 * Do not accept arbitrary IDs from Discord users.
 */
const SUPPORTED_MODELS = Object.freeze([
  Object.freeze({
    alias: 'qwen25',
    displayName: 'Qwen2.5 1.5B',
    id: 'qwen2.5:1.5b',
    params: Object.freeze({ temperature: 0.65, numPredict: 180, numCtx: 4096 }),
  }),
  Object.freeze({
    alias: 'qwen35',
    displayName: 'Qwen3.5 0.8B',
    id: 'qwen3.5:0.8b',
    params: Object.freeze({ temperature: 0.7, numPredict: 160, numCtx: 4096 }),
  }),
  // Primary model for this deployment. The bot
  // never pulls it automatically; ModelManager falls back to an installed
  // supported model if it is absent.
  Object.freeze({
    alias: 'qwen35-4b',
    displayName: 'Qwen3.5 4B',
    id: 'qwen3.5:4b',
    params: Object.freeze({ temperature: 0.6, numPredict: 256, numCtx: 4096 }),
  }),
  Object.freeze({
    alias: 'gemma',
    displayName: 'Gemma 3 1B Abliterated',
    id: 'huihui_ai/gemma3-abliterated:1b',
    params: Object.freeze({ temperature: 0.6, numPredict: 180, numCtx: 4096 }),
  }),
  Object.freeze({
    alias: 'minicpm',
    displayName: 'MiniCPM5 2B Heretic',
    id: 'maternion/minicpm5-heretic:2b-q4_K_M',
    params: Object.freeze({ temperature: 0.6, numPredict: 180, numCtx: 4096 }),
  }),
]);

const DEFAULT_MODEL_ID = 'qwen3.5:4b';

class UnknownModelError extends Error {
  constructor(value) {
    super(`Unknown model "${value}". Use one of the supported aliases or IDs.`);
    this.name = 'UnknownModelError';
    this.code = 'UNKNOWN_MODEL';
  }
}

class ModelUnavailableError extends Error {
  constructor(modelId) {
    super(`Model "${modelId}" is not installed in Ollama.`);
    this.name = 'ModelUnavailableError';
    this.code = 'MODEL_UNAVAILABLE';
  }
}

function normalizeModelId(value) {
  return String(value ?? '').trim().toLowerCase();
}

/**
 * Resolves an alias or an exact supported model ID. Never returns an
 * arbitrary user-provided ID.
 */
function resolveSupportedModel(value) {
  const wanted = normalizeModelId(value);
  if (!wanted) return null;

  return SUPPORTED_MODELS.find((model) => (
    normalizeModelId(model.alias) === wanted || normalizeModelId(model.id) === wanted
  )) ?? null;
}

function isModelInstalled(models, modelId) {
  const wanted = normalizeModelId(modelId);
  if (!wanted) return false;

  return (Array.isArray(models) ? models : []).some((name) => {
    const installed = normalizeModelId(name);
    if (!installed) return false;
    if (installed === wanted) return true;

    // Ollama may omit ":latest" for untagged names. Supported IDs always have
    // a tag, but this keeps the check robust for future entries.
    return !wanted.includes(':') && installed === `${wanted}:latest`;
  });
}

class ModelManager {
  constructor({
    client,
    storage = null,
    logger = null,
    defaultId = DEFAULT_MODEL_ID,
    envModel = '',
  } = {}) {
    if (!client || typeof client.listModels !== 'function') {
      throw new TypeError('ModelManager requires an Ollama client with listModels().');
    }

    this.client = client;
    this.storage = storage;
    this.logger = logger;
    this.defaultId = resolveSupportedModel(defaultId)?.id ?? DEFAULT_MODEL_ID;
    this.envModel = resolveSupportedModel(envModel)?.id ?? null;

    const persisted = storage && typeof storage.load === 'function' ? storage.load() : {};
    const saved = resolveSupportedModel(persisted?.modelId ?? '');
    this.activeId = saved?.id ?? null;

    this.installed = new Set();
    this.initialized = false;
    this.inFlight = new Map();
    this.pendingUnload = new Set();
  }

  log(level, message, meta) {
    if (this.logger && typeof this.logger[level] === 'function') {
      this.logger[level](message, meta);
    }
  }

  isInstalled(modelId) {
    return isModelInstalled([...this.installed], modelId);
  }

  async refreshInstalled() {
    const models = await this.client.listModels();
    this.installed = new Set((Array.isArray(models) ? models : []).map(normalizeModelId).filter(Boolean));
    this.initialized = true;
    return [...this.installed];
  }

  /**
   * Loads the persisted model, verifies it through Ollama /api/tags, and picks
   * a safe fallback if it is no longer installed. Never downloads a model.
   */
  async initialize() {
    let models;
    try {
      models = await this.refreshInstalled();
    } catch (error) {
      this.initialized = false;
      this.log('warn', `Could not read installed Ollama models: ${error?.message ?? error}`);
      return false;
    }

    if (models.length === 0) {
      this.log('warn', 'Ollama reports no installed models. AI replies stay on local rules.');
      return false;
    }

    const candidates = [this.activeId, this.envModel, this.defaultId, ...SUPPORTED_MODELS.map((m) => m.id)];
    const chosen = candidates.find((id) => id && this.isInstalled(id)) ?? null;

    if (!chosen) {
      this.activeId = this.defaultId;
      this.log('warn', `None of the supported models are installed in Ollama: ${SUPPORTED_MODELS.map((m) => m.id).join(', ')}.`);
      return false;
    }

    if (chosen !== this.activeId || !this.activeId) {
      this.activeId = chosen;
    }

    this.persist();
    this.log('info', `Active AI model: ${this.getCurrent().displayName} (${this.activeId}).`);
    return true;
  }

  persist() {
    if (!this.storage || typeof this.storage.save !== 'function' || !this.activeId) return;
    this.storage.save({ modelId: this.activeId, updatedAt: new Date().toISOString() });
  }

  getCurrent() {
    const model = resolveSupportedModel(this.activeId) ?? resolveSupportedModel(this.defaultId);
    return this.describe(model);
  }

  describe(model) {
    const entry = model ?? resolveSupportedModel(this.defaultId);
    return {
      alias: entry.alias,
      displayName: entry.displayName,
      id: entry.id,
      params: { ...entry.params },
      installed: this.initialized ? this.isInstalled(entry.id) : null,
    };
  }

  list() {
    return SUPPORTED_MODELS.map((model) => this.describe(model));
  }

  /**
   * Switches to a supported, installed model. The previous model stays active
   * if Ollama cannot confirm the new one or persistence fails.
   */
  async setModel(value) {
    const target = resolveSupportedModel(value);
    if (!target) throw new UnknownModelError(value);

    const previousId = this.activeId ?? this.defaultId;

    if (previousId === target.id) {
      return { changed: false, previous: previousId, model: this.describe(target) };
    }

    let models;
    try {
      models = await this.refreshInstalled();
    } catch (error) {
      throw new ModelUnavailableError(target.id);
    }

    if (!isModelInstalled(models, target.id)) {
      throw new ModelUnavailableError(target.id);
    }

    if (this.storage && typeof this.storage.save === 'function') {
      try {
        this.storage.save({ modelId: target.id, updatedAt: new Date().toISOString() });
      } catch (error) {
        throw new Error(`Could not persist the model selection: ${error?.message ?? error}`);
      }
    }

    this.activeId = target.id;
    await this.releasePreviousModel(previousId);

    return { changed: true, previous: previousId, model: this.describe(target) };
  }

  async releasePreviousModel(previousId) {
    if (!previousId || previousId === this.activeId) return;
    if ((this.inFlight.get(previousId) ?? 0) > 0) {
      this.pendingUnload.add(previousId);
      return;
    }
    await this.unloadModel(previousId);
  }

  async unloadModel(modelId) {
    if (!modelId || typeof this.client.unload !== 'function') return;
    try {
      await this.client.unload(modelId);
      this.log('debug', `Unloaded previous Ollama model: ${modelId}.`);
    } catch (error) {
      this.log('debug', `Could not unload ${modelId}: ${error?.message ?? error}`);
    }
  }

  /**
   * Captures the active model + parameters for one generation. A later switch
   * affects only new generations; this request keeps its original model.
   */
  beginGeneration() {
    const model = this.getCurrent();
    const count = this.inFlight.get(model.id) ?? 0;
    this.inFlight.set(model.id, count + 1);

    let released = false;
    return {
      model,
      params: { ...model.params },
      release: () => {
        if (released) return;
        released = true;

        const left = (this.inFlight.get(model.id) ?? 1) - 1;
        if (left > 0) {
          this.inFlight.set(model.id, left);
          return;
        }

        this.inFlight.delete(model.id);

        if (this.pendingUnload.delete(model.id) && model.id !== this.activeId) {
          this.unloadModel(model.id);
        }
      },
    };
  }
}

module.exports = {
  DEFAULT_MODEL_ID,
  ModelManager,
  ModelUnavailableError,
  SUPPORTED_MODELS,
  UnknownModelError,
  isModelInstalled,
  normalizeModelId,
  resolveSupportedModel,
};
