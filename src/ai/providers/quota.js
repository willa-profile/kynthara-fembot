'use strict';

/**
 * Cloud request quota.
 *
 * The local model is bounded by the CPU: one generation at a time, and the
 * queue makes a flood visible. A cloud call is bounded by money, and a flood
 * there is silent until the invoice arrives. So the cloud path gets its own
 * budget, checked before any request leaves the machine:
 *
 *   - per user, inside a sliding window (one person cannot spend the allowance);
 *   - globally, inside a longer window (a raid cannot either).
 *
 * Both counters are bounded maps with per-entry expiry, so the limiter itself
 * cannot grow without limit. Nothing here is a security boundary: AEGIS decides
 * what may be said, this only decides how often a paid provider may be asked.
 */

const DEFAULT_MAX_KEYS = 2_000;

class CloudQuota {
  constructor({
    userLimit = 8,
    userWindowMs = 10 * 60 * 1000,
    globalLimit = 60,
    globalWindowMs = 60 * 60 * 1000,
    now = Date.now,
    maxKeys = DEFAULT_MAX_KEYS,
  } = {}) {
    this.userLimit = Math.max(1, Math.floor(Number(userLimit) || 8));
    this.userWindowMs = Math.max(1_000, Number(userWindowMs) || 10 * 60 * 1000);
    this.globalLimit = Math.max(1, Math.floor(Number(globalLimit) || 60));
    this.globalWindowMs = Math.max(1_000, Number(globalWindowMs) || 60 * 60 * 1000);
    this.now = typeof now === 'function' ? now : Date.now;
    this.maxKeys = Math.max(16, Math.floor(Number(maxKeys) || DEFAULT_MAX_KEYS));

    this.users = new Map();
    this.global = [];
    this.refused = 0;
    this.granted = 0;
  }

  prune(at) {
    // Per-user entries expire on their own window; the table is swept only when
    // it is over its cap, so the common path stays a single Map lookup.
    for (const [key, entry] of this.users) {
      if (at - entry.at >= this.userWindowMs) this.users.delete(key);
    }
  }

  /**
   * Reserves one cloud call.
   *
   * @returns {{allowed: boolean, reason?: string, retryInMs?: number}}
   *   `allowed` is false with a reason when the budget is exhausted. A refusal
   *   never frees a slot; a granted call always consumes one, so a caller that
   *   crashes mid-request still paid for it.
   */
  consume({ userId = '', now = this.now() } = {}) {
    const key = String(userId || 'anonymous');
    const at = this.now();
    const entry = this.users.get(key);
    const withinWindow = entry && at - entry.at < this.userWindowMs;

    if (withinWindow && entry.count >= this.userLimit) {
      this.refused += 1;
      return {
        allowed: false,
        reason: 'user-limit',
        retryInMs: Math.max(0, this.userWindowMs - (at - entry.at)),
      };
    }

    // The global window is a timestamp list, trimmed from the front.
    while (this.global.length > 0 && at - this.global[0] >= this.globalWindowMs) this.global.shift();
    if (this.global.length >= this.globalLimit) {
      this.refused += 1;
      return {
        allowed: false,
        reason: 'global-limit',
        retryInMs: Math.max(0, this.globalWindowMs - (at - this.global[0])),
      };
    }

    if (withinWindow) entry.count += 1;
    else this.users.set(key, { at, count: 1 });
    this.global.push(at);
    this.granted += 1;

    if (this.users.size > this.maxKeys) this.prune(at);
    return { allowed: true };
  }

  /** Read-only view for status output. Contains no user identifier. */
  status(now = this.now()) {
    const active = [...this.users.values()].filter((entry) => now - entry.at < this.userWindowMs);
    return {
      userLimit: this.userLimit,
      userWindowMs: this.userWindowMs,
      globalLimit: this.globalLimit,
      globalWindowMs: this.globalWindowMs,
      activeUsers: active.length,
      usedInGlobalWindow: this.global.filter((at) => now - at < this.globalWindowMs).length,
      granted: this.granted,
      refused: this.refused,
    };
  }
}

module.exports = { CloudQuota };
