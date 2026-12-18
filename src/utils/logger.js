'use strict';

const { redactSecrets } = require('../security/redact');

const LEVELS = Object.freeze({
  error: 0,
  warn: 1,
  info: 2,
  debug: 3,
});

function formatMeta(meta) {
  if (meta === undefined) return '';
  if (meta instanceof Error) return ` ${meta.stack || meta.message}`;

  if (typeof meta === 'object' && meta !== null) {
    try {
      return ` ${JSON.stringify(meta)}`;
    } catch {
      return ' [unserializable metadata]';
    }
  }

  return ` ${String(meta)}`;
}

/**
 * Minimal timestamped logger. The Discord token is never passed to it.
 */
function createLogger({ level = 'info', stdout = process.stdout, stderr = process.stderr, secrets = [] } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const secretList = (Array.isArray(secrets) ? secrets : [])
    .filter((secret) => typeof secret === 'string' && secret.length > 0);

  function scrub(text) {
    let output = String(text);
    // Configured values are replaced by identity: they are known exactly, and
    // that replacement works even for a value too short to have a recognisable
    // shape. Everything else goes through the shared rules, so a credential that
    // arrives in an error message or a tool diagnostic is redacted as well.
    for (const secret of secretList) output = output.split(secret).join('[REDACTED]');
    return redactSecrets(output).text;
  }

  function write(target, levelName, message, meta) {
    if (LEVELS[levelName] > threshold) return;
    const line = `[${new Date().toISOString()}] [${levelName.toUpperCase()}] ${message}${formatMeta(meta)}\n`;
    target.write(scrub(line));
  }

  return {
    level,
    error(message, meta) {
      write(stderr, 'error', message, meta);
    },
    warn(message, meta) {
      write(stderr, 'warn', message, meta);
    },
    info(message, meta) {
      write(stdout, 'info', message, meta);
    },
    debug(message, meta) {
      write(stdout, 'debug', message, meta);
    },
  };
}

module.exports = { createLogger, LEVELS };
