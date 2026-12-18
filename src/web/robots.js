'use strict';

const { TtlCache } = require('../utils/cache');

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function patternToRegex(pattern) {
  const raw = String(pattern ?? '');
  if (!raw) return null;

  const anchored = raw.endsWith('$');
  const source = anchored ? raw.slice(0, -1) : raw;
  if (!source) return anchored ? /^$/ : null;

  const parts = source.split('*').map(escapeRegex);
  return new RegExp(`^${parts.join('.*')}${anchored ? '$' : ''}`);
}

function parseRobots(text) {
  const groups = [];
  let current = null;
  let inAgentBlock = false;

  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;

    const colon = line.indexOf(':');
    if (colon === -1) continue;

    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();

    if (field === 'user-agent') {
      if (!current || !inAgentBlock) {
        current = { agents: [], rules: [], crawlDelay: 0 };
        groups.push(current);
      }
      if (value) current.agents.push(value.toLowerCase());
      inAgentBlock = true;
      continue;
    }

    if (!current) {
      current = { agents: ['*'], rules: [], crawlDelay: 0 };
      groups.push(current);
    }

    if (field === 'allow' || field === 'disallow') {
      // An empty Disallow means "allow everything", so it is not a rule.
      if (value) current.rules.push({ allow: field === 'allow', pattern: value });
      inAgentBlock = false;
      continue;
    }

    if (field === 'crawl-delay') {
      const seconds = Number(value.replace(',', '.'));
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelay = seconds;
      inAgentBlock = false;
      continue;
    }

    inAgentBlock = false;
  }

  return groups;
}

function selectGroup(groups, userAgentToken = 'uwu_fembot') {
  const token = String(userAgentToken || '').toLowerCase();
  const valid = Array.isArray(groups) ? groups : [];

  let best = null;
  let bestLength = -1;

  for (const group of valid) {
    for (const agent of group.agents) {
      if (!agent || agent === '*') continue;
      if (token.includes(agent) || agent.includes(token)) {
        if (agent.length > bestLength) {
          best = group;
          bestLength = agent.length;
        }
      }
    }
  }

  if (best) return best;

  const wildcardGroups = valid.filter((group) => group.agents.includes('*'));
  if (wildcardGroups.length === 0) return { agents: ['*'], rules: [], crawlDelay: 0 };

  return {
    agents: ['*'],
    rules: wildcardGroups.flatMap((group) => group.rules),
    crawlDelay: Math.max(0, ...wildcardGroups.map((group) => group.crawlDelay || 0)),
  };
}

function isPathAllowed(path, rules = []) {
  const target = String(path || '/') || '/';
  let best = null;

  for (const rule of rules) {
    const regex = rule.regex || patternToRegex(rule.pattern);
    if (!regex || !regex.test(target)) continue;

    const length = String(rule.pattern ?? '').length;
    if (!best || length > best.length || (length === best.length && rule.allow)) {
      best = { length, allow: Boolean(rule.allow) };
    }
  }

  return best ? best.allow : true;
}

class RobotsPolicy {
  constructor({
    fetchRobots,
    userAgentToken = 'uwu_fembot',
    ttlMs = 60 * 60 * 1000,
    now = Date.now,
    cache = null,
  } = {}) {
    if (typeof fetchRobots !== 'function') {
      throw new TypeError('RobotsPolicy requires a fetchRobots function.');
    }

    this.fetchRobots = fetchRobots;
    this.userAgentToken = userAgentToken;
    this.now = typeof now === 'function' ? now : Date.now;
    this.ttlMs = Math.max(0, Number(ttlMs) || 0);
    this.cache = cache || new TtlCache({ ttlMs: this.ttlMs, maxEntries: 200, now: this.now });
  }

  async check(url) {
    const parsed = new URL(url);
    const origin = parsed.origin;

    let entry = this.cache.get(origin);
    if (!entry) {
      entry = await this.load(origin);
      this.cache.set(origin, entry, this.ttlMs);
    }

    const path = `${parsed.pathname}${parsed.search}`;
    let allowed = true;
    if (entry.disallowAll) allowed = false;
    else if (!entry.allowAll) allowed = isPathAllowed(path, entry.rules);

    return {
      allowed,
      crawlDelayMs: Math.max(0, Number(entry.crawlDelay) * 1000 || 0),
      origin,
      reason: entry.reason,
    };
  }

  async load(origin) {
    let response;
    try {
      response = await this.fetchRobots(origin);
    } catch {
      return { disallowAll: true, reason: 'robots-unavailable', crawlDelay: 0 };
    }

    const status = Number(response?.status) || 0;

    // A reachable robots.txt that is not 2xx is handled conservatively:
    // 401/403 and 5xx block crawling, ordinary 4xx means "no restrictions".
    if (status === 401 || status === 403) {
      return { disallowAll: true, reason: 'robots-forbidden', crawlDelay: 0 };
    }
    if (status >= 500 || status === 0) {
      return { disallowAll: true, reason: 'robots-unavailable', crawlDelay: 0 };
    }
    if (status >= 400) {
      return { allowAll: true, reason: 'robots-missing', crawlDelay: 0 };
    }

    const groups = parseRobots(response?.text ?? '');
    const group = selectGroup(groups, this.userAgentToken);

    return {
      allowAll: false,
      disallowAll: false,
      rules: group.rules,
      crawlDelay: group.crawlDelay || 0,
      reason: 'robots-parsed',
    };
  }
}

module.exports = {
  RobotsPolicy,
  isPathAllowed,
  parseRobots,
  patternToRegex,
  selectGroup,
};
