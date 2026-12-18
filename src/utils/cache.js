'use strict';

/**
 * A detached copy of a cached value.
 *
 * Cached API payloads are shared between callers: the same object handed to two
 * of them lets one consumer's in-place edit change what the other sees, and lets
 * a single mutation poison every later cache hit. JSON is the shape these
 * caches hold, so the copy is structural and cheap. `structuredClone` is used
 * when available because it also handles dates and buffers.
 */
function cloneValue(value) {
  if (value === null || typeof value !== 'object') return value;
  if (typeof globalThis.structuredClone === 'function') {
    try {
      return globalThis.structuredClone(value);
    } catch {
      // Fall through to the JSON copy for values structuredClone rejects.
    }
  }
  try {
    return JSON.parse(JSON.stringify(value));
  } catch {
    return value;
  }
}

/**
 * Small in-memory TTL cache. Used to be polite to free APIs and avoid
 * repeating an identical request within a few minutes.
 *
 * With `isolate: true`, both `set` and `get` copy the value, so the cache never
 * shares an object with a caller: mutating a returned payload cannot change the
 * stored entry, and two callers cannot see each other's edits.
 */
class TtlCache {
  constructor({ ttlMs = 5 * 60 * 1000, maxEntries = 200, now = Date.now, isolate = false } = {}) {
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
    this.maxEntries = Math.max(1, Math.floor(Number(maxEntries) || 1));
    this.now = typeof now === 'function' ? now : Date.now;
    this.isolate = Boolean(isolate);
    this.entries = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;

    if (entry.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }

    return this.isolate ? cloneValue(entry.value) : entry.value;
  }

  set(key, value, ttlMs = this.ttlMs) {
    const ttl = Math.max(0, Number(ttlMs) || 0);
    if (ttl === 0) {
      this.entries.delete(key);
      return value;
    }

    if (this.entries.size >= this.maxEntries && !this.entries.has(key)) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }

    // Stored detached as well: the caller keeps its own object and may edit it.
    this.entries.set(key, {
      value: this.isolate ? cloneValue(value) : value,
      expiresAt: this.now() + ttl,
    });
    return value;
  }

  delete(key) {
    return this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
  }
}

module.exports = { TtlCache, cloneValue };
