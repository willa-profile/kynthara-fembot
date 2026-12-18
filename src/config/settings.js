'use strict';

const os = require('node:os');
const path = require('node:path');

const { readKyntharaConfig, describeKyntharaConfig } = require('../kynthara/config');

const ENV_PATH = path.resolve(__dirname, '..', '..', '.env');
const PROJECT_ROOT = path.resolve(__dirname, '..', '..');
const DEFAULT_RESEARCH_DIR = path.join(os.homedir(), 'FemBot', 'research-workspace');
const DEFAULT_RESEARCH_MODEL = 'opencode/deepseek-v4.1-flash-free';
const SEARCH_PROVIDERS = new Set(['tinyfish', 'exa', 'parallel', 'firecrawl', 'tavily']);
const DEFAULT_SEARCH_PROVIDER = 'tinyfish';
const RESEARCH_MODEL_ID = /^[a-z0-9][a-z0-9_.-]*\/[a-z0-9][a-z0-9_.:-]*$/i;

// dotenv is required for .env support. A missing dependency must not be
// disguised as "DISCORD_TOKEN is not set": report the actual installation
// problem instead. The error is stored so loadSettings() can raise it in the
// normal startup path, where index.js can print a clean message.
let envLoadError = null;
try {
  require('dotenv').config({ path: ENV_PATH });
} catch (error) {
  if (error.code === 'MODULE_NOT_FOUND') {
    envLoadError = new Error(
      'Missing required dependency "dotenv". Run "npm ci" in the project directory, then start the bot again.',
    );
  } else {
    envLoadError = error;
  }
}

const MODES = new Set(['test', 'allowlist', 'all']);
const SNOWFLAKE = /^\d{17,20}$/;

function readInt(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseInt(String(raw), 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readFloat(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const parsed = Number.parseFloat(String(raw));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function readBool(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const value = String(raw).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(value)) return true;
  if (['0', 'false', 'no', 'off'].includes(value)) return false;
  return fallback;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function readList(raw) {
  if (!raw) return [];
  return [...new Set(
    String(raw)
      .split(/[\s,]+/)
      .map((value) => value.trim())
      .filter(Boolean),
  )];
}

function readMode(raw) {
  const mode = String(raw ?? 'test').trim().toLowerCase();
  return mode || 'test';
}

function loadSettings(env = process.env) {
  if (envLoadError) throw envLoadError;

  const stateFileRaw = String(env.STATE_FILE ?? '').trim() || 'data/state.json';

  return {
    token: String(env.DISCORD_TOKEN ?? '').trim(),
    mode: readMode(env.BOT_MODE),
    testChannelId: String(env.TEST_CHANNEL_ID ?? '').trim(),
    allowedChannelIds: readList(env.ALLOWED_CHANNEL_IDS),
    replyDelayMin: Math.max(0, readInt(env.REPLY_DELAY_MIN, 400)),
    replyDelayMax: Math.max(0, readInt(env.REPLY_DELAY_MAX, 1500)),
    userCooldownMs: Math.max(0, readInt(env.USER_COOLDOWN_MS, 3000)),
    channelCooldownMs: Math.max(0, readInt(env.CHANNEL_COOLDOWN_MS, 1000)),
    logLevel: String(env.LOG_LEVEL ?? 'info').trim().toLowerCase(),
    aiEnabled: readBool(env.AI_ENABLED, false),
    ollamaUrl: String(env.OLLAMA_URL ?? 'http://127.0.0.1:11434').trim(),
    ollamaModel: String(env.OLLAMA_MODEL ?? 'qwen3.5:4b').trim(),
    defaultModel: 'qwen3.5:4b',
    stateFile: path.resolve(PROJECT_ROOT, stateFileRaw),
    ownerIds: readList(env.BOT_OWNER_IDS ?? env.OWNER_IDS),
    aiTimeoutMs: Math.max(1000, readInt(env.AI_TIMEOUT_MS, 90_000)),
    aiNumPredict: Math.max(16, readInt(env.AI_NUM_PREDICT, 120)),
    aiTemperature: clamp(readFloat(env.AI_TEMPERATURE, 0.7), 0, 2),
    aiNumCtx: Math.max(512, readInt(env.AI_NUM_CTX, 4096)),
    aiMaxChars: clamp(readInt(env.AI_MAX_CHARS, 300), 80, 1900),
    aiHistoryMessages: Math.max(0, readInt(env.AI_HISTORY_MESSAGES, 8)),
    aiHistoryTtlMs: Math.max(0, readInt(env.AI_HISTORY_TTL_MS, 30 * 60 * 1000)),
    aiKeepAlive: String(env.AI_KEEP_ALIVE ?? '10m').trim() || '10m',
    // Slash commands that spend local generations are not covered by
    // USER_COOLDOWN_MS (which guards plain messages only).
    agentCooldownMs: Math.max(0, readInt(env.AGENT_COOLDOWN_MS, 5000)),
    kyntharaCooldownMs: Math.max(0, readInt(env.KYNTHARA_COOLDOWN_MS, 20000)),
    imageUserCooldownMs: Math.max(0, readInt(env.IMAGE_USER_COOLDOWN_MS, 30_000)),
    imageGlobalLimit: Math.max(1, readInt(env.IMAGE_GLOBAL_LIMIT, 5)),
    imageGlobalWindowMs: Math.max(1000, readInt(env.IMAGE_GLOBAL_WINDOW_MS, 60_000)),
    imageTimeoutMs: Math.max(1000, readInt(env.IMAGE_TIMEOUT_MS, 10_000)),
    imageMaxBytes: Math.max(1024, readInt(env.IMAGE_MAX_BYTES, 8_000_000)),
    webToolsEnabled: readBool(env.WEB_TOOLS_ENABLED, true),
    webFetchTimeoutMs: clamp(readInt(env.WEB_FETCH_TIMEOUT_MS, 15_000), 1000, 60_000),
    webFetchMaxBytes: clamp(readInt(env.WEB_FETCH_MAX_BYTES, 2_000_000), 65_536, 10_000_000),
    // Non-zero by default, like AGENT_COOLDOWN_MS: a missing value must not mean
    // "no rate limit". An explicit 0 still disables it on purpose.
    webUserCooldownMs: Math.max(0, readInt(env.WEB_USER_COOLDOWN_MS, 5000)),
    webCrawlAdminMaxPages: clamp(readInt(env.WEB_CRAWL_ADMIN_MAX_PAGES, 25), 1, 100),
    webCrawlAdminMaxDepth: clamp(readInt(env.WEB_CRAWL_ADMIN_MAX_DEPTH, 3), 1, 5),
    webCrawlAdminTimeoutMs: clamp(readInt(env.WEB_CRAWL_ADMIN_TIMEOUT_MS, 90_000), 10_000, 180_000),
    webCrawlUserMaxPages: clamp(readInt(env.WEB_CRAWL_USER_MAX_PAGES, 3), 1, 10),
    webCrawlUserMaxDepth: clamp(readInt(env.WEB_CRAWL_USER_MAX_DEPTH, 1), 1, 2),
    webCrawlTimeoutMs: clamp(readInt(env.WEB_CRAWL_TIMEOUT_MS, 30_000), 5000, 60_000),
    webCrawlUserCooldownMs: Math.max(0, readInt(env.WEB_CRAWL_USER_COOLDOWN_MS, 600_000)),
    webCrawlGlobalLimit: Math.max(1, readInt(env.WEB_CRAWL_GLOBAL_LIMIT, 2)),
    webCrawlGlobalWindowMs: Math.max(1000, readInt(env.WEB_CRAWL_GLOBAL_WINDOW_MS, 3_600_000)),
    externalApiUserAgent:
      String(env.EXTERNAL_API_USER_AGENT ?? '').trim() || 'FemBot/1.0',
    externalApiContact: String(env.EXTERNAL_API_CONTACT ?? '').trim(),
    opencodeBin: String(env.OPENCODE_BIN ?? '').trim(),
    opencodeResearchModel:
      String(env.OPENCODE_RESEARCH_MODEL ?? '').trim() || DEFAULT_RESEARCH_MODEL,
    opencodeResearchDir: path.resolve(
      String(env.OPENCODE_RESEARCH_DIR ?? '').trim() || DEFAULT_RESEARCH_DIR,
    ),
    opencodeResearchAllowedUserIds: readList(env.OPENCODE_RESEARCH_ALLOWED_USER_IDS),
    tinyfishApiKey: String(env.TINYFISH_API_KEY ?? '').trim(),
    opencodeTimeoutMs: Math.max(30_000, readInt(env.OPENCODE_TIMEOUT_MS, 300_000)),
    researchSearchProvider:
      String(env.OPENCODE_RESEARCH_SEARCH_PROVIDER ?? '').trim().toLowerCase() || DEFAULT_SEARCH_PROVIDER,
    researchMaxConcurrent: Math.max(1, readInt(env.RESEARCH_MAX_CONCURRENT, 1)),
    researchUserCooldownMs: Math.max(0, readInt(env.RESEARCH_USER_COOLDOWN_MS, 30_000)),
    researchGlobalLimit: Math.max(1, readInt(env.RESEARCH_GLOBAL_LIMIT, 5)),
    researchGlobalWindowMs: Math.max(1000, readInt(env.RESEARCH_GLOBAL_WINDOW_MS, 3_600_000)),
    researchMaxReportChars: Math.max(2000, readInt(env.RESEARCH_MAX_REPORT_CHARS, 60_000)),
    researchSessionsFile: path.resolve(
      PROJECT_ROOT,
      String(env.RESEARCH_SESSIONS_FILE ?? '').trim() || 'data/research-sessions.json',
    ),
    memoryEnabled: readBool(env.MEMORY_ENABLED, true),
    memoryDbPath: path.resolve(
      PROJECT_ROOT,
      String(env.MEMORY_DB_PATH ?? '').trim() || 'data/fembot-memory.sqlite',
    ),
    memoryMaxItems: Math.max(10, readInt(env.MEMORY_MAX_ITEMS, 200)),
    memoryRecallLimit: Math.max(1, readInt(env.MEMORY_RECALL_LIMIT, 3)),
    // Burst guard: one person sending more than `burstThreshold` messages inside
    // `burstWindowMs` gets one short complaint, at most once per
    // `burstInterruptCooldownMs`. Detection only; it never touches a generation.
    burstGuardEnabled: readBool(env.BURST_GUARD_ENABLED, true),
    burstThreshold: clamp(readInt(env.BURST_THRESHOLD, 3), 1, 12),
    burstWindowMs: clamp(readInt(env.BURST_WINDOW_MS, 10_000), 1000, 120_000),
    burstInterruptCooldownMs: clamp(readInt(env.BURST_INTERRUPT_COOLDOWN_MS, 20_000), 0, 600_000),
    // Web Intelligence: selective external retrieval. Every route can be turned
    // off here, and WEB_INTEL_MODE=off disables the whole subsystem without
    // touching the code; the bot stays useful with no Internet at all.
    webIntelEnabled: readBool(env.WEB_INTEL_ENABLED, true),
    webIntelMode: (() => {
      const mode = String(env.WEB_INTEL_MODE ?? 'auto').trim().toLowerCase();
      return ['auto', 'off', 'wiki', 'web'].includes(mode) ? mode : 'auto';
    })(),
    webIntelMaxResults: clamp(readInt(env.WEB_INTEL_MAX_RESULTS, 4), 1, 4),
    webIntelMaxPages: clamp(readInt(env.WEB_INTEL_MAX_PAGES, 3), 0, 3),
    webIntelTimeoutMs: clamp(readInt(env.WEB_INTEL_TIMEOUT_MS, 12_000), 2000, 30_000),
    webIntelMaxChars: clamp(readInt(env.WEB_INTEL_MAX_CHARS, 1800), 400, 4000),
    webIntelCacheTtlMs: clamp(readInt(env.WEB_INTEL_CACHE_TTL_MS, 600_000), 60_000, 3_600_000),
    webIntelSearxUrl: String(env.WEB_INTEL_SEARX_URL ?? '').trim(),
    knowledgeEnabled: readBool(env.KNOWLEDGE_ENABLED, true),
    knowledgeOffline: readBool(env.KNOWLEDGE_OFFLINE, false),
    knowledgeMaxSources: Math.max(0, readInt(env.KNOWLEDGE_MAX_SOURCES, 2)),
    knowledgeTimeoutMs: Math.max(1000, readInt(env.KNOWLEDGE_TIMEOUT_MS, 8000)),
    truthCheckEnabled: readBool(env.TRUTH_CHECK_ENABLED, true),
    localAgentEnabled: readBool(env.LOCAL_AGENT_ENABLED, true),
    localAgentMaxSteps: clamp(readInt(env.LOCAL_AGENT_MAX_STEPS, 2), 1, 2),
    localAgentMaxToolCalls: clamp(readInt(env.LOCAL_AGENT_MAX_TOOL_CALLS, 3), 1, 3),
    localAgentTimeoutMs: clamp(readInt(env.LOCAL_AGENT_TIMEOUT_MS, 20_000), 1000, 60_000),
    knowledgeDbPath: path.resolve(PROJECT_ROOT, String(env.KNOWLEDGE_DB_PATH ?? '').trim() || 'data/fembot-knowledge.sqlite'),
    knowledgeMaxAttachmentBytes: clamp(readInt(env.KNOWLEDGE_MAX_ATTACHMENT_BYTES, 128 * 1024), 1024, 128 * 1024),
    // Ingestion is the only path that grows the database and spends one
    // embedding per chunk, so it gets its own bounds: how often one user may
    // upload, how many documents one user may hold, and how many indexings may
    // run at once. 0 disables the frequency and quota limits.
    knowledgeIngestCooldownMs: Math.max(0, readInt(env.KNOWLEDGE_INGEST_COOLDOWN_MS, 10_000)),
    knowledgeMaxDocumentsPerUser: Math.max(0, readInt(env.KNOWLEDGE_MAX_DOCUMENTS_PER_USER, 200)),
    knowledgeMaxConcurrentIndexing: clamp(readInt(env.KNOWLEDGE_MAX_CONCURRENT_INDEXING, 2), 1, 8),
    localEmbeddingModel: String(env.LOCAL_EMBEDDING_MODEL ?? '').trim(),
    runtimeNumCtx: Math.max(2048, readInt(env.RUNTIME_NUM_CTX, 4096)),
    runtimeMaxCtx: Math.max(4096, readInt(env.RUNTIME_MAX_CTX, 8192)),
    runtimeNumThreads: Math.max(0, readInt(env.RUNTIME_NUM_THREADS, 0)),
    // Cloud provider (Gemini Developer API). Off unless CLOUD_AI_ENABLED=true
    // AND a key is present: with either missing the bot runs exactly as before.
    // The key is read here and nowhere else, never printed, never defaulted.
    cloudAiEnabled: readBool(env.CLOUD_AI_ENABLED, false),
    geminiApiKey: String(env.GEMINI_API_KEY ?? '').trim(),
    geminiModel: String(env.GEMINI_MODEL ?? '').trim() || 'gemini-3.8-flash',
    geminiBaseUrl: (String(env.GEMINI_API_BASE_URL ?? '').trim() || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, ''),
    geminiTimeoutMs: Math.max(2000, readInt(env.GEMINI_TIMEOUT_MS, 30_000)),
    geminiMaxInputChars: Math.max(1000, readInt(env.GEMINI_MAX_INPUT_CHARS, 24_000)),
    geminiMaxOutputTokens: clamp(readInt(env.GEMINI_MAX_OUTPUT_TOKENS, 900), 16, 8192),
    // Reliability of the cloud path: attempts per call, how many calls may be in
    // flight, the pause between starts and the ceiling on retry waiting. All of
    // them are bounded here, not in the client, so a typo in .env cannot turn
    // one reply into an unbounded loop.
    geminiMaxAttempts: clamp(readInt(env.GEMINI_MAX_ATTEMPTS, 4), 1, 5),
    geminiMaxConcurrent: clamp(readInt(env.GEMINI_MAX_CONCURRENT, 2), 1, 4),
    geminiMinIntervalMs: clamp(readInt(env.GEMINI_MIN_INTERVAL_MS, 250), 0, 5000),
    geminiRetryBudgetMs: clamp(readInt(env.GEMINI_RETRY_BUDGET_MS, 15_000), 0, 60_000),
    geminiThinkingLevel: (() => {
      const level = String(env.GEMINI_THINKING_LEVEL ?? 'low').trim().toLowerCase();
      return ['minimal', 'low', 'medium', 'high'].includes(level) ? level : 'low';
    })(),
    // Budget: a paid provider needs a ceiling that a flood cannot cross.
    cloudUserLimit: Math.max(1, readInt(env.CLOUD_USER_LIMIT, 8)),
    cloudUserWindowMs: Math.max(1000, readInt(env.CLOUD_USER_WINDOW_MS, 10 * 60 * 1000)),
    cloudGlobalLimit: Math.max(1, readInt(env.CLOUD_GLOBAL_LIMIT, 60)),
    cloudGlobalWindowMs: Math.max(1000, readInt(env.CLOUD_GLOBAL_WINDOW_MS, 60 * 60 * 1000)),
    kynthara: readKyntharaConfig(env, {
      mainModel: String(env.OLLAMA_MODEL ?? '').trim() || 'qwen3.5:4b',
    }),
  };
}

/**
 * Throws one aggregated, human-readable error for invalid configuration.
 * The token value is never included in the message.
 */
function validateSettings(settings) {
  const errors = [];

  if (!settings.token) {
    errors.push('DISCORD_TOKEN is not set. Copy .env.example to .env and add your bot token.');
  }

  if (!MODES.has(settings.mode)) {
    errors.push(`BOT_MODE must be one of: ${[...MODES].join(', ')} (received "${settings.mode}").`);
  }

  if (settings.mode === 'test') {
    if (!settings.testChannelId) {
      errors.push('BOT_MODE=test requires TEST_CHANNEL_ID. Set it to the test channel ID, or use BOT_MODE=allowlist.');
    } else if (!SNOWFLAKE.test(settings.testChannelId)) {
      errors.push('TEST_CHANNEL_ID does not look like a Discord channel ID (17-20 digits).');
    }
  }

  if (settings.mode === 'allowlist') {
    if (settings.allowedChannelIds.length === 0) {
      errors.push('BOT_MODE=allowlist requires at least one ID in ALLOWED_CHANNEL_IDS.');
    }
    for (const id of settings.allowedChannelIds) {
      if (!SNOWFLAKE.test(id)) {
        errors.push(`ALLOWED_CHANNEL_IDS contains an invalid channel ID: "${id}".`);
      }
    }
  }

  if (settings.replyDelayMin > settings.replyDelayMax) {
    errors.push('REPLY_DELAY_MIN must be less than or equal to REPLY_DELAY_MAX.');
  }

  if (settings.aiEnabled) {
    try {
      const url = new URL(settings.ollamaUrl);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        errors.push('OLLAMA_URL must use http:// or https://.');
      }
    } catch {
      errors.push('OLLAMA_URL is not a valid URL. Example: http://127.0.0.1:11434');
    }

    if (!settings.ollamaModel) {
      errors.push('OLLAMA_MODEL must name an installed Ollama model. Example: qwen2.5:1.5b');
    }
  }

  if (settings.cloudAiEnabled) {
    try {
      const url = new URL(settings.geminiBaseUrl);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') {
        errors.push('GEMINI_API_BASE_URL must use https:// (or http:// for a local proxy).');
      }
    } catch {
      errors.push('GEMINI_API_BASE_URL is not a valid URL. Example: https://generativelanguage.googleapis.com/v1beta');
    }
    if (!settings.geminiModel) {
      errors.push('GEMINI_MODEL must name a model, e.g. gemini-3.8-flash.');
    }
    // A missing key is not a startup error: the owner asked for the bot to keep
    // working without it, so it stays local and says so in the log.
  }

  if (!RESEARCH_MODEL_ID.test(settings.opencodeResearchModel)) {
    errors.push(
      'OPENCODE_RESEARCH_MODEL must use provider/model format, e.g. opencode/deepseek-v4.1-flash-free.',
    );
  }

  if (!SEARCH_PROVIDERS.has(settings.researchSearchProvider)) {
    errors.push(
      `OPENCODE_RESEARCH_SEARCH_PROVIDER must be one of: ${[...SEARCH_PROVIDERS].join(', ')} ` +
      `(received "${settings.researchSearchProvider}").`,
    );
  }

  for (const id of settings.opencodeResearchAllowedUserIds) {
    if (!SNOWFLAKE.test(id)) {
      errors.push(`OPENCODE_RESEARCH_ALLOWED_USER_IDS contains an invalid user ID: "${id}".`);
    }
  }

  if (errors.length > 0) {
    throw new Error(`Invalid configuration:\n- ${errors.join('\n- ')}`);
  }

  return settings;
}

/**
 * Returns a Set of allowed channel IDs, or null when every guild channel is allowed.
 */
function getAllowedChannelIds(settings) {
  if (settings.mode === 'all') return null;
  if (settings.mode === 'test') return new Set([settings.testChannelId]);
  return new Set(settings.allowedChannelIds);
}

function describeSettings(settings) {
  return {
    mode: settings.mode,
    testChannelId: settings.testChannelId || null,
    allowedChannelCount: settings.allowedChannelIds.length,
    replyDelayMs: [settings.replyDelayMin, settings.replyDelayMax],
    userCooldownMs: settings.userCooldownMs,
    channelCooldownMs: settings.channelCooldownMs,
    aiEnabled: settings.aiEnabled,
    localAgentEnabled: settings.localAgentEnabled,
    localAgentMaxSteps: settings.localAgentMaxSteps,
    localAgentMaxToolCalls: settings.localAgentMaxToolCalls,
    localEmbeddingConfigured: Boolean(settings.localEmbeddingModel),
    ollamaUrl: settings.aiEnabled ? settings.ollamaUrl : null,
    ollamaModel: settings.aiEnabled ? settings.ollamaModel : null,
    defaultModel: settings.defaultModel,
    stateFile: settings.stateFile,
    imageUserCooldownMs: settings.imageUserCooldownMs,
    imageGlobalLimit: settings.imageGlobalLimit,
    imageGlobalWindowMs: settings.imageGlobalWindowMs,
    webToolsEnabled: settings.webToolsEnabled,
    webFetchTimeoutMs: settings.webFetchTimeoutMs,
    webFetchMaxBytes: settings.webFetchMaxBytes,
    webCrawlAdminMaxPages: settings.webCrawlAdminMaxPages,
    webCrawlUserMaxPages: settings.webCrawlUserMaxPages,
    opencodeResearchModel: settings.opencodeResearchModel,
    researchSearchProvider: settings.researchSearchProvider,
    researchAllowedUserCount: settings.opencodeResearchAllowedUserIds.length,
    researchMaxConcurrent: settings.researchMaxConcurrent,
    opencodeTimeoutMs: settings.opencodeTimeoutMs,
    tinyfishConfigured: Boolean(settings.tinyfishApiKey),
    // Presence only. The value never leaves loadSettings().
    cloudAi: settings.cloudAiEnabled
      ? {
        enabled: true,
        configured: Boolean(settings.geminiApiKey),
        model: settings.geminiModel,
        userLimit: settings.cloudUserLimit,
        globalLimit: settings.cloudGlobalLimit,
      }
      : { enabled: false, configured: false, model: null },
    tokenConfigured: Boolean(settings.token),
    kynthara: settings.kynthara
      ? { ...describeKyntharaConfig(settings.kynthara), warnings: settings.kynthara.warnings.length }
      : null,
  };
}

module.exports = {
  ENV_PATH,
  MODES,
  SEARCH_PROVIDERS,
  DEFAULT_SEARCH_PROVIDER,
  DEFAULT_RESEARCH_MODEL,
  DEFAULT_RESEARCH_DIR,
  loadSettings,
  validateSettings,
  getAllowedChannelIds,
  describeSettings,
};
