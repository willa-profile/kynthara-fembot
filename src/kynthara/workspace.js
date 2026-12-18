'use strict';

const { ERROR_CODES, kyntharaError } = require('./constants');

/**
 * Cognitive Workspace — the single, bounded scratchpad of one KYNTHARA request.
 *
 * Everything an ephemeral planet produces lives here and nowhere else:
 * there is no database, no file, no global cache and no background update.
 * `destroy()` is mandatory and idempotent; after it every read and write
 * throws, which is what makes "no thinking between requests" enforceable
 * rather than a convention.
 *
 * Entries are plain JSON-ish records:
 *   { id, kind, role, cycle, model, text, data, at }
 * Text is truncated at write time so a single runaway planet cannot blow up
 * the Sun's final prompt.
 */
class CognitiveWorkspace {
  constructor({
    requestId,
    question = '',
    limits = {},
    startedAt = Date.now(),
    maxEntries = 24,
    maxTextChars = 2_400,
    maxDigestChars = 1_800,
    now = Date.now,
  } = {}) {
    this.requestId = String(requestId ?? '').slice(0, 80) || 'kynthara-request';
    this.question = String(question ?? '').slice(0, 2_000);
    this.limits = { ...limits };
    this.startedAt = Number(startedAt) || Date.now();
    this.now = typeof now === 'function' ? now : Date.now;
    this.maxEntries = Math.max(4, Math.min(64, Number(maxEntries) || 24));
    this.maxTextChars = Math.max(40, Math.min(8_000, Number(maxTextChars) || 2_400));
    this.maxDigestChars = Math.max(200, Math.min(8_000, Number(maxDigestChars) || 1_800));
    this.entries = [];
    this.sequence = 0;
    this.destroyed = false;
    this.destroyedAt = null;
  }

  assertLive() {
    if (this.destroyed) {
      throw kyntharaError(ERROR_CODES.WORKSPACE_DESTROYED, 'KYNTHARA cognitive workspace is destroyed');
    }
  }

  /** Appends one bounded entry. Returns it, or null on overflow. */
  write({ kind, role = null, cycle = 0, model = null, text = '', data = null } = {}) {
    this.assertLive();
    const cleanKind = String(kind ?? 'note').trim().slice(0, 32) || 'note';
    const cleanText = String(text ?? '').slice(0, this.maxTextChars);
    if (this.entries.length >= this.maxEntries) {
      // Keep the newest material: drop the oldest low-value entry first.
      const index = this.entries.findIndex((entry) => entry.kind !== 'question' && entry.kind !== 'fault');
      if (index === -1) return null;
      this.entries.splice(index, 1);
    }
    this.sequence += 1;
    const entry = Object.freeze({
      id: `w${this.sequence}`,
      kind: cleanKind,
      role: role ? String(role).slice(0, 24) : null,
      cycle: Math.max(0, Number(cycle) || 0),
      model: model ? String(model).slice(0, 96) : null,
      text: cleanText,
      data: data && typeof data === 'object' ? Object.freeze({ ...data }) : null,
      at: this.now(),
    });
    this.entries.push(entry);
    return entry;
  }

  /** All entries of one planet role, newest last. */
  forRole(role) {
    this.assertLive();
    const wanted = String(role ?? '');
    return this.entries.filter((entry) => entry.role === wanted);
  }

  /** Entries written during a specific inter-agent cycle. */
  forCycle(cycle) {
    this.assertLive();
    return this.entries.filter((entry) => entry.cycle === Number(cycle));
  }

  list() {
    this.assertLive();
    return [...this.entries];
  }

  /**
   * Compact, deterministic digest for the Sun's synthesis prompt.
   * Newest entries win the character budget; it is never allowed to grow
   * beyond maxDigestChars.
   */
  digest({ roles = null, includeKinds = null, maxChars = this.maxDigestChars } = {}) {
    this.assertLive();
    const wantedRoles = roles ? new Set(roles.map(String)) : null;
    const wantedKinds = includeKinds ? new Set(includeKinds.map(String)) : null;
    const selected = this.entries.filter((entry) => (
      (!wantedRoles || (entry.role && wantedRoles.has(entry.role)))
      && (!wantedKinds || wantedKinds.has(entry.kind))
    ));
    const lines = [];
    let used = 0;
    for (const entry of [...selected].reverse()) {
      const label = [entry.role, entry.kind].filter(Boolean).join('/') || entry.kind;
      const line = `[${label}] ${String(entry.text ?? '').replace(/\s+/g, ' ').trim()}`;
      if (used + line.length + 1 > maxChars) {
        const room = maxChars - used - 1;
        if (room > 80) lines.unshift(`${line.slice(0, room - 1)}…`);
        break;
      }
      lines.unshift(line);
      used += line.length + 1;
    }
    return lines.join('\n').slice(0, maxChars);
  }

  get size() {
    return this.entries.length;
  }

  /**
   * Destroys all workspace data in place. Idempotent; safe to call from a
   * `finally` block, from a cancellation handler and again on shutdown.
   */
  destroy() {
    if (this.destroyed) return false;
    this.destroyed = true;
    this.destroyedAt = this.now();
    this.entries.length = 0;
    this.question = '';
    this.limits = {};
    this.sequence = 0;
    return true;
  }
}

module.exports = { CognitiveWorkspace };
