'use strict';

const { WEB_CODES } = require('../web/errors');

/**
 * Failures that say something about the provider's health.
 *
 * Only these cool a provider down. They describe the connection or the service:
 * the network, a timeout, name resolution, a rate limit, a 5xx.
 */
const PROVIDER_FAILURE_CODES = new Set([
  WEB_CODES.NETWORK,
  WEB_CODES.TIMEOUT,
  WEB_CODES.DNS,
  WEB_CODES.HTTP,
  WEB_CODES.RATE_LIMITED,
]);

/**
 * Failures that describe one request, not the provider.
 *
 * A blocked host, a private address, a body over the size limit or a redirect
 * loop are properties of the URL that was asked for. If any of them disabled the
 * provider, one bad link - or one user pasting `http://127.0.0.1` - would take
 * anime search offline for every other user for ten minutes. The next request
 * with a normal query is untouched by it.
 */
const REQUEST_FAILURE_CODES = new Set([
  WEB_CODES.BLOCKED_HOST,
  WEB_CODES.BLOCKED_IP,
  WEB_CODES.TOO_MANY_REDIRECTS,
  WEB_CODES.TOO_LARGE,
  WEB_CODES.INVALID_URL,
  WEB_CODES.NOT_FOUND,
  WEB_CODES.PARSE,
  WEB_CODES.UNSUPPORTED_CONTENT,
]);

/** The union, kept exported for callers that only need "did something fail". */
const FAILURE_CODES = new Set([...PROVIDER_FAILURE_CODES, ...REQUEST_FAILURE_CODES]);

/**
 * Tries providers in order. A blocked or unavailable source falls through to
 * the next one, but invalid input is reported immediately.
 *
 * A provider is skipped for a while only after a failure that describes its
 * health (`PROVIDER_FAILURE_CODES`). A failure that belongs to the request keeps
 * the provider available for the next query - and a `Retry-After` from the
 * provider extends the cooldown to the time it asked for, so the bot does not
 * come back early to a service that said "wait".
 */
class FallbackAnimeProvider {
  constructor(providers, {
    logger = null,
    failureTtlMs = 10 * 60 * 1000,
    now = Date.now,
  } = {}) {
    const list = Array.isArray(providers) ? providers.filter(Boolean) : [];
    if (list.length === 0) {
      throw new TypeError('FallbackAnimeProvider requires at least one provider.');
    }
    this.providers = list;
    this.logger = logger;
    this.failureTtlMs = Math.max(0, Number(failureTtlMs) || 0);
    this.now = typeof now === 'function' ? now : Date.now;
    this.disabledUntil = new Map();
  }

  /**
   * How long a provider stays out of rotation after this failure.
   *
   * The configured TTL is the floor. A provider that answered `429` with
   * `Retry-After` is honoured for as long as it asked, even when that is longer
   * than the floor: coming back early to a service that said "wait" is how a
   * short limit becomes a long ban.
   */
  cooldownFor(error) {
    const base = Math.max(0, this.failureTtlMs);
    const requested = Number(error?.retryAfterMs);
    const retryAfter = Number.isFinite(requested) ? Math.max(0, Math.min(60 * 60 * 1000, requested)) : 0;
    return Math.max(base, retryAfter);
  }

  /** Test/diagnostic hook: is this provider currently out of rotation? */
  isCoolingDown(provider) {
    return (this.disabledUntil.get(provider) || 0) > this.now();
  }

  async search(query, type = 'anime', { signal = null } = {}) {
    let lastError = null;
    let attempted = 0;
    let completed = false;

    for (const provider of this.providers) {
      if (!provider || typeof provider.search !== 'function') continue;

      const disabledUntil = this.disabledUntil.get(provider) || 0;
      if (disabledUntil > this.now()) continue;

      if (signal?.aborted) break;

      attempted += 1;
      try {
        const items = await provider.search(query, type, { signal });
        if (Array.isArray(items)) {
          completed = true;
          if (items.length > 0) return items;
        }
      } catch (error) {
        if (error?.code === WEB_CODES.INVALID_INPUT) throw error;
        if (error?.code === WEB_CODES.ABORTED) throw error;
        lastError = error;

        const cooldownMs = PROVIDER_FAILURE_CODES.has(error?.code) ? this.cooldownFor(error) : 0;
        if (cooldownMs > 0) this.disabledUntil.set(provider, this.now() + cooldownMs);

        if (this.logger && typeof this.logger.debug === 'function') {
          this.logger.debug(
            `Anime provider ${provider.constructor?.name || 'unknown'} failed: ${error?.message ?? error}`,
          );
        }
      }
    }

    if (completed) return [];
    if (lastError) throw lastError;
    if (attempted === 0) {
      const error = new Error('Every anime provider is temporarily unavailable.');
      error.code = WEB_CODES.NETWORK;
      throw error;
    }
    return [];
  }
}

module.exports = {
  FAILURE_CODES,
  FallbackAnimeProvider,
  PROVIDER_FAILURE_CODES,
  REQUEST_FAILURE_CODES,
};

