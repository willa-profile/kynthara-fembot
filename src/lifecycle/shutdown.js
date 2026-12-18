'use strict';

/**
 * Process lifecycle: signal handling and bounded shutdown.
 *
 * Shutdown must never hang the process. Every resource is released inside its
 * own guard, the whole sequence has a deadline, and a second signal exits
 * immediately instead of being ignored.
 */

const DEFAULT_TIMEOUT_MS = 8000;

/**
 * Builds an idempotent shutdown function.
 *
 * @param {object} resources
 * @param {Array<{name: string, release: () => (void|Promise<void>)}>} resources.steps
 * @param {{info: Function, warn: Function}} resources.logger
 * @param {number} [resources.timeoutMs]
 * @param {() => void} [resources.exit] - Injectable for tests.
 */
function createShutdown({ steps = [], logger, timeoutMs = DEFAULT_TIMEOUT_MS, exit = () => process.exit(0) }) {
  let state = 'idle';
  const stepList = Array.isArray(steps) ? steps : [];

  return async function shutdown(signal = 'shutdown') {
    if (state !== 'idle') {
      // A second signal while draining means "stop waiting". Without this the
      // operator has no way to force an exit once the first handler is running.
      logger?.warn?.(`Received ${signal} again while shutting down; exiting immediately.`);
      exit();
      return false;
    }
    state = 'running';
    logger?.info?.(`Received ${signal}; shutting down.`);

    let timedOut = false;
    let timer;
    const deadline = new Promise((resolve) => {
      // Deliberately not unref'd: the deadline must fire even when every other
      // handle has already gone quiet, otherwise shutdown can still hang.
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, timeoutMs);
    });

    const drain = async () => {
      for (const step of stepList) {
        if (timedOut) return;
        if (!step || typeof step.release !== 'function') {
          logger?.warn?.(`Skipping invalid shutdown step (${step?.name ?? 'unnamed'}).`);
          continue;
        }
        try {
          await step.release();
        } catch (error) {
          // One failing resource must not prevent the rest from closing.
          logger?.warn?.(`Error while releasing ${step.name}.`, error);
        }
      }
    };

    try {
      await Promise.race([drain(), deadline]);
      state = timedOut ? 'timed-out' : 'done';
      if (timedOut) logger?.warn?.(`Shutdown exceeded ${timeoutMs}ms; continuing with a forced exit.`);
      return !timedOut;
    } catch (error) {
      state = 'failed';
      logger?.warn?.('Shutdown failed unexpectedly.', error);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  };
}

function installSignalHandlers({ shutdown, logger, exit = () => process.exit(0) }) {
  // Both signals stay registered: the shutdown function owns idempotency, so
  // the second Ctrl-C reaches it and forces an immediate exit.
  const run = (signal) => Promise.resolve()
    .then(() => shutdown(signal))
    .catch((error) => {
      if (logger?.warn) {
        logger.warn(`Signal handler ${signal} failed during shutdown.`, error);
      } else {
        process.stderr.write(`Signal handler ${signal} failed during shutdown: ${error?.stack || error}\n`);
      }
    })
    .finally(exit);
  const onSigint = () => run('SIGINT');
  const onSigterm = () => run('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  return {
    uninstall() {
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
    },
  };
}

module.exports = { createShutdown, installSignalHandlers, DEFAULT_TIMEOUT_MS };
