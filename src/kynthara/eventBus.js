'use strict';

/**
 * Minimal, synchronous event bus for one KYNTHARA request.
 *
 * It exists so the Discord layer can follow a live session without the
 * orchestrator knowing about Discord. It is process-local, holds no history
 * and is destroyed with the session — there is no background subscription
 * and no cross-request state.
 */
class KyntharaEventBus {
  constructor({ now = Date.now, maxListeners = 8 } = {}) {
    this.now = typeof now === 'function' ? now : Date.now;
    this.maxListeners = Math.max(1, Math.min(32, Number(maxListeners) || 8));
    this.listeners = new Set();
    this.counts = new Map();
    this.closed = false;
  }

  on(handler) {
    if (this.closed || typeof handler !== 'function') return () => {};
    if (this.listeners.size >= this.maxListeners) return () => {};
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  /**
   * Emits a structured event. Listener exceptions are swallowed: a slow UI
   * handler must never break the orchestrator or a cancelled request.
   */
  emit(type, payload = {}) {
    if (this.closed) return;
    const name = String(type ?? 'event').slice(0, 40);
    this.counts.set(name, (this.counts.get(name) ?? 0) + 1);
    const event = Object.freeze({ type: name, at: this.now(), ...payload });
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // UI problems never propagate into the intelligence system.
      }
    }
  }

  /** Structural summary only: names and counts, never payloads. */
  summary() {
    return Object.fromEntries([...this.counts.entries()]);
  }

  close() {
    this.closed = true;
    this.listeners.clear();
  }
}

module.exports = { KyntharaEventBus };
