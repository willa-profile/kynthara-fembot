'use strict';

/**
 * Burst detection for one participant in one channel.
 *
 * FemBot answers one generation at a time. When a single person sends four
 * messages in ten seconds, the extra ones are not new information — they are
 * someone talking over a machine that is still working, and saying so
 * immediately is more honest than queueing them silently behind a 20-second
 * generation.
 *
 * This component only measures. It makes no decision about the answer, touches
 * no model, and never mutates request state: it returns a verdict that the
 * message handler may turn into one short interrupt.
 *
 * Identity is a compound key. A channel-wide counter would make four different
 * people talking in the same minute look like one flooder, and would aim the
 * irritation at whoever happened to speak last.
 */

// Monotonic by construction: a wall clock that jumps backwards (NTP, DST, a
// laptop waking up) would otherwise reset every rolling window.
const monotonicMs = () => Number(process.hrtime.bigint() / 1_000_000n);

const DEFAULTS = Object.freeze({
  threshold: 3,              // more than three accepted messages ...
  windowMs: 10_000,          // ... inside this rolling window ...
  interruptCooldownMs: 20_000, // ... and at most one complaint per this period.
  maxEntries: 2_000,
  maxEvents: 24,
  maxSeenIds: 24,
});

class BurstGuard {
  constructor({
    now = monotonicMs,
    threshold = DEFAULTS.threshold,
    windowMs = DEFAULTS.windowMs,
    interruptCooldownMs = DEFAULTS.interruptCooldownMs,
    maxEntries = DEFAULTS.maxEntries,
  } = {}) {
    this.now = typeof now === 'function' ? now : monotonicMs;
    this.threshold = Math.max(1, Math.floor(Number(threshold) || DEFAULTS.threshold));
    this.windowMs = Math.max(1, Number(windowMs) || DEFAULTS.windowMs);
    this.interruptCooldownMs = Math.max(0, Number(interruptCooldownMs ?? DEFAULTS.interruptCooldownMs));
    this.maxEntries = Math.max(1, Math.floor(Number(maxEntries) || DEFAULTS.maxEntries));
    /** @type {Map<string, {events: number[], seenIds: string[], lastInterruptAt: number, lastSeenAt: number}>} */
    this.entries = new Map();
  }

  static key({ guildId = '', channelId = '', userId = '' } = {}) {
    return `${String(guildId)}:${String(channelId)}:${String(userId)}`;
  }

  /**
   * Records one incoming human message and returns what the handler should know.
   *
   * @returns {{count: number, interrupt: boolean, duplicate: boolean, key: string}}
   */
  observe({ guildId = '', channelId = '', userId = '', messageId = '' } = {}) {
    const user = String(userId ?? '');
    // No author means no burst: a message without an identity cannot be
    // attributed, and attributing it to the channel is the defect this exists
    // to avoid.
    if (!user) return { count: 0, interrupt: false, duplicate: false, key: '', admitted: false };

    const key = BurstGuard.key({ guildId, channelId, userId: user });
    const timestamp = this.now();
    let entry = this.entries.get(key);

    if (!entry) {
      // Room is made *before* the record exists, and the answer can be no. A
      // table full of records that are still inside their cooldown must not be
      // shortened to admit a new identity: the identity that was just told to
      // slow down would be free to flood again. The new identity therefore goes
      // untracked (and so cannot trigger an interrupt) until room appears.
      if (!this.makeRoom(timestamp)) {
        return { count: 0, interrupt: false, duplicate: false, key, admitted: false };
      }
      entry = { events: [], seenIds: [], lastInterruptAt: -Infinity, lastSeenAt: timestamp };
      this.entries.set(key, entry);
    }
    entry.lastSeenAt = timestamp;

    // Discord can deliver the same message twice (reconnect, shard resume).
    // A redelivery is not a second message and must not move the count.
    const id = String(messageId ?? '');
    if (id && entry.seenIds.includes(id)) {
      return { count: entry.events.length, interrupt: false, duplicate: true, key, admitted: true };
    }
    if (id) {
      entry.seenIds.push(id);
      if (entry.seenIds.length > DEFAULTS.maxSeenIds) entry.seenIds.shift();
    }

    entry.events.push(timestamp);
    const cutoff = timestamp - this.windowMs;
    while (entry.events.length > 0 && entry.events[0] < cutoff) entry.events.shift();
    if (entry.events.length > DEFAULTS.maxEvents) entry.events.splice(0, entry.events.length - DEFAULTS.maxEvents);

    const count = entry.events.length;
    let interrupt = false;
    if (count > this.threshold) {
      const sinceLast = timestamp - entry.lastInterruptAt;
      // `lastInterruptAt` starts at -Infinity, so the first burst always fires;
      // after that the cooldown decides, which is what keeps a long flood to one
      // complaint per period instead of one per message.
      if (!Number.isFinite(entry.lastInterruptAt) || sinceLast >= this.interruptCooldownMs) {
        interrupt = true;
        entry.lastInterruptAt = timestamp;
      }
    }

    return { count, interrupt, duplicate: false, key, admitted: true };
  }

  /**
   * Records what was just said to this conversation, so the next interrupt is
   * not the same sentence. Bounded to the last few lines per entry.
   */
  rememberReply(key, text) {
    const entry = this.entries.get(String(key ?? ''));
    if (!entry || !text) return;
    entry.replies ??= [];
    entry.replies.push(String(text));
    if (entry.replies.length > 5) entry.replies.shift();
  }

  /** Recently used interrupt texts for one conversation. */
  recentReplies(key) {
    return this.entries.get(String(key ?? ''))?.replies ?? [];
  }

  /** Number of live entries; exposed for tests and for the status command. */
  size() {
    return this.entries.size;
  }

  /**
   * Is this record still inside the interrupt cooldown?
   *
   * The cooldown and the burst window are two different clocks. A record's
   * *events* expire after `windowMs`, but its `lastInterruptAt + cooldownMs` is
   * what stops the next interrupt. Treating the two as one - which the old
   * `sweep()` did - deleted a record whose window had passed while its cooldown
   * was still running, and the next burst then built a fresh record with
   * `lastInterruptAt = -Infinity` and complained immediately.
   */
  isProtected(entry, timestamp = this.now()) {
    if (!entry || !Number.isFinite(entry.lastInterruptAt)) return false;
    // Same boundary the interrupt itself uses: `sinceLast >= cooldown` fires, so
    // the record stops being protected exactly at `lastInterruptAt + cooldown`.
    return timestamp - entry.lastInterruptAt < this.interruptCooldownMs;
  }

  /**
   * Drops records that are neither inside the burst window nor inside a
   * cooldown. A record with an unexpired cooldown stays even when it has no
   * recent events: that is the whole point of the cooldown.
   */
  sweep() {
    const timestamp = this.now();
    for (const [key, entry] of this.entries) {
      const newest = entry.events[entry.events.length - 1];
      const windowExpired = newest === undefined || timestamp - newest >= this.windowMs;
      if (!windowExpired || this.isProtected(entry, timestamp)) continue;
      this.entries.delete(key);
    }
    return this.entries.size;
  }

  /** Records ordered oldest activity first, which is the eviction order. */
  candidatesForEviction(timestamp) {
    return [...this.entries]
      .map(([key, entry]) => ({ key, entry, lastSeenAt: Number(entry.lastSeenAt ?? -Infinity) }))
      .filter(({ entry }) => !this.isProtected(entry, timestamp))
      .sort((left, right) => left.lastSeenAt - right.lastSeenAt);
  }

  /**
   * Makes room for one new record and reports whether it worked.
   *
   * Three steps, cheapest first:
   *   1. reclaim everything `sweep()` would reclaim anyway;
   *   2. evict the least recently active *unprotected* records only - insertion
   *      order was the old policy, and it could throw away the one record whose
   *      cooldown mattered while keeping records that had been idle for minutes;
   *   3. if what is left is all protected and the table is still full, refuse:
   *      the caller leaves the new identity untracked rather than shortening an
   *      existing identity's cooldown.
   */
  makeRoom(timestamp = this.now()) {
    if (this.entries.size < this.maxEntries) return true;

    this.sweep();

    while (this.entries.size >= this.maxEntries) {
      const [oldest] = this.candidatesForEviction(timestamp);
      if (!oldest) return false;
      this.entries.delete(oldest.key);
    }
    return true;
  }

  /** Test/administrative seam: forget one conversation or everything. */
  reset(key = '') {
    if (key) this.entries.delete(key);
    else this.entries.clear();
  }
}

module.exports = { BurstGuard, DEFAULTS, monotonicMs };
