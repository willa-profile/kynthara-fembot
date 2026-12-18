'use strict';

const { redactValue } = require('../security/redact');

const TOOL_NAME = /^[a-z][a-z0-9_]{0,47}$/;
const DEFAULT_MAX_RESULT_CHARS = 6000;

function validateJsonSchema(schema, value, path = '$') {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) throw new TypeError('Invalid tool schema');
  if (schema.type === 'object') {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(`${path} must be an object`);
    const properties = schema.properties ?? {};
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(properties, key) && schema.additionalProperties !== true) throw new TypeError(`${path}.${key} is not allowed`);
    }
    for (const key of schema.required ?? []) if (!Object.hasOwn(value, key)) throw new TypeError(`${path}.${key} is required`);
    for (const [key, child] of Object.entries(properties)) if (Object.hasOwn(value, key)) validateJsonSchema(child, value[key], `${path}.${key}`);
    return;
  }
  if (schema.type === 'string') {
    if (typeof value !== 'string') throw new TypeError(`${path} must be a string`);
    if (schema.minLength && value.length < schema.minLength) throw new TypeError(`${path} is too short`);
    if (schema.maxLength && value.length > schema.maxLength) throw new TypeError(`${path} is too long`);
    if (schema.enum && !schema.enum.includes(value)) throw new TypeError(`${path} is not an allowed value`);
    return;
  }
  if (schema.type === 'integer') {
    if (!Number.isInteger(value)) throw new TypeError(`${path} must be an integer`);
    if (schema.minimum !== undefined && value < schema.minimum) throw new TypeError(`${path} is below the minimum`);
    if (schema.maximum !== undefined && value > schema.maximum) throw new TypeError(`${path} is above the maximum`);
    return;
  }
  if (schema.type === 'boolean' && typeof value !== 'boolean') throw new TypeError(`${path} must be a boolean`);
  if (schema.type === 'array') {
    if (!Array.isArray(value)) throw new TypeError(`${path} must be an array`);
    if (schema.maxItems && value.length > schema.maxItems) throw new TypeError(`${path} has too many items`);
    value.forEach((item, index) => validateJsonSchema(schema.items, item, `${path}[${index}]`));
    return;
  }
  if (schema.type === 'number' && (!Number.isFinite(value) || (schema.minimum !== undefined && value < schema.minimum) || (schema.maximum !== undefined && value > schema.maximum))) throw new TypeError(`${path} must be a valid number`);
  if (!['number', 'null', ''].includes(schema.type) && !['object', 'string', 'integer', 'boolean', 'array'].includes(schema.type)) throw new TypeError(`Unsupported schema type: ${schema.type}`);
}

class ToolRegistry {
  constructor({ maxResultChars = DEFAULT_MAX_RESULT_CHARS, allowlist = null } = {}) {
    this.tools = new Map();
    this.maxResultChars = Math.max(128, Math.min(20_000, Number(maxResultChars) || DEFAULT_MAX_RESULT_CHARS));
    this.allowlist = allowlist ? new Set(allowlist) : null;
  }

  register({ name, description, parameters, execute, access = 'public', timeoutMs = 5000, enabledWhen = null }) {
    if (!TOOL_NAME.test(String(name ?? ''))) throw new TypeError('Tool name must be a lowercase identifier');
    if (this.tools.has(name)) throw new Error(`Tool already registered: ${name}`);
    if (typeof description !== 'string' || !description.trim()) throw new TypeError('Tool description is required');
    if (typeof execute !== 'function') throw new TypeError('Tool execute handler is required');
    if (!['public', 'owner', 'user'].includes(access)) throw new TypeError('Tool access must be public, owner, or user');
    if (!parameters || parameters.type !== 'object' || !parameters.properties || typeof parameters.properties !== 'object') throw new TypeError('Tool parameters must be an object JSON schema');
    if (enabledWhen !== null && typeof enabledWhen !== 'function') throw new TypeError('enabledWhen must be a function');
    this.tools.set(name, Object.freeze({ name, description: description.slice(0, 500), parameters, execute, access, timeoutMs: Math.max(100, Math.min(30_000, Number(timeoutMs) || 5000)), enabledWhen }));
    return this;
  }

  definitions(context = {}) {
    return [...this.tools.values()]
      .filter((tool) => (!this.allowlist || this.allowlist.has(tool.name)) && (!tool.enabledWhen || tool.enabledWhen(context)))
      .map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } }));
  }

  async execute(name, args, context = {}) {
    const tool = this.tools.get(name);
    if (!tool || (this.allowlist && !this.allowlist.has(name)) || (tool.enabledWhen && !tool.enabledWhen(context))) return { ok: false, error: 'Tool is not available.' };
    if (tool.access === 'owner' && !context.isOwner) return { ok: false, error: 'Permission denied.' };
    if (tool.access === 'user' && !context.userId) return { ok: false, error: 'Permission denied.' };
    try {
      validateJsonSchema(tool.parameters, args);
    } catch (error) {
      return { ok: false, error: `Invalid arguments: ${error.message}` };
    }
    if (context.signal?.aborted) return { ok: false, error: 'Tool cancelled.' };
    const remaining = Number.isFinite(Number(context.deadlineAt)) ? Number(context.deadlineAt) - Date.now() : tool.timeoutMs;
    if (remaining <= 0) return { ok: false, error: 'Agent deadline exceeded.' };
    const controller = new AbortController();
    const timeoutMs = Math.max(1, Math.min(tool.timeoutMs, remaining));
    let abortCause = '';
    let rejectTimeout;
    let rejectAbort;
    const timeout = new Promise((resolve, reject) => { rejectTimeout = reject; });
    const aborted = new Promise((resolve, reject) => { rejectAbort = reject; });
    const abortFromCaller = () => {
      abortCause = 'cancelled';
      controller.abort();
      rejectAbort(Object.assign(new Error('Tool cancelled'), { code: 'TOOL_CANCELLED' }));
    };
    context.signal?.addEventListener('abort', abortFromCaller, { once: true });
    if (context.signal?.aborted) abortFromCaller();
    const timer = setTimeout(() => {
      abortCause = 'timeout';
      controller.abort();
      rejectTimeout(Object.assign(new Error('Tool timed out'), { code: 'TOOL_TIMEOUT' }));
    }, timeoutMs);
    try {
      const result = await Promise.race([
        Promise.resolve().then(() => tool.execute(args, { ...context, signal: controller.signal })),
        timeout,
        aborted,
      ]);
      // Redaction happens before serialization, not after: the result is what
      // the model reads, and a tool that quotes a document or a source line can
      // quote a credential with it. The size limit is measured on the redacted
      // form, which is what the model will actually receive.
      const redacted = redactValue(result ?? null);
      const serialized = JSON.stringify(redacted);
      if (serialized.length > this.maxResultChars) return { ok: false, error: 'Tool result exceeded its size limit.' };
      return { ok: true, result: redacted };
    } catch {
      if (abortCause === 'cancelled') return { ok: false, error: 'Tool cancelled.' };
      if (abortCause === 'timeout') return { ok: false, error: 'Tool timed out.' };
      return { ok: false, error: 'Tool failed safely.' };
    } finally {
      clearTimeout(timer);
      context.signal?.removeEventListener('abort', abortFromCaller);
    }
  }
}

module.exports = { DEFAULT_MAX_RESULT_CHARS, ToolRegistry, validateJsonSchema };
