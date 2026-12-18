'use strict';

/**
 * Minimal client for a local Ollama instance.
 * No cloud requests: the URL defaults to http://127.0.0.1:11434.
 */

const { codeBlocks } = require('./coding');

const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';
const DEFAULT_MODEL = 'qwen3.5:4b';
const DEFAULT_TIMEOUT_MS = 90_000;

function normalizeBaseUrl(input) {
  const value = String(input ?? DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  return value || DEFAULT_BASE_URL;
}

/**
 * Picks the exact model, or a close match such as "qwen3.5" -> "qwen3.5:0.8b".
 */
function resolveModelName(requested, models) {
  const wanted = String(requested ?? '').trim();
  const available = (Array.isArray(models) ? models : []).filter(Boolean);
  if (available.length === 0) return null;

  if (!wanted) {
    return available[0];
  }

  if (available.includes(wanted)) return wanted;

  const family = wanted.split(':')[0];
  return (
    available.find((name) => name.split(':')[0] === family)
    ?? available.find((name) => name.includes(wanted))
    ?? null
  );
}

/**
 * Makes model output safe and short enough for a Discord reply.
 */
function cleanReply(input, { maxChars = 300, maxSentences = 2, preserveFormatting = false, allowedUrls = [] } = {}) {
  let text = String(input ?? '');
  const keepUrl = (url) => allowedUrls.includes(url) ? url : '';
  if (preserveFormatting) {
    // Technical/creative output is not chat decoration. Keep code, indentation,
    // underscores and paragraph structure; Discord mentions remain inert.
    const cleanProse = (part) => part.split(/(`[^`\n]*`)/g).map((piece) => piece.startsWith('`') ? piece
      : piece.replace(/<@[!&]?\d+>|<#\d+>|@(everyone|here)/gi, '').replace(/https?:\/\/[^\s<>()]+/gi, keepUrl)).join('');
    let kept = '';
    let cursor = 0;
    for (const block of codeBlocks(text)) {
      kept += cleanProse(text.slice(cursor, block.index)) + block.text;
      cursor = block.index + block.text.length;
    }
    text = (kept + cleanProse(text.slice(cursor))).replace(/^\s*(?:FemBot|assistant|ассистент|ответ)\s*:\s*/i, '').trim();
    const limit = Math.max(80, Number(maxChars) || 300);
    if (text.length <= limit) return text || null;
    // Do not display a severed code block. The caller can make its one bounded repair.
    return `${text.slice(0, limit - 1).trimEnd()}…`;
  }


  text = text.replace(/```[\s\S]*?```/g, ' ');
  text = text.replace(/<@[!&]?\d+>/g, ' ');
  text = text.replace(/<#\d+>/g, ' ');
  text = text.replace(/@(everyone|here)/gi, ' ');
  text = text.replace(/https?:\/\/[^\s<>()]+/gi, keepUrl);
  text = text.replace(/^\s*(?:FemBot|бот|assistant|ассистент|ответ)\s*(?:→|->|:)\s*/i, '');
  text = text.replace(/[*_`#>]+/g, ' ');
  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/^["'«»]+|["'«»]+$/g, '').trim();

  if (!text) return null;

  // Tiny local models sometimes append several emoji despite the persona rules.
  // Keep only the first pictograph so replies stay clean.
  const pictographs = [...text].filter((char) => /\p{Extended_Pictographic}/u.test(char));
  if (pictographs.length > 1) {
    let kept = 0;
    text = [...text]
      .filter((char) => {
        if (!/\p{Extended_Pictographic}/u.test(char)) return true;
        kept += 1;
        return kept === 1;
      })
      .join('')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Small local models often ramble. Long-form requests opt into more
  // sentences through maxSentences; normal chat stays short.
  const sentenceLimit = Math.max(1, Math.floor(Number(maxSentences) || 2));
  // A dot inside discord.js, versions or abbreviations is not a sentence boundary.
  const sentences = text.match(/.*?[.!?…]+(?=\s|$)/g);
  if (sentences && sentences.length > sentenceLimit) {
    text = sentences.slice(0, sentenceLimit).join(' ').trim();
  }

  const limit = Math.max(80, Number(maxChars) || 300);
  if (text.length > limit) {
    const slice = text.slice(0, limit - 1);
    const sentenceEnd = Math.max(
      slice.lastIndexOf('. '),
      slice.lastIndexOf('! '),
      slice.lastIndexOf('? '),
      slice.lastIndexOf('…'),
    );

    text = sentenceEnd > 0
      ? slice.slice(0, sentenceEnd + 1).trim()
      : `${slice.replace(/\s+\S*$/, '').trimEnd() || slice.trimEnd()}…`;
  }

  return text;
}

class OllamaClient {
  constructor({
    baseUrl = DEFAULT_BASE_URL,
    model = DEFAULT_MODEL,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    numPredict = 120,
    temperature = 0.7,
    numCtx = 4096,
    keepAlive = '10m',
    fetchImpl = globalThis.fetch,
  } = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('The Fetch API is not available. Use Node.js 18.17 or newer.');
    }

    this.baseUrl = normalizeBaseUrl(baseUrl);
    this.model = String(model || DEFAULT_MODEL).trim();
    this.timeoutMs = Math.max(1_000, Number(timeoutMs) || DEFAULT_TIMEOUT_MS);
    this.numPredict = Math.max(16, Number(numPredict) || 120);
    this.temperature = Math.min(2, Math.max(0, Number(temperature) || 0.7));
    this.numCtx = Math.max(512, Number(numCtx) || 4096);
    this.keepAlive = String(keepAlive || '10m');
    this.fetchImpl = fetchImpl;
  }

  async request(path, { method = 'GET', body, timeoutMs = this.timeoutMs, signal = null } = {}) {
    // A decision that arrived before the connection was opened is not a request
    // that failed: say so, and mark it as never dispatched.
    if (signal?.aborted) {
      const cancelled = new Error('Ollama request cancelled before the connection was opened');
      cancelled.code = 'OLLAMA_CANCELLED';
      cancelled.path = path;
      cancelled.abortReason = 'caller';
      cancelled.dispatched = false;
      throw cancelled;
    }
    const controller = new AbortController();
    const abortFromCaller = () => controller.abort();
    signal?.addEventListener('abort', abortFromCaller, { once: true });
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      });

      const data = await response.json().catch((error) => {
        if (controller.signal.aborted || error?.name === 'AbortError') throw error;
        if (!response.ok) return null; // Preserve HTTP status even for a non-JSON error page.
        const failure = new Error('Ollama response body could not be read');
        failure.code = error instanceof SyntaxError ? 'OLLAMA_INVALID_RESPONSE' : 'OLLAMA_CONNECTION';
        failure.path = path;
        throw failure;
      });
      if (!response.ok) {
        // `data.error` is the server's own sentence and is not retained. The
        // status and the category say what happened; the text may quote a prompt.
        const error = new Error(`Ollama HTTP ${response.status}: provider message redacted`);
        error.code = 'OLLAMA_HTTP';
        error.status = response.status;
        error.path = path;
        error.dispatched = true;
        throw error;
      }

      return data;
    } catch (error) {
      if (controller.signal.aborted || error?.name === 'AbortError') {
        const timeout = new Error(`Ollama ${path} request timed out after ${timeoutMs} ms (includes model loading, prompt processing and generation for chat)`);
        timeout.code = 'OLLAMA_TIMEOUT';
        timeout.path = path;
        timeout.timeoutMs = timeoutMs;
        // The socket was opened: the caller cancelled mid-request, or our timer
        // fired. Either way a request existed.
        timeout.dispatched = true;
        timeout.abortReason = signal?.aborted ? 'caller' : 'timeout';
        throw timeout;
      }
      if (!['OLLAMA_HTTP', 'OLLAMA_INVALID_RESPONSE', 'OLLAMA_CONNECTION'].includes(error?.code)) {
        const failure = new Error('Ollama connection failed');
        failure.code = 'OLLAMA_CONNECTION';
        failure.path = path;
        failure.dispatched = true;
        throw failure;
      }
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abortFromCaller);
    }
  }

  async listModels({ timeoutMs = Math.min(this.timeoutMs, 15_000), signal = null } = {}) {
    const data = await this.request('/api/tags', { timeoutMs, signal });
    if (!Array.isArray(data?.models)) {
      const error = new Error('Ollama returned an invalid model list');
      error.code = 'OLLAMA_INVALID_RESPONSE';
      throw error;
    }
    return data.models
      .map((entry) => String(entry?.name ?? '').trim())
      .filter(Boolean);
  }

  /**
   * Checks that Ollama is reachable and that the requested model exists.
   */
  async check(modelName = this.model) {
    const models = await this.listModels();
    const model = resolveModelName(modelName, models);

    if (!model) {
      return {
        ok: false,
        models,
        error: `model "${modelName}" is not installed in Ollama`,
      };
    }

    if (modelName === this.model) this.model = model;
    return { ok: true, model, models };
  }

  /**
   * Loads the model into memory before the first user message. This uses the
   * non-chat generate endpoint, so it does not create a chat request without
   * the canonical system message.
   */
  async warmup({ model = this.model, timeoutMs = Math.max(this.timeoutMs, 120_000) } = {}) {
    await this.request('/api/generate', {
      method: 'POST',
      timeoutMs,
      body: {
        model,
        prompt: 'hi',
        stream: false,
        think: false,
        keep_alive: this.keepAlive,
        options: {
          temperature: 0,
          num_predict: 1,
          num_ctx: this.numCtx,
        },
      },
    });
  }

  /**
   * Best-effort model unload. Used after a model switch so that old and new
   * models are not kept in RAM together on a 16 GB CPU-only machine.
   */
  async unload(model = this.model) {
    await this.request('/api/generate', {
      method: 'POST',
      timeoutMs: Math.min(this.timeoutMs, 15_000),
      body: { model, keep_alive: 0 },
    });
  }

  async embed(input, { model, timeoutMs = this.timeoutMs, signal = null } = {}) {
    const selected = String(model ?? '').trim();
    if (!selected) throw new TypeError('An explicitly configured local embedding model is required');
    const batch = Array.isArray(input);
    const texts = (batch ? input : [input]).map((value) => String(value ?? '').trim());
    if (!texts.length || texts.length > 32 || texts.some((value) => !value || value.length > 8000)) {
      throw new TypeError('Embedding input must contain 1-32 nonempty texts of at most 8000 characters');
    }
    const data = await this.request('/api/embed', {
      method: 'POST',
      timeoutMs,
      signal,
      body: { model: selected, input: batch ? texts : texts[0], truncate: true },
    });
    const vectors = data?.embeddings;
    if (!Array.isArray(vectors) || vectors.length !== texts.length || vectors.some((vector) => !Array.isArray(vector) || vector.length === 0 || vector.some((item) => !Number.isFinite(item)))) {
      const error = new Error('Ollama returned an invalid embedding response');
      error.code = 'OLLAMA_INVALID_RESPONSE';
      throw error;
    }
    return batch ? vectors : vectors[0];
  }

  async chat(messages, {
    model = this.model,
    timeoutMs = this.timeoutMs,
    options = {},
    // Ollama accepts `format: 'json'` as a top-level field. It is optional so
    // every existing caller keeps the old behaviour.
    format = null,
    tools = null,
    signal = null,
    returnDetails = false,
  } = {}) {
    const data = await this.request('/api/chat', {
      method: 'POST',
      timeoutMs,
      signal,
      body: {
        model,
        messages,
        stream: false,
        think: false,
        keep_alive: this.keepAlive,
        ...(format ? { format } : {}),
        ...(Array.isArray(tools) && tools.length ? { tools } : {}),
        options: {
          temperature: this.temperature,
          num_predict: this.numPredict,
          num_ctx: this.numCtx,
          ...options,
        },
      },
    });

    const toolCalls = Array.isArray(data?.message?.tool_calls) ? data.message.tool_calls : [];
    if (!data || typeof data.message?.content !== 'string') {
      const error = new Error('Ollama returned an invalid chat response');
      error.code = 'OLLAMA_INVALID_RESPONSE';
      throw error;
    }
    const content = data.message.content.trim();
    if (!content && toolCalls.length === 0 && data?.message?.thinking) {
      throw new Error('Ollama returned reasoning only; thinking must be disabled');
    }
    if (!content && toolCalls.length === 0) {
      const error = new Error('Ollama returned an invalid chat response');
      error.code = 'OLLAMA_INVALID_RESPONSE';
      throw error;
    }

    // Ollama durations are nanoseconds. Missing/invalid fields stay absent, not zero.
    const metrics = {};
    for (const key of ['total_duration', 'load_duration', 'prompt_eval_duration', 'eval_duration', 'prompt_eval_count', 'eval_count']) {
      if (typeof data[key] === 'number' && Number.isFinite(data[key]) && data[key] >= 0) metrics[key] = data[key];
    }
    if (!returnDetails) return content;
    return {
      text: content,
      ...(toolCalls.length ? { toolCalls } : {}),
      doneReason: data?.done_reason ?? null,
      evalCount: data?.eval_count ?? null,
      metrics,
    };
  }
}

module.exports = {
  DEFAULT_BASE_URL,
  DEFAULT_MODEL,
  DEFAULT_TIMEOUT_MS,
  OllamaClient,
  cleanReply,
  normalizeBaseUrl,
  resolveModelName,
};
