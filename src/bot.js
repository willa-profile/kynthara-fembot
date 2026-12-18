'use strict';

const path = require('node:path');
const { RequestTrace, formatTrace } = require('./observability/performance');

const {
  Client,
  GatewayIntentBits,
  Events,
  MessageType,
} = require('discord.js');

const { getAllowedChannelIds } = require('./config/settings');
const { FembotGenerator } = require('./generator');
const { ReplyEngine } = require('./ai/reply-engine');
const { OllamaClient } = require('./ai/ollama');
const { GeminiClient } = require('./ai/providers/gemini');
const { AgentOrchestrator } = require('./agent/orchestrator');
const { createAgentToolRegistry } = require('./agent/toolFactory');
const { LocalKnowledgeBase } = require('./knowledge/localKnowledgeBase');
const { enforceEthicalInvariants } = require('./personality/ethicalGuard');
const { BurstGuard } = require('./conversation/burst-guard');
const { composeInterrupt } = require('./conversation/interruptComposer');
const { KyntharaOrchestrator } = require('./kynthara/orchestrator');
const { PlanetRegistry } = require('./kynthara/planetRegistry');
const { ModelManager } = require('./ai/modelManager');
const { StateStore } = require('./storage/stateStore');
const { DanbooruProvider } = require('./images/danbooruProvider');
const { SafebooruProvider } = require('./images/safebooruProvider');
const { FallbackImageProvider } = require('./images/safebooruProvider');
const { OpenCodeClient } = require('./research/opencodeClient');
const { ResearchSessions } = require('./research/researchSessions');
const { ResearchService } = require('./research/researchService');
const { createWebTools } = require('./web');
const { createWebIntelligence } = require('./intelligence');
const {
  buildCommands,
  handleInteraction,
  registerCommands,
  registerGuildCommands,
} = require('./commands');
const { codeBlocks } = require('./ai/coding');
const { CooldownStore } = require('./utils/limits');
const { resolveApplicationOwners } = require('./commands/ownership');

const MISSING_PERMISSION_CODES = new Set(['50001', '50013']);
const UNKNOWN_MESSAGE_CODE = '10008';

// The bot only replies when the message contains this standalone word.
// Lookarounds prevent false triggers inside longer words: the Russian words for
// "feminism" or "femboy" contain the trigger and must not match.
const TRIGGER_WORD = /(?<![\p{L}\p{N}_])(?:фем|fem)(?![\p{L}\p{N}_])/iu;

/**
 * Returns the message text with the trigger word removed, or null when the
 * trigger is absent. A message containing only the trigger word becomes a short
 * greeting instead of an empty question.
 */
function stripTrigger(content) {
  const raw = String(content ?? '').trim();
  const protectedRanges = codeBlocks(raw).map((block) => [block.index, block.index + block.text.length]);
  // CommonMark fences may be indented by up to three spaces; an indented block
  // is still a block, so its trigger-looking text stays protected.
  for (const marker of raw.matchAll(/^[ ]{0,3}```/gm)) {
    if (!protectedRanges.some(([start, end]) => marker.index >= start && marker.index < end)) { protectedRanges.push([marker.index, raw.length]); break; }
  }
  for (const inline of raw.matchAll(/`[^`\n]*`/g)) protectedRanges.push([inline.index, inline.index + inline[0].length]);
  const match = [...raw.matchAll(new RegExp(TRIGGER_WORD.source, 'giu'))].find((item) => !protectedRanges.some(([start, end]) => item.index >= start && item.index < end));
  if (!match) return null;

  const unwrapped = `${raw.slice(0, match.index)} ${raw.slice(match.index + match[0].length)}`;
  if (/[`\n]/.test(raw)) return unwrapped.replace(/^[ \t,;:!?—–-]+/, '').trim() || 'привет';
  const text = unwrapped
    .replace(/\s+/g, ' ')
    .replace(/\s+([,.!?;:…])/g, '$1')
    .replace(/([,;:])\s*[,;:]+/g, '$1')
    .replace(/([,;:])([!?.…])/g, '$2')
    .replace(/^[\s,.;:—–!?…-]+/, '')
    .replace(/[\s,;:—–-]+$/, '')
    .trim();

  return text || 'привет';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function randomInt(min, max) {
  const low = Math.min(min, max);
  const high = Math.max(min, max);
  return low + Math.floor(Math.random() * (high - low + 1));
}

/**
 * Final safety net applied to the exact text handed to Discord.
 *
 * ReplyEngine already checks ethical invariants with full conversation history.
 * This second, cheap pass exists because /agent, command replies and future
 * call sites can reach `sendReply` without going through that path.
 */
function guardOutbound(content, message, logger) {
  if (typeof content !== 'string' || !content) return content;
  const topicText = `${message?.content ?? ''}`;
  const guarded = enforceEthicalInvariants(content, { topicText });
  if (guarded.replaced) {
    logger?.warn?.(`Outbound text replaced by ethical invariant at delivery: ${guarded.rule}.`);
    return guarded.text;
  }
  return content;
}

const DISCORD_MESSAGE_LIMIT = 1900;

/**
 * Splits a long answer for plain-text delivery.
 *
 * Used only when the attachment upload fails: the point is that a long answer
 * is still delivered. Splitting prefers paragraph and sentence boundaries so a
 * code block or a sentence is not cut down the middle where avoidable.
 */
function splitForDiscord(text, limit = DISCORD_MESSAGE_LIMIT) {
  const value = String(text ?? '');
  const parts = [];
  let rest = value;
  while (rest.length > limit) {
    // Prefer a paragraph break, then a line break, then a sentence break. The
    // separator is consumed only when one was actually found: a hard cut at the
    // limit must not advance past it and leave the message one character over.
    let cut = rest.lastIndexOf('\n\n', limit);
    if (cut >= limit * 0.5) {
      cut += 2;
    } else {
      cut = rest.lastIndexOf('\n', limit);
      if (cut >= limit * 0.5) {
        cut += 1;
      } else {
        cut = rest.lastIndexOf('. ', limit);
        cut = cut >= limit * 0.5 ? cut + 2 : limit;
      }
    }
    // A separator that starts in the last character before the limit would push
    // the slice past it; the hard limit wins.
    if (cut > limit) cut = limit;
    parts.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) parts.push(rest);
  const cleaned = parts.filter(Boolean);
  // Never drop tail silently: if the answer needs more messages than we are
  // willing to post, say so in the last one instead of ending mid-thought.
  const MAX_PARTS = 5;
  if (cleaned.length > MAX_PARTS) {
    const kept = cleaned.slice(0, MAX_PARTS);
    const notice = '\n\n…ответ обрезан при доставке: остальная часть не отправлена.';
    // The notice is added after the cut, so the last part must leave room for it.
    kept[MAX_PARTS - 1] = `${kept[MAX_PARTS - 1].slice(0, limit - notice.length).trimEnd()}${notice}`;
    return kept;
  }
  return cleaned;
}

async function sendReply(message, content, logger) {
  // Last mile before Discord: whatever path produced this text, the outbound
  // answer must not approve of mass murder or attribute one stance to an
  // ethnic/religious group. The conversation topic comes from the channel.
  const guarded = guardOutbound(content, message, logger);
  content = guarded;
  const long = content.length > DISCORD_MESSAGE_LIMIT;
  try {
    return await message.reply({
      ...(long ? { content: 'Полный ответ / Full answer — fembot-answer.md', files: [{ attachment: Buffer.from(content, 'utf8'), name: 'fembot-answer.md' }] } : { content }),
      // Never ping @everyone/@here or parse mentions typed by users.
      allowedMentions: { parse: [], repliedUser: false },
    });
  } catch (error) {
    // A failed upload used to drop the whole answer on the floor: the caller
    // got null and the user got silence. Fall back to text before giving up.
    if (long && !(error?.name === 'RateLimitError' || String(error?.code ?? '') === '429')) {
      logger?.warn?.('Attachment delivery failed; falling back to split text.');
      try {
        const chunks = splitForDiscord(content);
        let sent = null;
        for (const [index, chunk] of chunks.entries()) {
          const payload = {
            content: index === 0 ? chunk : `(продолжение ${index + 1}/${chunks.length})\n${chunk}`,
            allowedMentions: { parse: [], repliedUser: false },
          };
          sent = index === 0 ? await message.reply(payload) : await message.channel.send(payload);
        }
        return sent;
      } catch (fallbackError) {
        logger?.error?.('Long answer could not be delivered as text either; nothing was posted.');
        return null;
      }
    }
    const code = String(error?.code ?? '');

    if (code === '429' || error?.name === 'RateLimitError') {
      logger.warn(`Discord rate limit hit in channel ${message.channelId}; discord.js will retry automatically.`);
      return null;
    }

    if (MISSING_PERMISSION_CODES.has(code)) {
      logger.warn(`Missing permissions to reply in channel ${message.channelId} (code ${code}).`);
      return null;
    }

    if (code === UNKNOWN_MESSAGE_CODE) {
      logger.warn('The original message was deleted before the reply was sent.');
      return null;
    }

    logger.error('Discord reply failed; no response delivery claimed.');
    return null;
  }
}

// Bounded, process-local event deduplication; never store message content.
// Keep in-flight IDs until completion even when AI_TIMEOUT_MS is overridden.
const handledMessages = new WeakMap();

/**
 * Sends the one short complaint for a burst. Deliberately fire-and-forget: the
 * message that triggered it still goes through the ordinary path, and the
 * complaint must never wait for, join, or disturb a generation. Nothing here
 * touches the model, the queue, memory or the knowledge base.
 */
function interruptBurst(message, context, burst) {
  const { logger, settings, engine } = context;
  try {
    // Runtime state is read only when an interrupt actually fires (a few times
    // per hour at most), never on the ordinary message path.
    let activeGeneration = false;
    let queueDepth = 0;
    if (engine && typeof engine.getRuntimeStatus === 'function') {
      const status = engine.getRuntimeStatus();
      activeGeneration = Boolean(status?.activeGeneration);
      queueDepth = Number(status?.queueDepth) || 0;
    }
    const displayName = message.member?.displayName || message.author?.username || '';
    const text = composeInterrupt({
      displayName,
      count: burst.count,
      threshold: settings.burstThreshold,
      windowSeconds: Math.round((settings.burstWindowMs ?? 10_000) / 1000),
      activeGeneration,
      queueDepth,
      lang: /[\u0400-\u04ff]/u.test(String(message.content ?? '')) ? 'ru' : 'en',
      seed: Number(String(message.id ?? '').slice(-9)) || 1,
      avoid: context.burstGuard?.recentReplies(burst.key) ?? [],
    });
    if (!text) return;
    context.burstGuard?.rememberReply(burst.key, text);
    // Not awaited: the handler's own work continues, and a slow Discord write
    // never delays the answer to the message that was already admitted.
    Promise.resolve(message.channel.send({ content: text, allowedMentions: { parse: [], repliedUser: false } }))
      .catch((error) => logger?.warn?.(`Burst interrupt not delivered: ${error?.message ?? error}`));
  } catch (error) {
    logger?.warn?.(`Burst interrupt failed: ${error?.message ?? error}`);
  }
}

async function handleMessage(message, context) {
  const handlerStarted = performance.now();
  const queueWaitMs = Math.max(0, performance.now() - (message.createdTimestamp || handlerStarted));
  const { settings, generator, engine, cooldowns, allowedChannels, logger } = context;

  if (!message) return;
  if (message.author?.bot || message.author?.system) return;
  if (message.system || message.webhookId) return;
  if (!message.inGuild()) return;
  if (message.type !== MessageType.Default && message.type !== MessageType.Reply) return;

  if (allowedChannels !== null && !allowedChannels.has(message.channelId)) return;

  const rawText = String(message.content ?? '').trim();
  if (!rawText) return;

  const replyEngine = engine ?? generator;
  let text = stripTrigger(rawText);
  if (text === null) {
    // A short follow-up in an already active model conversation may omit the
    // trigger word. Ordinary channel chatter still requires the trigger.
    const allowed = typeof replyEngine.isFollowUpWithoutTrigger === 'function'
      && replyEngine.isFollowUpWithoutTrigger({
        text: rawText,
        authorId: message.author.id,
        channelId: message.channelId,
        now: new Date(),
      });
    if (!allowed) return;
    text = rawText;
  }

  // Burst accounting happens before the per-user cooldown on purpose: a flood
  // is mostly made of messages the cooldown would drop silently, so counting
  // only what survives the cooldown would make the flood invisible. What is
  // counted is still "a human message addressed to FemBot": bot messages,
  // system messages, webhooks, edits and redeliveries never reach this line.
  const burst = context.burstGuard
    ? context.burstGuard.observe({
      guildId: message.guildId ?? message.guild?.id ?? '',
      channelId: message.channelId ?? '',
      userId: message.author.id,
      messageId: message.id ?? '',
    })
    : null;
  if (burst?.interrupt) interruptBurst(message, context, burst);

  let seen;
  if (message.id) {
    seen = handledMessages.get(cooldowns);
    if (!seen) { seen = new Map(); handledMessages.set(cooldowns, seen); }
    for (const [id, entry] of seen) if (!entry.inFlight && Date.now() - entry.at >= 10 * 60_000) seen.delete(id);
    if (seen.has(message.id)) return;
  }

  const userKey = `user:${message.author.id}:${message.channelId}`;
  if (!cooldowns.tryConsume(userKey, settings.userCooldownMs)) return;

  const channelKey = `channel:${message.channelId}`;
  if (!cooldowns.tryConsume(channelKey, settings.channelCooldownMs)) return;

  if (seen) {
    if (seen.size >= 1000) {
      const oldest = [...seen].find(([, entry]) => !entry.inFlight);
      if (oldest) seen.delete(oldest[0]);
      else { logger.warn('Discord text handler at deduplication capacity; event not admitted.'); await sendReply(message, 'Бот временно занят / Temporarily busy. Попробуй позже / Try again shortly.', logger); return; }
    }
    seen.set(message.id, { at: Date.now(), inFlight: true });
  }
  try {
    const delay = randomInt(settings.replyDelayMin, settings.replyDelayMax);
    if (delay > 0) await sleep(delay);

    let typingTimer = null;

    if (typeof message.channel?.sendTyping === 'function') {
      await message.channel.sendTyping().catch(() => {});
      typingTimer = setInterval(() => {
        message.channel.sendTyping().catch(() => {});
      }, 8_000);
      if (typeof typingTimer.unref === 'function') typingTimer.unref();
    }

    // One trace per message. It records durations and counts only: never the
    // text, the author, the channel or the prompt.
    const trace = new RequestTrace({ label: 'message' });
    trace.record('queue_wait', queueWaitMs);
    let content;
    try {
      content = await replyEngine.generate({
        text,
        authorId: message.author.id,
        authorName: message.member?.displayName || message.author.username,
        channelId: message.channelId,
        // One id per Discord message: the routing record in the log can be tied
        // to exactly one message without logging the message.
        correlationId: message.id,
        trace,
      });
    } catch (error) {
      logger.error(`Rule-based text generation failed; no response claimed. id=${trace.id}`);
      return;
    } finally {
      if (typingTimer) clearInterval(typingTimer);
    }

    trace.begin('discord_delivery');
    try {
      await sendReply(message, content, logger);
    } finally {
      trace.end('discord_delivery');
    }
  } finally {
    if (seen) seen.set(message.id, { at: Date.now(), inFlight: false });
    logger.info(`Discord text runtime ${JSON.stringify({ totalMs: Math.round(performance.now() - handlerStarted) })}`);
    if (typeof trace !== 'undefined' && trace && trace.finish) logger.info(formatTrace(trace.finish()));
  }
}

function reportChannelConfiguration(client, settings, logger) {
  if (settings.mode === 'all') return;

  const ids = settings.mode === 'test' ? [settings.testChannelId] : settings.allowedChannelIds;
  const missing = ids.filter((id) => !client.channels.cache.get(id));

  for (const id of missing) {
    logger.error(
      `Configured channel ${id} is not a channel visible to the bot. ` +
      'Make sure you copied a CHANNEL ID (right-click channel -> Copy Channel ID), not a server ID.',
    );
  }

  if (missing.length > 0) {
    const visible = [...client.channels.cache.values()]
      .filter((channel) => channel.guild && typeof channel.isTextBased === 'function' && channel.isTextBased())
      .slice(0, 15)
      .map((channel) => `#${channel.name} (${channel.id})`);

    if (visible.length > 0) {
      logger.info(`Visible text channels: ${visible.join(', ')}`);
    }
  }
}

function createBot(settings, logger) {
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
    ],
  });

  const generator = new FembotGenerator();
  const stateFile = settings.stateFile || path.resolve(__dirname, '..', 'data', 'state.json');
  const stateStore = new StateStore({ filePath: stateFile });
  const ollama = new OllamaClient({
    baseUrl: settings.ollamaUrl,
    model: settings.ollamaModel,
    timeoutMs: settings.aiTimeoutMs,
    numPredict: settings.aiNumPredict,
    temperature: settings.aiTemperature,
    numCtx: settings.aiNumCtx,
    keepAlive: settings.aiKeepAlive,
  });
  // The cloud provider exists only when it was asked for. No key, no client:
  // the reply engine then routes every turn to the local model, exactly as
  // before this feature existed.
  const gemini = settings.cloudAiEnabled && settings.geminiApiKey
    ? new GeminiClient({
      apiKey: settings.geminiApiKey,
      model: settings.geminiModel,
      baseUrl: settings.geminiBaseUrl,
      timeoutMs: settings.geminiTimeoutMs,
      maxInputChars: settings.geminiMaxInputChars,
      maxOutputTokens: settings.geminiMaxOutputTokens,
      thinkingLevel: settings.geminiThinkingLevel,
      maxAttempts: settings.geminiMaxAttempts,
      maxConcurrent: settings.geminiMaxConcurrent,
      minIntervalMs: settings.geminiMinIntervalMs,
      retryBudgetMs: settings.geminiRetryBudgetMs,
      logger,
    })
    : null;
  if (settings.cloudAiEnabled && !settings.geminiApiKey) {
    logger.warn('CLOUD_AI_ENABLED=true but GEMINI_API_KEY is empty; cloud generation stays off and local replies continue.');
  } else if (gemini) {
    const described = gemini.describe();
    logger.info(`Cloud provider: ${described.model} via ${described.host}; selected turns only, key present.`);
  } else if (settings.geminiApiKey) {
    // The exact shape of the owner's report: a key is configured, the switch is
    // not, and every reply quietly comes from the local model. Warn on this one.
    logger.warn('GEMINI_API_KEY is set but CLOUD_AI_ENABLED is not true: every reply comes from the local model. Set CLOUD_AI_ENABLED=true to route knowledge questions to the cloud.');
  } else {
    // No key and no switch is the documented default, not a problem: say it once
    // at info level so the log still states which provider path this process uses.
    logger.info('Cloud routing is off (CLOUD_AI_ENABLED is not true); replies come from the local model. /cloudtest reports the transport state.');
  }
  let knowledgeBase = null;
  let agentOrchestrator = null;
  let kynthara = null;
  let engine = null;
  const ownerIds = new Set(settings.ownerIds ?? []);
  if (settings.localAgentEnabled !== false) {
    let embeddingModelVerified = false;
    const embed = settings.localEmbeddingModel
      ? async (input, { signal } = {}) => {
        if (!embeddingModelVerified) {
          const installed = await ollama.listModels({ timeoutMs: 1000, signal });
          if (!installed.includes(settings.localEmbeddingModel)) {
            throw new Error(`Configured local embedding model is not installed: ${settings.localEmbeddingModel}; no model was downloaded.`);
          }
          embeddingModelVerified = true;
        }
        return ollama.embed(input, { model: settings.localEmbeddingModel, timeoutMs: 2500, signal });
      }
      : null;
    try {
      knowledgeBase = new LocalKnowledgeBase({ dbPath: settings.knowledgeDbPath, embed });
    } catch (error) {
      logger.warn(`Local knowledge base is unavailable; non-RAG tools remain available (${error?.code ?? 'sqlite-initialization-failed'}).`);
    }
    try {
      const registry = createAgentToolRegistry({ knowledgeBase, getEngine: () => engine });
      agentOrchestrator = new AgentOrchestrator({
        client: ollama,
        registry,
        maxSteps: settings.localAgentMaxSteps,
        maxToolCalls: settings.localAgentMaxToolCalls,
        deadlineMs: settings.localAgentTimeoutMs,
      });
    } catch (error) {
      knowledgeBase?.close?.();
      knowledgeBase = null;
      logger.warn(`Local Agent Core is unavailable; ordinary local replies remain enabled (${error?.code ?? 'initialization-failed'}).`);
    }
  }
  // KYNTHARA is opt-in: when KYNTHARA_MODE=off nothing is allocated beyond the
  // configuration object, and the ordinary fast path stays byte-for-byte the
  // same as before this feature.
  if (settings.kynthara?.enabled && settings.aiEnabled) {
    try {
      kynthara = new KyntharaOrchestrator({
        client: ollama,
        config: settings.kynthara,
        registry: new PlanetRegistry({
          roleModels: settings.kynthara.roleModels,
          primaryModel: settings.kynthara.primaryModel,
        }),
        logger,
      });
    } catch (error) {
      kynthara = null;
      logger.warn(`KYNTHARA is unavailable; ordinary replies stay enabled (${error?.code ?? 'initialization-failed'}).`);
    }
  } else if (settings.kynthara?.enabled && !settings.aiEnabled) {
    logger.warn('KYNTHARA_MODE is enabled but AI_ENABLED=false; KYNTHARA stays off because it needs local Ollama.');
  }

  const modelManager = new ModelManager({
    client: ollama,
    storage: stateStore,
    logger,
    defaultId: settings.defaultModel,
    envModel: settings.ollamaModel,
  });
  const webTools = settings.webToolsEnabled
    ? createWebTools({ settings, logger })
    : null;
  // Web Intelligence needs a fetcher; with WEB_TOOLS_ENABLED=false there is no
  // SSRF-safe one, so the subsystem stays off rather than using raw http.
  const webIntelligence = settings.webIntelEnabled && webTools
    ? createWebIntelligence({ settings, tools: webTools, logger })
    : null;
  if (webTools) {
    // Stated without the value: the contact is sent to every external provider,
    // which an operator should know, but it is not something a log may carry.
    logger.info(`External API contact: ${settings.externalApiContact ? 'configured (sent to external providers in the User-Agent)' : 'not set'}.`);
  }
  if (webIntelligence) {
    const described = webIntelligence.describe();
    logger.info(`Web Intelligence: ${described.mode} route, providers ${described.providers.join(', ') || 'none'}, ${described.limits.timeoutMs} ms budget, ${described.maxRequests} requests max.`);
  } else if (settings.webIntelEnabled && !webTools) {
    logger.warn('WEB_TOOLS_ENABLED is off, so Web Intelligence stays off: retrieval needs the SSRF-safe fetcher.');
  }
  engine = new ReplyEngine({
    generator,
    settings,
    logger,
    client: ollama,
    modelManager,
    agentOrchestrator,
    agentKnowledgeBase: knowledgeBase,
    agentOwners: ownerIds,
    kynthara,
    webIntelligence,
    cloudClient: gemini,
  });
  // Pay the one-time initialization (analyzer/planner/prompt/policy JIT and lazy
  // module loading) at startup rather than on the first user message.
  const warmup = engine.warmup();
  logger?.info?.(`Runtime warmup ${warmup.ok ? 'complete' : 'incomplete'} in ${warmup.ms} ms${warmup.ok ? '' : `: ${warmup.reason}`}`);
  const cooldowns = new CooldownStore();
  const allowedChannels = getAllowedChannelIds(settings);
  const imageProvider = new FallbackImageProvider(
    [new DanbooruProvider(), new SafebooruProvider()],
    { logger },
  );
  const researchClient = new OpenCodeClient({
    bin: settings.opencodeBin,
    model: settings.opencodeResearchModel,
    workspaceDir: settings.opencodeResearchDir,
    searchProvider: settings.researchSearchProvider,
    timeoutMs: settings.opencodeTimeoutMs,
    logger,
  });
  const researchSessions = new ResearchSessions({ filePath: settings.researchSessionsFile });
  const researchService = new ResearchService({
    settings,
    client: researchClient,
    sessions: researchSessions,
    logger,
  });
  const commands = buildCommands({
    modelManager,
    replyEngine: engine,
    kynthara,
    imageProvider,
    settings,
    logger,
    researchService,
    webTools,
    knowledgeBase,
    getOwnerIds: () => [...ownerIds],
  });
  const burstGuard = settings.burstGuardEnabled === false ? null : new BurstGuard({
    threshold: settings.burstThreshold,
    windowMs: settings.burstWindowMs,
    interruptCooldownMs: settings.burstInterruptCooldownMs,
  });

  const context = {
    settings,
    generator,
    engine,
    cooldowns,
    allowedChannels,
    logger,
    modelManager,
    commands,
    burstGuard,
    webIntelligence,
  };

  // Exposed so shutdown can cancel running research subprocesses and close the
  // local knowledge database.
  client.researchService = researchService;
  client.webIntelligence = webIntelligence;
  client.cloudClient = gemini;
  client.knowledgeBase = knowledgeBase;
  client.kyntharaService = kynthara;

  const cleanupTimer = setInterval(() => cooldowns.cleanup(), 10 * 60 * 1000);
  if (typeof cleanupTimer.unref === 'function') cleanupTimer.unref();

  client.once(Events.ClientReady, async (readyClient) => {
    logger.info(
      `Logged in as ${readyClient.user.tag} (${readyClient.user.id}); serving ${readyClient.guilds.cache.size} guild(s).`,
    );
    if (settings.mode === 'test') {
      logger.info(`Reply mode: test; only channel ${settings.testChannelId} is allowed.`);
    } else if (settings.mode === 'allowlist') {
      logger.info(`Reply mode: allowlist; ${allowedChannels.size} channel(s) allowed.`);
    } else {
      logger.warn('Reply mode: ALL guild channels. Make sure this is intentional.');
    }

    logger.info('Reply trigger: a message must contain the standalone word "фем".');

    // Application owner data is absent until it is fetched, and the two shapes
    // (a user-owned application, a team-owned one) are not interchangeable. The
    // resolver fetches once, reads whichever shape came back and reports whether
    // the answer can be trusted; a failure leaves the configured ids in place and
    // grants nobody anything.
    const ownership = await resolveApplicationOwners(readyClient, { settings, logger });
    for (const id of ownership.ids) ownerIds.add(id);
    if (ownership.verified) {
      logger.info(`Application owners resolved (${ownership.kind}): ${ownership.ids.length}.`);
    } else if (ownerIds.size === 0) {
      logger.warn('No bot owner could be verified. Owner-only commands stay closed until BOT_OWNER_IDS is set or the application owner is reachable.');
    }
    reportChannelConfiguration(readyClient, settings, logger);

    try {
      const modelsReady = await modelManager.initialize();
      if (!modelsReady) {
        logger.warn('No supported Ollama model is available; AI replies will use local rules.');
      }
    } catch (error) {
      logger.warn(`Model manager initialization failed: ${error?.message ?? error}`);
    }

    researchService.initialize()
      .then(() => logger.info(`Research workspace ready: ${settings.opencodeResearchDir}`))
      .catch((error) => logger.warn(`Research workspace initialization failed: ${error?.message ?? error}`));

    if (kynthara) {
      kynthara.verifyModels({ timeoutMs: 5_000 })
        .then((result) => {
          if (result?.ok) {
            logger.info(`KYNTHARA role models verified against installed Ollama models (${result.installed} installed, ${result.fallbacks?.length ?? 0} fallback(s)); no model was downloaded.`);
          } else {
            logger.warn(`KYNTHARA could not verify installed Ollama models (${result?.reason ?? 'unknown'}); role models stay unconfirmed.`);
          }
        })
        .catch((error) => logger.warn(`KYNTHARA model verification failed: ${error?.message ?? error}`));
    }

    await registerCommands(readyClient, commands, logger);

    engine.warmUp().catch((error) => {
      logger.warn(`AI initialization failed: ${error?.message ?? error}. Using local rules.`);
    });
  });

  client.on(Events.GuildCreate, (guild) => {
    registerGuildCommands(guild, commands).catch((error) => {
      logger.warn(`Could not register slash commands in new guild ${guild?.id ?? 'unknown'}: ${error?.message ?? error}`);
    });
  });

  client.on(Events.InteractionCreate, (interaction) => {
    handleInteraction(interaction, commands, logger).catch((error) => {
      logger.error('Unhandled slash command error', error);
    });
  });

  client.on(Events.MessageCreate, (message) => {
    handleMessage(message, context).catch((error) => {
      logger.error('Unhandled text message handler error; response delivery not confirmed.');
    });
  });

  client.on(Events.Error, (error) => logger.error('Discord client error', error));
  client.on(Events.Warn, (message) => logger.warn(`Discord client warning: ${message}`));

  if (Events.RateLimit) {
    client.on(Events.RateLimit, (info) => {
      logger.debug(`Rate limit event: ${info?.method ?? '?'} ${info?.path ?? '?'} (global=${Boolean(info?.global)})`);
    });
  }

  client.on(Events.ShardDisconnect, (event, shardId) => {
    logger.warn(`Shard ${shardId} disconnected (code ${event?.code ?? '?'}).`);
  });

  client.on(Events.ShardError, (error, shardId) => {
    logger.error(`Shard ${shardId} error`, error);
  });

  client.once(Events.ShardReady, (shardId) => logger.debug(`Shard ${shardId} ready.`));

  client.once(Events.Invalidated, () => {
    logger.error('Discord session is invalidated. Restart the bot with a valid token.');
  });

  return client;
}

module.exports = { createBot, handleMessage, sendReply, splitForDiscord, randomInt, reportChannelConfiguration, stripTrigger };
