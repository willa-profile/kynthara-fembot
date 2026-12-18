'use strict';

const fs = require('node:fs');
const path = require('node:path');

const SESSION_ID = /^ses_[A-Za-z0-9]+$/;

function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value);
}

function sessionKey({ guildId, channelId, userId } = {}) {
  const guild = guildId ? String(guildId) : 'dm';
  const channel = channelId ? String(channelId) : 'dm';
  const user = userId ? String(userId) : 'unknown';
  return `${guild}:${channel}:${user}`;
}

/**
 * Persistent mapping from (guild, channel, user) to an isolated OpenCode
 * research session. Entries from different Discord users never collide.
 */
class ResearchSessions {
  constructor({ filePath, fsImpl = fs, now = Date.now } = {}) {
    if (!filePath) throw new TypeError('ResearchSessions requires filePath.');
    this.filePath = path.resolve(filePath);
    this.fs = fsImpl;
    this.now = now;
    this.state = this.load();
  }

  load() {
    try {
      const raw = this.fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
        return { sessions: { ...parsed.sessions } };
      }
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // A corrupt file should not prevent the bot from starting.
      }
    }
    return { sessions: {} };
  }

  save() {
    const directory = path.dirname(this.filePath);
    this.fs.mkdirSync(directory, { recursive: true });

    const tempPath = `${this.filePath}.${process.pid}.tmp`;
    this.fs.writeFileSync(tempPath, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');

    try {
      this.fs.renameSync(tempPath, this.filePath);
    } catch {
      try {
        this.fs.unlinkSync(this.filePath);
      } catch {
        // Ignore; the rename below reports the real error.
      }
      this.fs.renameSync(tempPath, this.filePath);
    }

    return this.filePath;
  }

  get(key) {
    const entry = this.state.sessions[key];
    if (!entry || !isValidSessionId(entry.sessionId)) {
      if (entry) {
        delete this.state.sessions[key];
        this.save();
      }
      return null;
    }
    return { ...entry };
  }

  set(key, { sessionId, model, title } = {}) {
    if (!isValidSessionId(sessionId)) {
      throw new TypeError('ResearchSessions.set requires a valid OpenCode session id.');
    }

    this.state.sessions[key] = {
      sessionId,
      model: model ? String(model) : null,
      title: title ? String(title) : null,
      updatedAt: new Date(this.now()).toISOString(),
    };
    this.save();
    return this.get(key);
  }

  reset(key) {
    if (!this.state.sessions[key]) return false;
    delete this.state.sessions[key];
    this.save();
    return true;
  }

  count() {
    return Object.keys(this.state.sessions).length;
  }
}

module.exports = {
  ResearchSessions,
  SESSION_ID,
  isValidSessionId,
  sessionKey,
};
