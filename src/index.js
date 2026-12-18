'use strict';

const { loadSettings, validateSettings, describeSettings } = require('./config/settings');
const { createLogger } = require('./utils/logger');
const { createShutdown, installSignalHandlers } = require('./lifecycle/shutdown');

function redact(text, token) {
  const value = String(text ?? '');
  if (!token) return value;
  return value.split(token).join('[REDACTED]');
}

// Credentials the logger must scrub from every line it writes. Listing them in
// one exported place makes the coverage testable: a new provider key that is
// forgotten here is a leak waiting for the first error message that echoes it.
function secretValues(settings = {}) {
  return [settings.token, settings.geminiApiKey, settings.tinyfishApiKey]
    .filter((value) => typeof value === 'string' && value.length > 0);
}

function explainLoginError(error, token) {
  const name = String(error?.name ?? 'Error');
  const code = String(error?.code ?? '');
  const message = redact(error?.message ?? 'Unknown error', token);
  const haystack = `${name} ${code} ${message}`.toLowerCase();

  if (haystack.includes('tokeninvalid') || haystack.includes('invalid token') || code === '401') {
    return 'Discord rejected DISCORD_TOKEN. Check that the token belongs to the FemBot application and has not been regenerated.';
  }

  if (
    haystack.includes('disallowed intent') ||
    haystack.includes('usedisallowedintents') ||
    haystack.includes('4014')
  ) {
    return [
      'Discord rejected the gateway connection because a privileged intent is disabled.',
      'Enable it in Discord Developer Portal: Applications -> FemBot -> Bot ->',
      'Privileged Gateway Intents -> Message Content Intent, then restart the bot.',
    ].join(' ');
  }

  if (
    haystack.includes('enotfound') ||
    haystack.includes('etimedout') ||
    haystack.includes('econnrefused') ||
    haystack.includes('econnreset') ||
    haystack.includes('fetch failed') ||
    haystack.includes('network')
  ) {
    return 'Could not reach Discord. Check the network connection, DNS, VPN/proxy, and firewall settings.';
  }

  if (haystack.includes('disallowed') || haystack.includes('intent')) {
    return 'Discord rejected the requested gateway intents. Check Guilds, GuildMessages, and Message Content Intent in the Developer Portal.';
  }

  return `Discord login failed: ${name}: ${message}`;
}

async function main() {
  let settings;
  try {
    settings = loadSettings();
  } catch (error) {
    // No secrets are included in configuration errors produced here.
    console.error(redact(error?.message ?? error, process.env.DISCORD_TOKEN));
    process.exitCode = 1;
    return;
  }

  // Every value that must never reach a log line is listed in secretValues().
  // The Gemini key and the TinyFish key are provider credentials: they are not
  // the Discord token, but a leaked log line is a leaked credential all the same.
  const logger = createLogger({
    level: settings.logLevel,
    secrets: secretValues(settings),
  });

  let createBot;
  try {
    validateSettings(settings);
  } catch (error) {
    logger.error(redact(error.message, settings.token));
    process.exitCode = 1;
    return;
  }

  logger.info('Starting FemBot.', describeSettings(settings));
  for (const warning of settings.kynthara?.warnings ?? []) logger.warn(`KYNTHARA configuration: ${warning}`);

  try {
    ({ createBot } = require('./bot'));
  } catch (error) {
    if (error?.code === 'MODULE_NOT_FOUND') {
      logger.error(
        'Missing dependencies (discord.js and/or dotenv). Run "npm install" inside the fembot directory first.',
      );
      process.exitCode = 1;
      return;
    }
    throw error;
  }

  const client = createBot(settings, logger);

  const shutdown = createShutdown({
    logger,
    steps: [
      { name: 'research jobs', release: () => client.researchService?.cancelAll?.() },
      { name: 'KYNTHARA sessions', release: () => client.kyntharaService?.cancelAll?.('shutdown') },
      { name: 'the local knowledge database', release: () => client.knowledgeBase?.close?.() },
      { name: 'the Discord client', release: () => client.destroy() },
    ],
  });

  const signals = installSignalHandlers({ shutdown });
  process.once('exit', () => signals.uninstall());

  process.on('unhandledRejection', (error) => {
    logger.error('Unhandled promise rejection', error);
  });
  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', error);
    process.exitCode = 1;
  });

  try {
    await client.login(settings.token);
    logger.info('Login accepted; waiting for the gateway READY event.');
  } catch (error) {
    logger.error(explainLoginError(error, settings.token));
    process.exitCode = 1;
    await client.destroy().catch(() => {});
  }
}

if (require.main === module) {
  main().catch((error) => {
    // Last-resort safety net. Do not print the token.
    console.error('Fatal startup error:', redact(error?.message ?? error, process.env.DISCORD_TOKEN));
    process.exitCode = 1;
  });
}

module.exports = { main, explainLoginError, secretValues };
