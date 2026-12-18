'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const { CODES, ResearchError } = require('./errors');

const SESSION_ID = /^ses_[A-Za-z0-9]+$/;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const MAX_STDERR_CHARS = 64 * 1024;
const CATALOG_TIMEOUT_MS = 30_000;

/**
 * Extracts top-level JSON objects from mixed text such as the output of
 * `opencode models --verbose`, where each model id line is followed by a JSON
 * object.
 */
function parseJsonObjects(text) {
  const objects = [];
  const source = String(text ?? '');
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];

    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }

    if (char === '"') {
      inString = true;
      continue;
    }

    if (char === '{') {
      if (depth === 0) start = index;
      depth += 1;
    } else if (char === '}') {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start !== -1) {
        const slice = source.slice(start, index + 1);
        try {
          objects.push(JSON.parse(slice));
        } catch {
          // Ignore malformed fragments; catalog parsing is best effort.
        }
        start = -1;
      }
    }
  }

  return objects;
}

function parseModelCatalog(text) {
  return parseJsonObjects(text).filter(
    (entry) => entry && typeof entry.id === 'string' && typeof entry.providerID === 'string',
  );
}

function parseModelList(text) {
  const models = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || /\s/.test(trimmed)) continue;

    const match = /^([a-z0-9][a-z0-9_.-]*)\/(.+)$/i.exec(trimmed);
    if (!match) continue;

    const providerID = match[1];
    const id = match[2].trim();
    if (!id) continue;

    models.push({ id, providerID });
  }
  return models;
}

/**
 * A model is accepted only when the actual catalog marks it as free:
 * provider `opencode`, an explicit "-free" identifier (or "Free" in the
 * display name), and every cost field at zero when cost data is available.
 * OpenCode 2 `models` output has no cost metadata, so an explicit "-free"
 * catalog id is the source of truth there. Paid Zen/Go models and unlabelled
 * zero-cost entries are never accepted.
 */
function isFreeModel(entry) {
  if (!entry || String(entry.providerID ?? '') !== 'opencode') return false;

  const id = String(entry.id ?? '');
  const name = String(entry.name ?? '');
  const explicitlyFree = /(?:^|[-_/])free(?:$|[-_])/i.test(id) || /\bfree\b/i.test(name);
  if (!explicitlyFree) return false;

  // Cost metadata is absent in OpenCode 2's plain catalog listing.
  if (!entry.cost || typeof entry.cost !== 'object') return true;

  const cost = entry.cost;
  const cache = cost.cache && typeof cost.cache === 'object' ? cost.cache : {};
  return [cost.input, cost.output, cache.read, cache.write]
    .map((value) => Number(value ?? 0))
    .every((value) => value === 0);
}

function defaultKillTree(pid) {
  if (!pid) return;
  spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
    windowsHide: true,
    stdio: 'ignore',
  });
}

class OpenCodeClient {
  constructor({
    bin = '',
    model,
    workspaceDir,
    searchProvider = 'parallel',
    timeoutMs = 300_000,
    maxOutputBytes = MAX_OUTPUT_BYTES,
    logger = null,
    env = process.env,
    platform = process.platform,
    fsImpl = fs,
    spawnImpl = spawn,
    spawnSyncImpl = spawnSync,
    killTreeImpl = defaultKillTree,
  } = {}) {
    if (!model) throw new TypeError('OpenCodeClient requires a model.');
    if (!workspaceDir) throw new TypeError('OpenCodeClient requires workspaceDir.');

    this.config = {
      bin: String(bin ?? '').trim(),
      model,
      workspaceDir: path.resolve(workspaceDir),
      searchProvider,
      timeoutMs: Math.max(1000, Number(timeoutMs) || 300_000),
      maxOutputBytes: Math.max(1024, Number(maxOutputBytes) || MAX_OUTPUT_BYTES),
    };
    this.logger = logger;
    this.env = env;
    this.platform = platform;
    this.fs = fsImpl;
    this.spawnImpl = spawnImpl;
    this.spawnSyncImpl = spawnSyncImpl;
    this.killTreeImpl = killTreeImpl;
    this._resolvedBin = null;
  }

  get versionMajor() {
    return this._versionMajor;
  }

  candidates() {
    const list = [];
    const appData = this.env.APPDATA || '';
    const localAppData = this.env.LOCALAPPDATA || '';

    if (appData) {
      list.push(path.join(appData, 'npm', 'node_modules', 'opencode-ai', 'bin', 'opencode.exe'));
      list.push(path.join(
        appData, 'npm', 'node_modules', 'opencode-ai', 'node_modules',
        'opencode-windows-x64', 'bin', 'opencode.exe',
      ));
    }
    if (localAppData) {
      list.push(path.join(localAppData, 'Programs', 'opencode', 'opencode.exe'));
    }
    if (this.env.USERPROFILE) {
      list.push(path.join(this.env.USERPROFILE, 'scoop', 'shims', 'opencode.exe'));
    }

    return list;
  }

  findOnPath(name) {
    if (this.platform === 'win32') {
      for (const executable of [`${name}.exe`, name]) {
        let result;
        try {
          result = this.spawnSyncImpl('where.exe', [executable], {
            encoding: 'utf8',
            windowsHide: true,
            env: this.env,
          });
        } catch {
          continue;
        }
        if (!result || result.status !== 0 || !result.stdout) continue;

        for (const rawLine of String(result.stdout).split(/\r?\n/)) {
          const candidate = rawLine.trim();
          if (!candidate) continue;
          if (/\.exe$/i.test(candidate) && this.fs.existsSync(candidate)) return candidate;

          // npm installs .cmd/.ps1 shims; the real executable is a sibling.
          if (/\.(cmd|ps1)$/i.test(candidate)) {
            const derived = path.join(
              path.dirname(candidate), 'node_modules', 'opencode-ai', 'bin', 'opencode.exe',
            );
            if (this.fs.existsSync(derived)) return derived;
          }
        }
      }
      return null;
    }

    try {
      const result = this.spawnSyncImpl('which', [name], { encoding: 'utf8', env: this.env });
      if (result && result.status === 0 && result.stdout) {
        const candidate = String(result.stdout).split(/\r?\n/)[0].trim();
        if (candidate && this.fs.existsSync(candidate)) return candidate;
      }
    } catch {
      // Ignore; the caller reports a clear setup error.
    }
    return null;
  }

  resolveBinary() {
    if (this._resolvedBin) return this._resolvedBin;

    const configured = this.config.bin;
    if (configured) {
      if (/\.(cmd|ps1)$/i.test(configured)) {
        throw new ResearchError(
          CODES.BIN_MISSING,
          'OPENCODE_BIN points to a .cmd/.ps1 shim. Point it to the real opencode.exe instead.',
        );
      }
      if (this.fs.existsSync(configured)) {
        return this.remember(configured);
      }
      if (!configured.includes('/') && !configured.includes('\\')) {
        const found = this.findOnPath(configured);
        if (found) return this.remember(found);
      }
      throw new ResearchError(
        CODES.BIN_MISSING,
        `OPENCODE_BIN was set to "${configured}", but that file does not exist.`,
      );
    }

    for (const candidate of this.candidates()) {
      if (this.fs.existsSync(candidate)) {
        return this.remember(candidate);
      }
    }

    const found = this.findOnPath('opencode');
    if (found) return this.remember(found);

    throw new ResearchError(
      CODES.BIN_MISSING,
      'Could not locate the OpenCode executable. Set OPENCODE_BIN to the full path of opencode.exe.',
    );
  }

  remember(bin) {
    this._resolvedBin = bin;
    this._versionMajor = this.detectVersion(bin);
    return bin;
  }

  /**
   * OpenCode 1.x and 2.x differ in catalog flags and in whether `run` accepts
   * `--dir`. Detect the major version once so both installations work.
   */
  detectVersion(bin) {
    let result;
    try {
      result = this.spawnSyncImpl(bin, ['--version'], {
        encoding: 'utf8',
        windowsHide: true,
        env: this.env,
        timeout: 15_000,
      });
    } catch {
      return null;
    }
    if (!result || result.status !== 0) return null;

    const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
    return match ? Number(match[1]) : null;
  }

  buildEnv() {
    const env = { ...this.env };
    const provider = String(this.config.searchProvider ?? '').trim().toLowerCase();

    if (provider) {
      env.OPENCODE_WEBSEARCH_PROVIDER = provider;
      env.WEBSEARCH_PROVIDER = provider;
    }

    // dotenv already populates process.env, but pass the key explicitly so the
    // child always sees it even if the bot is embedded with a custom env.
    if (provider === 'tinyfish') {
      if (this.env.TINYFISH_API_KEY) env.TINYFISH_API_KEY = this.env.TINYFISH_API_KEY;
    } else {
      // Never hand a TinyFish key to a different search provider.
      delete env.TINYFISH_API_KEY;
    }

    return env;
  }

  buildArgs({ message, sessionId, title } = {}) {
    const args = [
      'run',
      '--format', 'json',
      '--agent', 'plan',
      '--model', this.config.model,
    ];

    // OpenCode 1.x accepts --dir; 2.x does not and uses the process cwd. The
    // cwd is always the isolated workspace, so isolation is identical.
    if (this._versionMajor === null || this._versionMajor === undefined || this._versionMajor < 2) {
      args.push('--dir', this.config.workspaceDir);
    }

    if (title) args.push('--title', String(title).slice(0, 200));
    if (sessionId) args.push('--session', sessionId);
    args.push(String(message ?? ''));

    return args;
  }

  killChild(child) {
    if (!child) return;
    try {
      child.kill();
    } catch {
      // The process may have already exited.
    }
    if (this.platform === 'win32' && child.pid) {
      try {
        this.killTreeImpl(child.pid);
      } catch {
        // Best effort only; never surface kill failures to Discord.
      }
    }
  }

  mapFailure(text, stderr = '', exitCode = null) {
    const haystack = `${String(text ?? '')}\n${String(stderr ?? '')}`.toLowerCase();

    // TinyFish-specific failures must be reported as search problems, not as a
    // generic free-tier denial or a paid fallback opportunity.
    if (
      (haystack.includes('tinyfish') || haystack.includes('websearch') || haystack.includes('web search'))
      && (
        haystack.includes('api key')
        || haystack.includes('apikey')
        || haystack.includes('credential')
        || haystack.includes('unauthorized')
        || haystack.includes('not configured')
        || haystack.includes('missing')
        || /\b40[13]\b/.test(haystack)
      )
    ) {
      return new ResearchError(CODES.SEARCH_UNAVAILABLE, 'TinyFish search credentials or access are unavailable.', {
        details: { exitCode },
      });
    }
    if (
      (haystack.includes('tinyfish') || haystack.includes('websearch') || haystack.includes('web search'))
      && (haystack.includes('429') || haystack.includes('rate limit') || haystack.includes('too many'))
    ) {
      return new ResearchError(CODES.SEARCH_RATE_LIMITED, 'TinyFish search is rate limited.', { details: { exitCode } });
    }
    if (haystack.includes('search provider') && (haystack.includes('not supported') || haystack.includes('unsupported'))) {
      return new ResearchError(CODES.SEARCH_UNSUPPORTED, 'The configured search provider is not supported.', {
        details: { exitCode },
      });
    }
    if (haystack.includes('freetiererror') || haystack.includes('free tier') || /\b403\b/.test(haystack)) {
      return new ResearchError(CODES.FREE_TIER, 'OpenCode returned a free-tier denial.', { details: { exitCode } });
    }
    if (
      haystack.includes('rate limit')
      || haystack.includes('ratelimit')
      || haystack.includes('too many requests')
      || /\b429\b/.test(haystack)
    ) {
      return new ResearchError(CODES.RATE_LIMITED, 'OpenCode model is rate limited.', { details: { exitCode } });
    }
    if (
      haystack.includes('not authenticated') ||
      haystack.includes('unauthorized') ||
      haystack.includes('login') ||
      /\b401\b/.test(haystack)
    ) {
      return new ResearchError(CODES.AUTH_REQUIRED, 'OpenCode authentication is required.', { details: { exitCode } });
    }
    if (haystack.includes('session') && (haystack.includes('not found') || haystack.includes('invalid'))) {
      return new ResearchError(CODES.SESSION_INVALID, 'The OpenCode session is invalid.', { details: { exitCode } });
    }
    if (
      haystack.includes('model') &&
      (haystack.includes('not found') || haystack.includes('unavailable') || haystack.includes('does not exist'))
    ) {
      return new ResearchError(CODES.MODEL_MISSING, 'The configured model is unavailable.', { details: { exitCode } });
    }
    if (haystack.includes('enoent')) {
      return new ResearchError(CODES.BIN_MISSING, 'The OpenCode executable could not be started.', { details: { exitCode } });
    }

    return new ResearchError(CODES.OPENCODE_FAILED, 'OpenCode failed.', { details: { exitCode } });
  }

  async listModels() {
    const bin = this.resolveBinary();

    // OpenCode 1.x exposes cost metadata through `models --verbose`. OpenCode
    // 2.x only prints provider/id lines, so its explicit "-free" ids are used.
    if (this._versionMajor !== null && this._versionMajor >= 2) {
      const plain = await this.runCapture(bin, ['models'], CATALOG_TIMEOUT_MS);
      if (plain.code !== 0) {
        throw new ResearchError(CODES.MODEL_CATALOG, 'Could not read the OpenCode model catalog.', {
          details: { exitCode: plain.code },
        });
      }
      return parseModelList(plain.stdout);
    }

    const verbose = await this.runCapture(bin, ['models', '--verbose'], CATALOG_TIMEOUT_MS);
    if (verbose.code !== 0) {
      throw new ResearchError(CODES.MODEL_CATALOG, 'Could not read the OpenCode model catalog.', {
        details: { exitCode: verbose.code },
      });
    }
    return parseModelCatalog(verbose.stdout);
  }

  async verifyModel(model = this.config.model) {
    const models = await this.listModels();
    const found = models.find(
      (entry) => `${entry.providerID}/${entry.id}` === model || entry.id === model,
    );
    if (!found) return { available: false, free: false, model: null };
    return { available: true, free: isFreeModel(found), model: found };
  }

  runCapture(bin, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = this.spawnImpl(bin, args, {
          cwd: this.config.workspaceDir,
          env: this.buildEnv(),
          windowsHide: true,
          shell: false,
          // OpenCode 2 can wait on an inherited stdin pipe. It never needs
          // interactive input for `run` or catalog lookups.
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        reject(new ResearchError(CODES.OPENCODE_FAILED, 'Could not start OpenCode.', { cause: error }));
        return;
      }

      let stdout = '';
      let stderr = '';
      let finished = false;
      let timer = null;

      const finish = (fn, value) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        fn(value);
      };

      timer = setTimeout(() => {
        this.killChild(child);
        finish(reject, new ResearchError(CODES.TIMEOUT, 'OpenCode catalog lookup timed out.'));
      }, timeoutMs);

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => {
          if (stdout.length < MAX_OUTPUT_BYTES) stdout += chunk.toString('utf8');
        });
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => {
          if (stderr.length < MAX_STDERR_CHARS) stderr += chunk.toString('utf8');
        });
      }
      child.on('error', (error) => {
        finish(reject, new ResearchError(CODES.OPENCODE_FAILED, 'Could not start OpenCode.', { cause: error }));
      });
      child.on('close', (code) => {
        finish(resolve, { code, stdout, stderr });
      });
    });
  }

  run({ message, sessionId, title, signal } = {}) {
    const text = String(message ?? '').trim();
    if (!text) {
      return Promise.reject(new ResearchError(CODES.INVALID_INPUT, 'Empty research query.'));
    }

    let bin;
    try {
      bin = this.resolveBinary();
    } catch (error) {
      return Promise.reject(error);
    }

    const args = this.buildArgs({ message: text, sessionId, title });

    let child;
    try {
      child = this.spawnImpl(bin, args, {
        cwd: this.config.workspaceDir,
        env: this.buildEnv(),
        windowsHide: true,
        shell: false,
        // OpenCode 2 can wait on an inherited stdin pipe. It never needs
        // interactive input for `run`.
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      return Promise.reject(new ResearchError(CODES.OPENCODE_FAILED, 'Could not start OpenCode.', { cause: error }));
    }

    return new Promise((resolve, reject) => {
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let outputBytes = 0;
      let sessionIdOut = null;
      const messageText = new Map();
      let lastTextMessageId = null;
      let eventError = null;
      let finished = false;
      let aborted = false;
      let abortReason = null;
      let timer = null;

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        if (signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const fail = (error) => {
        if (finished) return;
        finished = true;
        cleanup();
        this.killChild(child);
        reject(error);
      };

      const succeed = (value) => {
        if (finished) return;
        finished = true;
        cleanup();
        resolve(value);
      };

      const onAbort = () => {
        aborted = true;
        abortReason = 'cancelled';
        this.killChild(child);
      };

      if (signal) {
        if (signal.aborted) {
          aborted = true;
          abortReason = 'cancelled';
        } else if (typeof signal.addEventListener === 'function') {
          signal.addEventListener('abort', onAbort, { once: true });
        }
      }

      timer = setTimeout(() => {
        aborted = true;
        abortReason = 'timeout';
        this.killChild(child);
      }, this.config.timeoutMs);

      const processLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;

        let event;
        try {
          event = JSON.parse(trimmed);
        } catch {
          return;
        }
        if (!event || typeof event !== 'object') return;

        if (typeof event.sessionID === 'string' && SESSION_ID.test(event.sessionID)) {
          sessionIdOut = event.sessionID;
        }

        const part = event.part;
        if (part && typeof part === 'object') {
          if (part.type === 'text' && typeof part.text === 'string') {
            const messageId = String(
              part.messageID ?? event.messageID ?? 'unknown-message',
            );
            const previous = messageText.get(messageId) ?? '';
            messageText.set(
              messageId,
              previous + (previous && !previous.endsWith('\n') ? '\n\n' : '') + part.text,
            );
            lastTextMessageId = messageId;
          } else if (part.type === 'tool') {
            const toolName = String(part.tool ?? '').toLowerCase();
            const stateMetadata = part.state?.metadata;
            // OpenCode 1 exposes provider at state.metadata.provider; OpenCode 2
            // nests it as state.metadata.metadata.provider.
            const provider = String(
              stateMetadata?.metadata?.provider
              ?? stateMetadata?.provider
              ?? '',
            ).trim().toLowerCase();
            const configured = String(this.config.searchProvider ?? '').trim().toLowerCase();

            // Never allow a silent switch to a paid search provider.
            if (
              (toolName === 'websearch' || toolName === 'web_search')
              && provider
              && configured
              && provider !== configured
            ) {
              eventError = `search-provider-mismatch:${provider}`;
              this.killChild(child);
              return;
            }

            if (toolName === 'websearch' && part.state?.status === 'error') {
              const rawError = part.state?.error;
              eventError = typeof rawError === 'string'
                ? rawError
                : rawError?.message
                  ?? rawError?.data?.message
                  ?? 'web search failed';
              this.killChild(child);
              return;
            }
          }
        }

        if (event.type === 'error') {
          const data = event.error && typeof event.error === 'object' ? event.error : {};
          const message = data.message || (data.data && data.data.message) || event.message;
          if (message) eventError = String(message);
        }
      };

      const onStdout = (chunk) => {
        outputBytes += chunk.length;
        if (outputBytes > this.config.maxOutputBytes) {
          fail(new ResearchError(CODES.OUTPUT_TOO_LARGE, 'OpenCode output exceeded the buffer limit.'));
          return;
        }
        stdoutBuffer += chunk.toString('utf8');
        let index = stdoutBuffer.indexOf('\n');
        while (index !== -1) {
          const line = stdoutBuffer.slice(0, index);
          stdoutBuffer = stdoutBuffer.slice(index + 1);
          processLine(line);
          index = stdoutBuffer.indexOf('\n');
        }
      };

      const onStderr = (chunk) => {
        if (stderrBuffer.length < MAX_STDERR_CHARS) stderrBuffer += chunk.toString('utf8');
      };

      const onError = (error) => {
        fail(new ResearchError(CODES.OPENCODE_FAILED, 'Could not start OpenCode.', { cause: error }));
      };

      const onClose = (code) => {
        if (stdoutBuffer.trim()) processLine(stdoutBuffer);

        if (aborted) {
          if (abortReason === 'timeout') {
            fail(new ResearchError(CODES.TIMEOUT, 'OpenCode timed out.'));
          } else {
            fail(new ResearchError(CODES.CANCELLED, 'OpenCode run was cancelled.'));
          }
          return;
        }

        if (eventError && eventError.startsWith('search-provider-mismatch:')) {
          const provider = eventError.slice('search-provider-mismatch:'.length);
          fail(new ResearchError(
            CODES.SEARCH_FALLBACK_BLOCKED,
            `OpenCode used the "${provider}" search provider instead of the configured provider.`,
            { details: { provider, exitCode: code } },
          ));
          return;
        }

        if (eventError) {
          fail(this.mapFailure(eventError, stderrBuffer, code));
          return;
        }

        if (code !== 0) {
          fail(this.mapFailure('', stderrBuffer, code));
          return;
        }

        // The final assistant message is the report. Earlier messages are
        // preambles such as "I will search..." and are not sent to Discord.
        const report = (lastTextMessageId ? messageText.get(lastTextMessageId) : '')?.trim()
          || [...messageText.values()].join('\n\n').trim();
        if (!report) {
          fail(new ResearchError(CODES.EMPTY_RESULT, 'OpenCode finished without a report.'));
          return;
        }

        succeed({
          sessionId: sessionIdOut,
          report,
          exitCode: code,
          stderr: stderrBuffer,
        });
      };

      if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', onStdout);
      if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', onStderr);
      child.on('error', onError);
      child.on('close', onClose);
    });
  }
}

module.exports = {
  OpenCodeClient,
  isFreeModel,
  parseJsonObjects,
  parseModelCatalog,
  parseModelList,
  SESSION_ID,
};
