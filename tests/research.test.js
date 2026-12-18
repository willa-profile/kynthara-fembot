'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  OpenCodeClient,
  isFreeModel,
  parseJsonObjects,
  parseModelCatalog,
  parseModelList,
} = require('../src/research/opencodeClient');
const { CODES, ResearchError } = require('../src/research/errors');
const { ResearchSessions, isValidSessionId, sessionKey } = require('../src/research/researchSessions');
const { ResearchService } = require('../src/research/researchService');
const { ensureResearchWorkspace, buildConfig } = require('../src/research/workspace');
const { sanitizeReport, splitMessage } = require('../src/research/researchService');
const { createResearchCommand, formatStatus, isAllowed } = require('../src/commands/research');
const {
  DEFAULT_SEARCH_PROVIDER,
  SEARCH_PROVIDERS,
  loadSettings,
} = require('../src/config/settings');

const MODEL = 'opencode/deepseek-v4.1-flash-free';
const FREE_ENTRY = {
  id: 'deepseek-v4.1-flash-free',
  providerID: 'opencode',
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
};
const PAID_ENTRY = {
  id: 'expensive-model',
  providerID: 'opencode',
  cost: { input: 3, output: 15, cache: { read: 0, write: 0 } },
};

function makeFakeSpawn(script) {
  const calls = [];
  const spawnImpl = (bin, args, opts) => {
    const index = calls.length;
    calls.push({ bin, args, opts });

    const child = new EventEmitter();
    child.pid = 4000 + index;
    child.killed = false;
    child.closed = false;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();

    const emitClose = (code, signal = null) => {
      if (child.closed) return;
      child.closed = true;
      child.emit('close', code, signal);
    };

    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      setImmediate(() => emitClose(null, 'SIGTERM'));
    };

    const behavior = typeof script === 'function'
      ? script({ bin, args, opts, child, index })
      : script;

    setImmediate(() => {
      if (behavior === 'hang') return;
      const {
        events = [],
        stdout = '',
        stderr = '',
        code = 0,
      } = behavior || {};

      const output = events.length > 0
        ? `${events.map((event) => JSON.stringify(event)).join('\n')}\n`
        : stdout;

      if (output) child.stdout.emit('data', Buffer.from(output));
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      emitClose(code);
    });

    return child;
  };

  return { spawnImpl, calls };
}

function makeClient({ script, timeoutMs = 5000, killTreeImpl = () => {} } = {}) {
  const { spawnImpl, calls } = makeFakeSpawn(script);
  const client = new OpenCodeClient({
    bin: 'C:\\fake\\opencode.exe',
    model: MODEL,
    workspaceDir: os.tmpdir(),
    timeoutMs,
    spawnImpl,
    killTreeImpl,
    fsImpl: { existsSync: () => true },
  });
  return { client, calls };
}

function tempDir(prefix = 'uwu-research-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSessions(directory) {
  return new ResearchSessions({ filePath: path.join(directory, 'sessions.json') });
}

function baseSettings(directory, overrides = {}) {
  return {
    opencodeResearchDir: directory,
    opencodeResearchModel: MODEL,
    researchSearchProvider: 'parallel',
    tinyfishApiKey: '',
    researchMaxConcurrent: 1,
    opencodeTimeoutMs: 5000,
    ...overrides,
  };
}

function makeService({ client, sessions, settings, workspaceImpl }) {
  return new ResearchService({ settings, client, sessions, workspaceImpl });
}

function fakeInteraction({
  sub = 'run',
  query = null,
  userId = 'user-1',
  admin = false,
  inGuild = true,
} = {}) {
  const replies = [];
  const edits = [];
  const followUps = [];

  return {
    user: { id: userId },
    guildId: 'guild-1',
    channelId: 'channel-1',
    memberPermissions: { has: () => admin },
    inGuild: () => inGuild,
    options: {
      getSubcommand: () => sub,
      getString: (name) => (name === 'query' ? query : null),
    },
    deferred: false,
    replied: false,
    client: { application: { owner: null } },
    async reply(payload) {
      this.replied = true;
      replies.push(payload);
      return payload;
    },
    async deferReply() {
      this.deferred = true;
    },
    async editReply(payload) {
      edits.push(payload);
      return payload;
    },
    async followUp(payload) {
      followUps.push(payload);
      return payload;
    },
    replies,
    edits,
    followUps,
  };
}

function fakeService(overrides = {}) {
  return {
    status: async () => ({
      binary: { ok: true },
      model: { available: true, free: true, model: FREE_ENTRY },
      modelId: MODEL,
      searchProvider: 'parallel',
      searchSupported: true,
      tinyfishConfigured: false,
      activeJobs: 0,
      maxConcurrent: 1,
      sessionCount: 0,
      timeoutMs: 300_000,
    }),
    resetSession: () => false,
    cancel: () => false,
    runResearch: async () => ({ report: '# Отчёт\n\nТекст' }),
    ...overrides,
  };
}

test('research settings default to the free TinyFish provider', () => {
  const settings = loadSettings({});
  assert.equal(DEFAULT_SEARCH_PROVIDER, 'tinyfish');
  assert.equal(settings.researchSearchProvider, 'tinyfish');
  assert.equal(SEARCH_PROVIDERS.has('tinyfish'), true);
  assert.equal(SEARCH_PROVIDERS.has('unknown-provider'), false);
});

test('parseJsonObjects and parseModelCatalog extract models from mixed output', () => {
  const output = [
    'opencode/beam-free',
    JSON.stringify({ id: 'beam-free', providerID: 'opencode', cost: { input: 0, output: 0 } }),
    'opencode/paid',
    JSON.stringify(PAID_ENTRY),
    'noise {not json}',
  ].join('\n');

  const objects = parseJsonObjects(output);
  assert.equal(objects.length, 2);

  const models = parseModelCatalog(output);
  assert.deepEqual(models.map((model) => model.id), ['beam-free', 'expensive-model']);
});

test('isFreeModel requires an explicitly free opencode model with zero cost', () => {
  assert.equal(isFreeModel(FREE_ENTRY), true);
  assert.equal(isFreeModel(PAID_ENTRY), false);

  // Zero cost alone is not enough: the id/name must be explicitly free.
  assert.equal(isFreeModel({ id: 'mystery-model', providerID: 'opencode', cost: { input: 0, output: 0 } }), false);

  // A free-looking id from another provider is not accepted.
  assert.equal(isFreeModel({ id: 'other-free', providerID: 'openai', cost: { input: 0, output: 0 } }), false);

  // Display names may mark a model as free even without a "-free" id.
  assert.equal(isFreeModel({
    id: 'beam',
    name: 'Beam Free',
    providerID: 'opencode',
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  }), true);

  // OpenCode 2's plain catalog has no cost metadata; an explicit "-free"
  // catalog id is enough.
  assert.equal(isFreeModel({ id: 'deepseek-v4.1-flash-free', providerID: 'opencode' }), true);
  assert.equal(isFreeModel({ id: 'big-pickle', providerID: 'opencode' }), false);
});

test('parseModelList reads OpenCode 2 plain catalog lines', () => {
  const models = parseModelList([
    'opencode/beam-free',
    'opencode/deepseek-v4.1-flash-free',
    'ollama/huihui_ai/gemma3-abliterated:1b',
    'not a model line',
    '',
  ].join('\n'));

  assert.deepEqual(models, [
    { id: 'beam-free', providerID: 'opencode' },
    { id: 'deepseek-v4.1-flash-free', providerID: 'opencode' },
    { id: 'huihui_ai/gemma3-abliterated:1b', providerID: 'ollama' },
  ]);
});

test('buildArgs always uses the plan agent, configured model and directory', () => {
  const { client } = makeClient({ script: { events: [] } });
  const args = client.buildArgs({ message: 'hello', sessionId: 'ses_abc123', title: 'T' });

  assert.equal(args[0], 'run');
  assert.ok(args.includes('--agent'));
  assert.equal(args[args.indexOf('--agent') + 1], 'plan');
  assert.equal(args[args.indexOf('--model') + 1], MODEL);
  assert.equal(args[args.indexOf('--dir') + 1], os.tmpdir());
  assert.equal(args[args.indexOf('--session') + 1], 'ses_abc123');
  assert.equal(args[args.indexOf('--title') + 1], 'T');
  assert.equal(args[args.length - 1], 'hello');
});

test('OpenCode 2 args omit --dir and rely on the isolated cwd', () => {
  const { client } = makeClient({ script: { events: [] } });
  client._versionMajor = 2;
  const args = client.buildArgs({ message: 'hello' });

  assert.equal(args.includes('--dir'), false);
  assert.equal(args.includes('--agent'), true);
  assert.equal(args[args.indexOf('--agent') + 1], 'plan');
  assert.equal(args[args.length - 1], 'hello');
});

test('run parses JSON events, keeps the final report and captures the session id', async () => {
  const { client, calls } = makeClient({
    script: {
      events: [
        { type: 'step_start', sessionID: 'ses_abc123' },
        { type: 'text', part: { type: 'text', messageID: 'msg_1', text: 'I will search the web.' } },
        { type: 'tool_use', part: { type: 'tool', tool: 'websearch' } },
        { type: 'text', part: { type: 'text', messageID: 'msg_2', text: '# Report\n\nFindings.' } },
        { type: 'step_finish', part: { type: 'step-finish' }, cost: 0 },
      ],
    },
  });

  const result = await client.run({ message: 'research this' });

  assert.equal(result.sessionId, 'ses_abc123');
  assert.equal(result.report, '# Report\n\nFindings.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.shell, false);
  assert.equal(calls[0].opts.cwd, os.tmpdir());
  assert.deepEqual(calls[0].opts.stdio, ['ignore', 'pipe', 'pipe']);
});

test('run reports a FreeTierError instead of returning an empty report', async () => {
  const { client } = makeClient({
    script: {
      events: [{ type: 'error', error: { message: '403 FreeTierError: free tier denied' } }],
      code: 0,
    },
  });

  await assert.rejects(
    () => client.run({ message: 'x' }),
    (error) => error.code === CODES.FREE_TIER,
  );
});

test('run maps a non-zero exit with free-tier stderr', async () => {
  const { client } = makeClient({ script: { code: 1, stderr: 'FreeTierError' } });

  await assert.rejects(
    () => client.run({ message: 'x' }),
    (error) => error.code === CODES.FREE_TIER,
  );
});

test('run maps a generic model rate limit without switching models', async () => {
  const { client } = makeClient({ script: { code: 1, stderr: '429 Too Many Requests' } });

  await assert.rejects(
    () => client.run({ message: 'x' }),
    (error) => error.code === CODES.RATE_LIMITED,
  );
});

test('run aborts when OpenCode silently switches the websearch provider', async () => {
  const { client } = makeClient({
    script: {
      events: [
        {
          type: 'tool_use',
          part: {
            type: 'tool',
            tool: 'websearch',
            state: { status: 'completed', metadata: { provider: 'parallel' } },
          },
        },
        { type: 'text', part: { type: 'text', messageID: 'msg_1', text: 'report' } },
      ],
    },
  });
  client.config.searchProvider = 'tinyfish';

  await assert.rejects(
    () => client.run({ message: 'x' }),
    (error) => error.code === CODES.SEARCH_FALLBACK_BLOCKED,
  );
});

test('run reads the nested OpenCode 2 provider metadata and aborts on mismatch', async () => {
  const { client } = makeClient({
    script: {
      events: [
        {
          type: 'tool_use',
          part: {
            type: 'tool',
            tool: 'websearch',
            state: { status: 'completed', metadata: { metadata: { provider: 'parallel' } } },
          },
        },
        { type: 'text', part: { type: 'text', messageID: 'msg_1', text: 'report' } },
      ],
    },
  });
  client.config.searchProvider = 'tinyfish';

  await assert.rejects(
    () => client.run({ message: 'x' }),
    (error) => error.code === CODES.SEARCH_FALLBACK_BLOCKED,
  );
});

test('run accepts the nested OpenCode 2 TinyFish provider metadata', async () => {
  const { client } = makeClient({
    script: {
      events: [
        {
          type: 'tool_use',
          part: {
            type: 'tool',
            tool: 'websearch',
            state: {
              status: 'completed',
              metadata: { metadata: { provider: 'tinyfish' } },
              output: '## [Result](https://example.com)',
            },
          },
        },
        { type: 'text', part: { type: 'text', messageID: 'msg_1', text: '# Report\n\nSource: https://example.com' } },
      ],
    },
  });
  client.config.searchProvider = 'tinyfish';

  const result = await client.run({ message: 'x' });
  assert.match(result.report, /https:\/\/example\.com/);
});

test('run maps a TinyFish authentication failure to SEARCH_UNAVAILABLE', async () => {
  const { client } = makeClient({
    script: {
      events: [{
        type: 'tool_use',
        part: {
          type: 'tool',
          tool: 'websearch',
          state: { status: 'error', error: 'TinyFish API key missing or unauthorized' },
        },
      }],
    },
  });

  await assert.rejects(
    () => client.run({ message: 'x' }),
    (error) => error.code === CODES.SEARCH_UNAVAILABLE,
  );
});

test('run maps a TinyFish rate limit to SEARCH_RATE_LIMITED', async () => {
  const { client } = makeClient({
    script: {
      events: [{
        type: 'tool_use',
        part: {
          type: 'tool',
          tool: 'websearch',
          state: { status: 'error', error: 'TinyFish rate limit: 429 too many requests' },
        },
      }],
    },
  });

  await assert.rejects(
    () => client.run({ message: 'x' }),
    (error) => error.code === CODES.SEARCH_RATE_LIMITED,
  );
});

test('buildEnv pins the provider and only passes the TinyFish key to TinyFish', () => {
  const tiny = new OpenCodeClient({
    bin: 'C:\\fake\\opencode.exe',
    model: MODEL,
    workspaceDir: os.tmpdir(),
    searchProvider: 'tinyfish',
    env: { TINYFISH_API_KEY: 'secret-key' },
    fsImpl: { existsSync: () => true },
  });
  const tinyEnv = tiny.buildEnv();
  assert.equal(tinyEnv.OPENCODE_WEBSEARCH_PROVIDER, 'tinyfish');
  assert.equal(tinyEnv.WEBSEARCH_PROVIDER, 'tinyfish');
  assert.equal(tinyEnv.TINYFISH_API_KEY, 'secret-key');

  const parallel = new OpenCodeClient({
    bin: 'C:\\fake\\opencode.exe',
    model: MODEL,
    workspaceDir: os.tmpdir(),
    searchProvider: 'parallel',
    env: { TINYFISH_API_KEY: 'secret-key' },
    fsImpl: { existsSync: () => true },
  });
  const parallelEnv = parallel.buildEnv();
  assert.equal(parallelEnv.OPENCODE_WEBSEARCH_PROVIDER, 'parallel');
  assert.equal(parallelEnv.TINYFISH_API_KEY, undefined);
});

test('run times out and kills the subprocess', async () => {
  const { client, calls } = makeClient({ script: 'hang', timeoutMs: 40 });

  await assert.rejects(
    () => client.run({ message: 'x' }),
    (error) => error.code === CODES.TIMEOUT,
  );

  assert.equal(calls.length, 1);
});

test('run can be cancelled through an AbortSignal', async () => {
  const { client } = makeClient({ script: 'hang' });
  const controller = new AbortController();

  const promise = client.run({ message: 'x', signal: controller.signal });
  setImmediate(() => controller.abort());

  await assert.rejects(promise, (error) => error.code === CODES.CANCELLED);
});

test('verifyModel only accepts a catalog entry with zero cost', async () => {
  const free = makeClient({
    script: { stdout: `opencode/${FREE_ENTRY.id}\n${JSON.stringify(FREE_ENTRY)}` },
  });
  const freeResult = await free.client.verifyModel(MODEL);
  assert.equal(freeResult.available, true);
  assert.equal(freeResult.free, true);

  const paid = makeClient({
    script: { stdout: `opencode/${PAID_ENTRY.id}\n${JSON.stringify(PAID_ENTRY)}` },
  });
  const paidResult = await paid.client.verifyModel('opencode/expensive-model');
  assert.equal(paidResult.available, true);
  assert.equal(paidResult.free, false);

  const missing = makeClient({ script: { stdout: '' } });
  const missingResult = await missing.client.verifyModel('opencode/nope-free');
  assert.equal(missingResult.available, false);
});

test('missing OpenCode executable produces a clear setup error', () => {
  const client = new OpenCodeClient({
    bin: 'C:\\does\\not\\exist\\opencode.exe',
    model: MODEL,
    workspaceDir: os.tmpdir(),
    fsImpl: { existsSync: () => false },
    spawnSyncImpl: () => ({ status: 1, stdout: '' }),
  });

  assert.throws(() => client.resolveBinary(), (error) => error.code === CODES.BIN_MISSING);
});

test('research sessions persist and stay isolated per Discord user', () => {
  const directory = tempDir();
  try {
    const store = makeSessions(directory);
    const keyA = sessionKey({ guildId: 'g', channelId: 'c', userId: 'a' });
    const keyB = sessionKey({ guildId: 'g', channelId: 'c', userId: 'b' });

    assert.notEqual(keyA, keyB);
    store.set(keyA, { sessionId: 'ses_userA1', model: MODEL, title: 'A' });

    const reloaded = makeSessions(directory);
    assert.equal(reloaded.get(keyA).sessionId, 'ses_userA1');
    assert.equal(reloaded.get(keyB), null);
    assert.equal(reloaded.count(), 1);

    assert.equal(reloaded.reset(keyA), true);
    assert.equal(reloaded.get(keyA), null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('invalid session ids are rejected and ignored', () => {
  assert.equal(isValidSessionId('ses_abc123'), true);
  assert.equal(isValidSessionId('not-a-session'), false);
  assert.equal(isValidSessionId('ses_bad id'), false);

  const directory = tempDir();
  try {
    const store = makeSessions(directory);
    assert.throws(() => store.set('k', { sessionId: 'bad' }), /valid OpenCode session id/);
    store.state.sessions.k = { sessionId: 'bad' };
    assert.equal(store.get('k'), null);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the research workspace config denies edit, shell, subagents and external paths', () => {
  const directory = tempDir();
  try {
    const result = ensureResearchWorkspace({
      dir: directory,
      model: MODEL,
      provider: 'parallel',
      projectRoot: path.join(directory, 'project'),
    });

    const config = JSON.parse(fs.readFileSync(result.configPath, 'utf8'));
    assert.equal(config.model, MODEL);
    assert.equal(config.default_agent, 'plan');
    assert.equal(config.permission.edit, 'deny');
    assert.equal(config.permission.bash, 'deny');
    assert.equal(config.permission.task, 'deny');
    assert.equal(config.permission.external_directory, 'deny');
    assert.equal(config.permission.webfetch, 'allow');
    assert.equal(config.permission.websearch, 'allow');
    assert.equal(config.permission.read, 'allow');

    const agents = fs.readFileSync(result.agentsPath, 'utf8');
    assert.match(agents, /## Источники/);
    assert.match(agents, /не подтверждено/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('the research workspace refuses the bot source directory', () => {
  const directory = tempDir();
  try {
    const projectRoot = path.join(directory, 'fembot');
    assert.throws(
      () => ensureResearchWorkspace({
        dir: path.join(projectRoot, 'src'),
        model: MODEL,
        provider: 'parallel',
        projectRoot,
      }),
      (error) => error.code === CODES.WORKSPACE_INVALID,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('buildConfig pins every configured search provider, including TinyFish', () => {
  assert.deepEqual(buildConfig(MODEL, 'parallel').websearch, { provider: 'parallel' });
  assert.deepEqual(buildConfig(MODEL, 'tinyfish').websearch, { provider: 'tinyfish' });
  assert.deepEqual(buildConfig(MODEL, 'exa').websearch, { provider: 'exa' });
});

test('research reuses the stored session for follow-up questions', async () => {
  const directory = tempDir();
  try {
    const sessions = makeSessions(directory);
    const key = sessionKey({ guildId: 'g', channelId: 'c', userId: 'u' });
    sessions.set(key, { sessionId: 'ses_old111', model: MODEL, title: 'old' });

    const calls = [];
    const client = {
      resolveBinary: () => 'opencode.exe',
      verifyModel: async () => ({ available: true, free: true, model: FREE_ENTRY }),
      run: async (options) => {
        calls.push(options);
        return { sessionId: 'ses_new222', report: 'report' };
      },
    };
    const service = makeService({
      client,
      sessions,
      settings: baseSettings(directory),
      workspaceImpl: () => ({ dir: directory }),
    });

    await service.runResearch({ key, query: 'follow up' });

    assert.equal(calls[0].sessionId, 'ses_old111');
    assert.equal(calls[0].title, undefined);
    assert.equal(sessions.get(key).sessionId, 'ses_new222');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a stale session is replaced automatically', async () => {
  const directory = tempDir();
  try {
    const sessions = makeSessions(directory);
    const key = sessionKey({ guildId: 'g', channelId: 'c', userId: 'u' });
    sessions.set(key, { sessionId: 'ses_stale1', model: MODEL, title: 'old' });

    let call = 0;
    const client = {
      resolveBinary: () => 'opencode.exe',
      verifyModel: async () => ({ available: true, free: true, model: FREE_ENTRY }),
      run: async () => {
        call += 1;
        if (call === 1) throw new ResearchError(CODES.SESSION_INVALID, 'stale');
        return { sessionId: 'ses_fresh2', report: 'ok' };
      },
    };
    const service = makeService({
      client,
      sessions,
      settings: baseSettings(directory),
      workspaceImpl: () => ({ dir: directory }),
    });

    const result = await service.runResearch({ key, query: 'q' });

    assert.equal(call, 2);
    assert.equal(result.report, 'ok');
    assert.equal(sessions.get(key).sessionId, 'ses_fresh2');
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a paid model is rejected before any OpenCode run', async () => {
  const directory = tempDir();
  try {
    let ran = false;
    const client = {
      resolveBinary: () => 'opencode.exe',
      verifyModel: async () => ({ available: true, free: false, model: PAID_ENTRY }),
      run: async () => {
        ran = true;
        return { sessionId: 'ses_x', report: 'x' };
      },
    };
    const service = makeService({
      client,
      sessions: makeSessions(directory),
      settings: baseSettings(directory),
      workspaceImpl: () => ({ dir: directory }),
    });

    await assert.rejects(
      () => service.runResearch({ key: 'k', query: 'q' }),
      (error) => error.code === CODES.MODEL_NOT_FREE,
    );
    assert.equal(ran, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a missing free model is rejected before any OpenCode run', async () => {
  const directory = tempDir();
  try {
    const client = {
      resolveBinary: () => 'opencode.exe',
      verifyModel: async () => ({ available: false, free: false, model: null }),
      run: async () => ({ sessionId: 'ses_x', report: 'x' }),
    };
    const service = makeService({
      client,
      sessions: makeSessions(directory),
      settings: baseSettings(directory),
      workspaceImpl: () => ({ dir: directory }),
    });

    await assert.rejects(
      () => service.runResearch({ key: 'k', query: 'q' }),
      (error) => error.code === CODES.MODEL_MISSING,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('concurrent research jobs respect the configured limit', async () => {
  const directory = tempDir();
  try {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const client = {
      resolveBinary: () => 'opencode.exe',
      verifyModel: async () => ({ available: true, free: true, model: FREE_ENTRY }),
      run: async () => {
        await gate;
        return { sessionId: 'ses_x', report: 'x' };
      },
    };
    const service = makeService({
      client,
      sessions: makeSessions(directory),
      settings: baseSettings(directory, { researchMaxConcurrent: 1 }),
      workspaceImpl: () => ({ dir: directory }),
    });

    const first = service.runResearch({ key: 'k1', query: 'q1' });
    await assert.rejects(
      () => service.runResearch({ key: 'k2', query: 'q2' }),
      (error) => error.code === CODES.BUSY,
    );

    release();
    await first;
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('an unsupported search provider is refused instead of silently falling back', async () => {
  const directory = tempDir();
  try {
    const service = makeService({
      client: { resolveBinary: () => 'opencode.exe', verifyModel: async () => ({ available: true, free: true }), run: async () => ({}) },
      sessions: makeSessions(directory),
      settings: baseSettings(directory, { researchSearchProvider: 'unknown-provider' }),
      workspaceImpl: () => ({ dir: directory }),
    });

    await assert.rejects(
      () => service.runResearch({ key: 'k', query: 'q' }),
      (error) => error.code === CODES.SEARCH_UNSUPPORTED,
    );
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('TinyFish without a key uses the anonymous free tier instead of failing', async () => {
  const directory = tempDir();
  try {
    let ran = false;
    const service = makeService({
      client: {
        resolveBinary: () => 'opencode.exe',
        versionMajor: 2,
        verifyModel: async () => ({ available: true, free: true }),
        run: async () => {
          ran = true;
          return { sessionId: 'ses_x', report: 'ok' };
        },
      },
      sessions: makeSessions(directory),
      settings: baseSettings(directory, { researchSearchProvider: 'tinyfish', tinyfishApiKey: '' }),
      workspaceImpl: () => ({ dir: directory }),
    });

    const result = await service.runResearch({ key: 'k', query: 'q' });
    assert.equal(ran, true);
    assert.equal(result.report, 'ok');

    const status = await service.status();
    assert.equal(status.searchAvailable, true);
    assert.equal(status.searchReason, null);
    assert.equal(status.tinyfishConfigured, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('TinyFish on OpenCode 1.x is rejected before any search', async () => {
  const directory = tempDir();
  try {
    let ran = false;
    const service = makeService({
      client: {
        resolveBinary: () => 'opencode.exe',
        versionMajor: 1,
        verifyModel: async () => ({ available: true, free: true }),
        run: async () => {
          ran = true;
          return {};
        },
      },
      sessions: makeSessions(directory),
      settings: baseSettings(directory, { researchSearchProvider: 'tinyfish', tinyfishApiKey: 'key' }),
      workspaceImpl: () => ({ dir: directory }),
    });

    await assert.rejects(
      () => service.runResearch({ key: 'k', query: 'q' }),
      (error) => error.code === CODES.SEARCH_UNSUPPORTED,
    );
    assert.equal(ran, false);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('sanitizeReport removes control characters and neutralises mass mentions', () => {
  const clean = sanitizeReport('hi\u0000 @everyone\u200B\r\nnext');
  assert.doesNotMatch(clean, /\u0000/);
  assert.match(clean, /@\u200Beveryone/);
  assert.match(clean, /\n/);
});

test('splitMessage keeps every chunk inside the Discord-safe limit', () => {
  const text = Array.from({ length: 400 }, (_, index) => `line ${index}`).join('\n');
  const chunks = splitMessage(text, 1900);
  assert.ok(chunks.length > 1);
  for (const chunk of chunks) assert.ok(chunk.length <= 1900);
  assert.equal(chunks.join('\n').replace(/\n+/g, '\n'), text.replace(/\n+/g, '\n'));
});

test('formatStatus reports the model, search provider and limits', () => {
  const text = formatStatus({
    binary: { ok: true },
    model: { available: true, free: true, model: FREE_ENTRY },
    modelId: MODEL,
    searchProvider: 'parallel',
    searchSupported: true,
    tinyfishConfigured: false,
    activeJobs: 0,
    maxConcurrent: 1,
    sessionCount: 2,
    timeoutMs: 300_000,
  });

  assert.match(text, /OpenCode CLI: найден/);
  assert.match(text, /бесплатная/);
  assert.match(text, /parallel/);
  assert.match(text, /300/);
});

test('formatStatus shows the caller session and a clear TinyFish-unavailable state', () => {
  const text = formatStatus({
    binary: { ok: true },
    model: { available: true, free: true, model: FREE_ENTRY },
    modelId: MODEL,
    searchProvider: 'tinyfish',
    searchSupported: true,
    searchAvailable: false,
    searchReason: CODES.SEARCH_UNAVAILABLE,
    tinyfishConfigured: false,
    activeJobs: 0,
    maxConcurrent: 1,
    sessionCount: 1,
    timeoutMs: 300_000,
  }, { sessionId: 'ses_mine123', title: 'my research' });

  assert.match(text, /TINYFISH_API_KEY: не задан/);
  assert.match(text, /анонимный бесплатный лимит/);
  assert.match(text, /TinyFish сейчас недоступен/);
  assert.match(text, /ses_mine123/);
  assert.match(text, /my research/);
});

test('formatStatus does not invent a session when the caller has none', () => {
  const text = formatStatus({
    binary: { ok: true },
    model: { available: true, free: true, model: FREE_ENTRY },
    modelId: MODEL,
    searchProvider: 'tinyfish',
    searchSupported: true,
    searchAvailable: true,
    tinyfishConfigured: true,
    activeJobs: 0,
    maxConcurrent: 1,
    sessionCount: 3,
    timeoutMs: 300_000,
  }, null);

  assert.match(text, /Текущая сессия: нет/);
  assert.doesNotMatch(text, /ses_/);
});

test('the research allowlist rejects unauthorized users', () => {
  const settings = { opencodeResearchAllowedUserIds: ['allowed-1'] };
  const allowed = fakeInteraction({ userId: 'allowed-1' });
  const denied = fakeInteraction({ userId: 'intruder', admin: true });

  assert.equal(isAllowed(allowed, settings, []), true);
  assert.equal(isAllowed(denied, settings, []), false);
});

test('the research command rejects unauthorized users without calling OpenCode', async () => {
  let called = false;
  const command = createResearchCommand({
    service: fakeService({
      runResearch: async () => {
        called = true;
        return { report: 'x' };
      },
    }),
    settings: { opencodeResearchAllowedUserIds: ['allowed-1'] },
    getOwnerIds: () => [],
  });
  const interaction = fakeInteraction({ userId: 'intruder', query: 'q' });

  await command.execute(interaction);

  assert.equal(called, false);
  assert.match(interaction.replies[0].content, /авторизованным/);
});

test('the research command delivers a report for an authorized user', async () => {
  const calls = [];
  const command = createResearchCommand({
    service: fakeService({
      runResearch: async (options) => {
        calls.push(options);
        return { report: '# Отчёт\n\nТекст' };
      },
    }),
    settings: { opencodeResearchAllowedUserIds: ['user-1'], researchUserCooldownMs: 0 },
    getOwnerIds: () => [],
  });
  const interaction = fakeInteraction({ userId: 'user-1', query: 'исследуй X' });

  await command.execute(interaction);

  assert.equal(calls.length, 1);
  assert.match(calls[0].query, /исследуй X/);
  assert.equal(interaction.deferred, true);
  assert.match(interaction.edits[0].content, /запускаю исследование/);
  assert.match(interaction.edits.at(-1).content, /Отчёт/);
  assert.deepEqual(interaction.edits.at(-1).allowedMentions, { parse: [] });
});

test('a long report is delivered as a Markdown attachment', async () => {
  const command = createResearchCommand({
    service: fakeService({ runResearch: async () => ({ report: `# Report\n\n${'x'.repeat(6000)}` }) }),
    settings: { opencodeResearchAllowedUserIds: ['user-1'], researchUserCooldownMs: 0 },
    getOwnerIds: () => [],
  });
  const interaction = fakeInteraction({ userId: 'user-1', query: 'q' });

  await command.execute(interaction);

  const last = interaction.edits.at(-1);
  assert.equal(Array.isArray(last.files), true);
  assert.equal(last.files.length, 1);
  assert.match(last.content, /файлом/);
});

test('research failures are reported without leaking internal details', async () => {
  const logs = [];
  const command = createResearchCommand({
    service: fakeService({
      runResearch: async () => {
        throw new ResearchError(CODES.FREE_TIER, 'secret raw error with C:\\private\\path');
      },
    }),
    settings: { opencodeResearchAllowedUserIds: ['user-1'], researchUserCooldownMs: 0 },
    getOwnerIds: () => [],
    logger: { warn: (message) => logs.push(message), error() {}, info() {}, debug() {} },
  });
  const interaction = fakeInteraction({ userId: 'user-1', query: 'q' });

  await command.execute(interaction);

  const content = interaction.edits.at(-1).content;
  assert.match(content, /FreeTierError/);
  assert.doesNotMatch(content, /private/);
  assert.equal(logs.length, 1);
});

test('the research command cancels an active job', async () => {
  const command = createResearchCommand({
    service: fakeService({ cancel: () => true }),
    settings: { opencodeResearchAllowedUserIds: ['user-1'] },
    getOwnerIds: () => [],
  });
  const interaction = fakeInteraction({ userId: 'user-1', sub: 'cancel' });

  await command.execute(interaction);

  assert.match(interaction.replies[0].content, /останавливаю/);
});
