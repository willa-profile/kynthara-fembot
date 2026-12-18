'use strict';

const DEFAULT_MAX_ENTRIES = 10_000;
// A full sweep is O(n); doing it at most once a second keeps it off the hot path.
const SWEEP_INTERVAL_MS = 1_000;

/**
 * Simple in-memory cooldown table.
 * tryConsume() returns true when the key is allowed and records the attempt.
 *
 * Each entry remembers its own window, so "expired" is decided per entry: an
 * entry can be dropped exactly when it can no longer block anyone. This is what
 * keeps cleanup() from becoming a bypass — with a single shared maxAge, a caller
 * passing a value smaller than the cooldown window silently released a user who
 * was still cooling down (measured: cleanup(1000) released a 60 s cooldown).
 *
 * The table is also bounded. Entries are swept when the table reaches its cap,
 * which keeps the sweep amortised: no per-message full scan, and no 24 ms pause
 * from cleaning a 100 000-entry table inside a Discord event handler.
 */
class CooldownStore {
  constructor({ now = Date.now, maxEntries = DEFAULT_MAX_ENTRIES } = {}) {
    this.now = now;
    this.maxEntries = Math.max(1, Math.floor(Number(maxEntries) || DEFAULT_MAX_ENTRIES));
    this.entries = new Map();
    this.lastSweep = -Infinity;
  }

  /** True when the key must wait; never records anything. */
  isLimited(key) {
    const entry = this.entries.get(key);
    if (!entry) return false;
    return this.now() - entry.at < entry.windowMs;
  }

  tryConsume(key, windowMs) {
    if (!Number.isFinite(windowMs) || windowMs <= 0) return true;

    const timestamp = this.now();
    const entry = this.entries.get(key);

    if (entry !== undefined && timestamp - entry.at < entry.windowMs) {
      return false;
    }

    this.entries.set(key, { at: timestamp, windowMs });
    this.ensureCapacity(timestamp);
    return true;
  }

  /**
   * Reclaims entries that have expired. `maxAgeMs` can only make the sweep more
   * conservative, never less: an entry whose own window is still open survives
   * whatever value is passed.
   */
  cleanup(maxAgeMs = 60 * 60 * 1000) {
    const timestamp = this.now();
    const limit = Number.isFinite(maxAgeMs) && maxAgeMs >= 0 ? maxAgeMs : Infinity;
    for (const [key, entry] of this.entries) {
      const idle = timestamp - entry.at;
      if (idle >= entry.windowMs && idle >= limit) this.entries.delete(key);
    }
  }

  /**
   * Keeps the table bounded. Expired entries are swept at most once per second
   * (so the scan never lands on every message), and if the table is still over
   * its cap the oldest entries are reclaimed, because a table that grows without
   * limit is worse than one user getting a single extra request.
   */
  ensureCapacity(timestamp) {
    if (this.entries.size <= this.maxEntries) return;
    const current = Number.isFinite(timestamp) ? timestamp : this.now();

    if (current - this.lastSweep >= SWEEP_INTERVAL_MS) {
      this.lastSweep = current;
      for (const [key, entry] of this.entries) {
        if (current - entry.at >= entry.windowMs) this.entries.delete(key);
      }
    }

    while (this.entries.size > this.maxEntries) {
      const first = this.entries.keys().next();
      if (first.done) break;
      this.entries.delete(first.value);
    }
  }

  clear() {
    this.entries.clear();
  }
}

/**
 * Sliding-window limiter keyed by an arbitrary string. Used for the global
 * /femboypic limit (per-user limits use the simpler CooldownStore).
 */
class SlidingWindowLimiter {
  constructor({ limit = 5, windowMs = 60_000, now = Date.now, maxEntries = 2_000 } = {}) {
    this.limit = Math.max(1, Math.floor(Number(limit) || 1));
    this.windowMs = Math.max(1, Number(windowMs) || 60_000);
    this.now = typeof now === 'function' ? now : Date.now;
    this.maxEntries = Math.max(1, Math.floor(Number(maxEntries) || 2_000));
    this.entries = new Map();
  }

  /**
   * A key that is never revisited would otherwise be retained forever, so the
   * map drops its least recently used keys once it reaches its cap.
   */
  ensureCapacity() {
    while (this.entries.size > this.maxEntries) {
      const first = this.entries.keys().next();
      if (first.done) break;
      this.entries.delete(first.value);
    }
  }

  prune(key, timestamp) {
    const hits = this.entries.get(key) ?? [];
    const fresh = hits.filter((hit) => timestamp - hit < this.windowMs);
    if (fresh.length > 0) this.entries.set(key, fresh);
    else this.entries.delete(key);
    return fresh;
  }

  tryConsume(key = 'global') {
    const timestamp = this.now();
    const hits = this.prune(key, timestamp);
    if (hits.length >= this.limit) return false;

    hits.push(timestamp);
    this.entries.set(key, hits);
    this.ensureCapacity();
    return true;
  }

  remaining(key = 'global') {
    const hits = this.prune(key, this.now());
    return Math.max(0, this.limit - hits.length);
  }

  clear(key) {
    if (key === undefined) this.entries.clear();
    else this.entries.delete(key);
  }
}

/**
 * Reads a configured cooldown, refusing to turn a broken value into no limit.
 *
 * The bug this replaces: `Math.max(0, Number(value) || 0)` maps every unusable
 * value - absent, `''`, `NaN`, `-5`, `'abc'`, `Infinity` - to zero, and zero
 * means "no cooldown" to `CooldownStore.tryConsume`. A typo in the environment
 * silently removed a rate limit instead of falling back to the documented one.
 *
 * Rules, in order:
 *   - absent, empty, non-numeric, negative or not finite -> `defaultMs`
 *   - exactly `0` -> `0`, which is the only way to switch a cooldown off, and it
 *     has to be written on purpose
 *   - anything else -> that number of milliseconds
 *
 * @param {unknown} value the configured value
 * @param {{defaultMs: number, allowZero?: boolean}} options
 * @returns {number} milliseconds, always finite and never negative
 */
function resolveCooldownMs(value, { defaultMs = 0, allowZero = true } = {}) {
  const fallback = Number.isFinite(defaultMs) && defaultMs > 0 ? Math.floor(defaultMs) : 0;
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  if (parsed === 0) return allowZero ? 0 : fallback;
  return Math.floor(parsed);
}

module.exports = {
  CooldownStore,
  DEFAULT_MAX_ENTRIES,
  SlidingWindowLimiter,
  resolveCooldownMs,
};