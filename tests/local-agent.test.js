'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { ToolRegistry } = require('../src/agent/toolRegistry');
const { AgentOrchestrator } = require('../src/agent/orchestrator');
const { createAgentToolRegistry } = require('../src/agent/toolFactory');
const { calculate } = require('../src/agent/calculate');
const { analyzeCode } = require('../src/agent/analyzeCode');
const { MemoryEngine } = require('../src/core/engines');
const { classifyToolIntent } = require('../src/agent/toolPolicy');
const { downloadDiscordTextAttachment, validateAttachmentMetadata } = require('../src/knowledge/discordAttachments');
const { createKnowledgeCommand } = require('../src/commands/knowledge');
const { LocalKnowledgeBase, cosineSimilarity, splitChunks } = require('../src/knowledge/localKnowledgeBase');
const { ReplyEngine } = require('../src/ai/reply-engine');
const { FembotGenerator } = require('../src/generator');
const { loadSettings } = require('../src/config/settings');

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-agent-'));
  return { dir, file: path.join(dir, 'knowledge.sqlite'), cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('typed registry validates tool names, arguments, access and bounded output', async () => {
  const registry = new ToolRegistry({ maxResultChars: 256 });
  assert.throws(() => registry.register({ name: 'shell.exec', description: 'x', parameters: { type: 'object', properties: {} }, execute() {} }));
  registry.register({ name: 'lookup', description: 'Lookup', access: 'owner', timeoutMs: 1000, parameters: { type: 'object', properties: { q: { type: 'string', maxLength: 5 } }, required: ['q'], additionalProperties: false }, execute: async () => 'ok' });
  assert.deepEqual(await registry.execute('lookup', { q: 'x' }, {}), { ok: false, error: 'Permission denied.' });
  assert.match((await registry.execute('lookup', { q: 'too-long' }, { isOwner: true })).error, /Invalid arguments/);
  assert.deepEqual(await registry.execute('lookup', { q: 'x', extra: true }, { isOwner: true }), { ok: false, error: 'Invalid arguments: $.extra is not allowed' });
  assert.equal((await registry.execute('not_registered', {}, {})).ok, false);
});

test('tool execution has a hard timeout and does not expose thrown error text', async () => {
  const registry = new ToolRegistry();
  registry.register({ name: 'wait', description: 'Wait', parameters: { type: 'object', properties: {} }, timeoutMs: 100, execute: () => new Promise(() => {}) });
  const result = await registry.execute('wait', {}, {});
  assert.deepEqual(result, { ok: false, error: 'Tool timed out.' });
});

test('orchestrator uses native tool calls, bounds steps and returns deterministic local citations', async () => {
  let calls = 0;
  const registry = new ToolRegistry();
  registry.register({ name: 'search', description: 'Search local docs', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false }, execute: async () => [{ documentId: 'doc-7', title: 'Local guide', chunk: 2, text: 'Relevant local excerpt' }] });
  const client = { async chat(messages, options) {
    calls += 1;
    assert.equal(options.tools[0].function.name, 'search');
    if (calls === 1) return { text: '', toolCalls: [{ function: { name: 'search', arguments: '{"q":"query"}' } }] };
    const assistantCalls = messages.find((message) => message.role === 'assistant')?.tool_calls;
    const toolReply = messages.find((message) => message.role === 'tool');
    assert.equal(assistantCalls[0].id, toolReply.tool_call_id);
    assert.ok(toolReply.content.includes('Relevant local excerpt'));
    return { text: 'Answer based on the excerpt.', toolCalls: [] };
  } };
  const agent = new AgentOrchestrator({ client, registry, maxSteps: 2, deadlineMs: 5000 });
  const result = await agent.run({ messages: [{ role: 'system', content: 'Persona' }, { role: 'user', content: 'Question' }], model: 'qwen3.5:4b', timeoutMs: 5000, userId: '42' });
  assert.equal(calls, 2);
  assert.match(result.text, /\[doc-7#2\]/);
  assert.equal(result.citations[0].documentId, 'doc-7');
  assert.equal(result.trace[0].ok, true);
});

test('orchestrator stops at its configured step limit and never executes a fourth turn', async () => {
  let modelCalls = 0;
  let toolCalls = 0;
  const registry = new ToolRegistry();
  registry.register({ name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false }, execute: async () => { toolCalls += 1; return { ok: true }; } });
  const client = { async chat(_messages, options) {
    modelCalls += 1;
    if (options.tools) return { text: '', toolCalls: [{ function: { name: 'lookup', arguments: { q: 'x' } } }] };
    return { text: 'Finished without another tool.', toolCalls: [] };
  } };
  const agent = new AgentOrchestrator({ client, registry, maxSteps: 2, deadlineMs: 5000 });
  const result = await agent.run({ messages: [{ role: 'system', content: 'Persona' }], timeoutMs: 5000 });
  assert.equal(result.steps, 2);
  assert.equal(modelCalls, 3);
  assert.equal(toolCalls, 1, 'identical repeated tool calls are deduplicated');
  assert.equal(result.toolCalls, 2, 'duplicate tool requests still consume the request call budget');
  assert.match(result.text, /Finished without another tool/);
});

test('local SQLite FTS retrieval enforces public and owner/private ACLs with citations', async () => {
  const temp = tempDb();
  let base;
  try {
    base = new LocalKnowledgeBase({ dbPath: temp.file, embed: async (input) => {
      const embedOne = (text) => text.toLowerCase().includes('ollama') ? [1, 0] : [0, 1];
      return Array.isArray(input) ? input.map(embedOne) : embedOne(input);
    } });
    await base.addDocument({ id: 'public-note', title: 'Ollama notes', text: 'Ollama tool calling returns structured functions.\n\nKeep every inference local.', source: 'local handout', visibility: 'public' });
    await base.addDocument({ id: 'private-note', title: 'Personal note', text: 'The private vault keyword is moonstone.', ownerId: '42', visibility: 'private' });
    const found = await base.search({ query: 'Ollama structured functions', userId: '77' });
    assert.equal(found[0].documentId, 'public-note');
    assert.ok(found[0].text.includes('structured functions'));
    assert.deepEqual(await base.search({ query: 'moonstone', userId: '77' }), []);
    assert.equal((await base.search({ query: 'moonstone', userId: '42' }))[0].documentId, 'private-note');
    assert.deepEqual(await base.search({ query: 'moonstone', userId: '42', publicOnly: true }), []);
    assert.equal(base.hasDocuments({ publicOnly: true }), true);
    assert.equal(base.removeDocument('private-note', { userId: '77' }), false);
    assert.equal(base.removeDocument('private-note', { userId: '42' }), true);
  } finally {
    base?.close();
    temp.cleanup();
  }
});

test('one typed registry contains all five tools and applies request-specific availability', async () => {
  let options;
  const registry = createAgentToolRegistry({ knowledgeBase: { hasDocuments: () => true, search: async (value) => { options = value; return []; } } });
  const intent = { knowledge: true, memory: true, code: true, calculate: true, runtime: true };
  const names = registry.definitions({ userId: '7', privateOutput: true, toolIntent: intent }).map((item) => item.function.name).sort();
  assert.deepEqual(names, ['analyze_code', 'calculate', 'get_runtime_status', 'knowledge_search', 'search_memory']);
  const publicNames = registry.definitions({ userId: '7', privateOutput: false, toolIntent: intent }).map((item) => item.function.name);
  assert.ok(!publicNames.includes('search_memory'));
  await registry.execute('knowledge_search', { query: 'hello' }, { userId: '7', privateOutput: false, toolIntent: intent });
  assert.equal(options.publicOnly, true);
  await registry.execute('knowledge_search', { query: 'hello' }, { userId: '7', privateOutput: true, toolIntent: intent });
  assert.equal(options.publicOnly, false);
});

test('search_memory reuses existing private memory and never crosses Discord authors', async () => {
  const temp = tempDb();
  const memory = new MemoryEngine({ dbPath: temp.file });
  try {
    memory.remember({ content: 'My project codename is violet comet', kind: 'project', authorId: 'user-a', source: 'explicit message', explicit: true });
    memory.remember({ content: 'My project codename is amber kite', kind: 'project', authorId: 'user-b', source: 'explicit message', explicit: true });
    const registry = createAgentToolRegistry({ getEngine: () => ({ memoryEngine: memory, memory: { getEntries: () => [] } }) });
    const params = { query: 'project codename', limit: 5 };
    assert.ok(!registry.definitions({ userId: 'user-a', toolIntent: { memory: true }, privateOutput: false }).some((item) => item.function.name === 'search_memory'));
    const result = await registry.execute('search_memory', params, { userId: 'user-a', channelId: 'guild-channel', privateOutput: true, toolIntent: { memory: true } });
    assert.deepEqual(result.result.map((item) => item.text), ['My project codename is violet comet']);
  } finally {
    memory.close();
    temp.cleanup();
  }
});

test('calculate supports bounded arithmetic and rejects code, zero division and excessive complexity', () => {
  assert.equal(calculate('2 * (3 + 4)^2').value, 98);
  assert.equal(calculate('sqrt(81) + max(2, 5)').value, 14);
  assert.equal(calculate('1 / 0').ok, false);
  assert.equal(calculate('process.exit()').ok, false);
  assert.equal(calculate('9'.repeat(300)).ok, false);
});

test('analyze_code is static-only, identifies syntax errors and gives line-specific findings', () => {
  const result = analyzeCode({ code: 'const answer = ;\nconst value = eval(input);' });
  assert.equal(result.language, 'javascript');
  assert.equal(result.syntax.status, 'syntax-error');
  assert.equal(result.executed, false);
  assert.equal(result.compiled, false);
  assert.ok(result.findings.some((finding) => finding.line === 2 && finding.severity === 'high'));
  const globalKey = '__fembot_static_analysis_should_not_run__';
  delete globalThis[globalKey];
  analyzeCode({ code: `globalThis.${globalKey} = true;` });
  assert.equal(globalThis[globalKey], undefined);
});

test('ReplyEngine routes explicit source requests to the local agent when public KB exists', async () => {
  const agentCalls = [];
  const client = {
    async check() { return { ok: true, model: 'qwen3.5:4b' }; },
    async chat() { throw new Error('regular chat should not run for this eligible local-agent request'); },
  };
  const agentOrchestrator = { async run(options) {
    agentCalls.push(options);
    return {
      text: 'Локальная инструкция описывает tool calling Ollama и локальное выполнение.\n\nSources (local knowledge; retrieval is not independent verification):\n- [guide#0]: Ollama guide',
      steps: 2,
      trace: [{ name: 'knowledge_search', ok: true }],
      citations: [{ documentId: 'guide', title: 'Ollama guide', chunk: 0 }],
    };
  } };
  const engine = new ReplyEngine({
    generator: new FembotGenerator(),
    settings: { aiEnabled: true, ollamaModel: 'qwen3.5:4b', aiTimeoutMs: 5000, aiNumPredict: 120, aiNumCtx: 4096, aiMaxChars: 300, aiHistoryMessages: 0, memoryEnabled: false, knowledgeEnabled: false, truthCheckEnabled: false, localAgentEnabled: true },
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    client,
    agentOrchestrator,
    agentKnowledgeBase: { hasDocuments: () => true },
  });
  const reply = await engine.generate({ text: 'Найди источники о локальном tool calling Ollama', authorId: '42', authorName: 'reader', channelId: 'channel' });
  assert.match(reply, /\[guide#0\]/);
  assert.equal(agentCalls.length, 1);
  assert.equal(agentCalls[0].model, 'qwen3.5:4b');
  assert.equal(agentCalls[0].userId, '42');
});

test('agent settings retain the Qwen default and clamp the tool loop to hard caps', () => {
  const settings = loadSettings({ LOCAL_AGENT_MAX_STEPS: '99', LOCAL_AGENT_TIMEOUT_MS: '70000', LOCAL_AGENT_ENABLED: 'true' });
  assert.equal(settings.defaultModel, 'qwen3.5:4b');
  assert.equal(settings.ollamaModel, 'qwen3.5:4b');
  assert.equal(settings.localAgentEnabled, true);
  assert.equal(settings.localAgentMaxSteps, 2);
  assert.equal(settings.localAgentMaxToolCalls, 3);
  assert.equal(settings.localAgentTimeoutMs, 60_000);
  assert.equal(settings.localEmbeddingModel, '');
});

test('Discord attachment ingestion accepts bounded text only and rejects path traversal or binary data', async () => {
  const attachment = { name: 'notes.md', size: 4, url: 'https://cdn.discordapp.com/attachments/123/456/notes.md' };
  assert.equal(validateAttachmentMetadata(attachment).filename, 'notes.md');
  assert.throws(() => validateAttachmentMetadata({ ...attachment, name: '../notes.md' }), /basename/);
  assert.throws(() => validateAttachmentMetadata({ ...attachment, url: 'https://example.com/notes.md' }), /approved Discord CDN/);
  assert.throws(() => validateAttachmentMetadata({ ...attachment, size: 200_000 }), /exceeds/);
  const text = await downloadDiscordTextAttachment(attachment, {
    fetchImpl: async () => new Response('safe', { headers: { 'content-type': 'text/markdown', 'content-length': '4' } }),
  });
  assert.equal(text.text, 'safe');
  await assert.rejects(downloadDiscordTextAttachment(attachment, {
    fetchImpl: async () => new Response(Buffer.from([0, 1, 2, 3]), { headers: { 'content-type': 'application/octet-stream' } }),
  }), /binary|control/);
});

test('knowledge command keeps delete ownership separate from publish permission', async () => {
  const calls = [];
  const knowledgeBase = {
    removeDocument: (_id, options) => { calls.push(['delete', options]); return false; },
    setVisibility: (_id, _visibility, options) => { calls.push(['publish', options]); return false; },
    // The command checks ownership itself before asking for a write, and fails
    // closed when the metadata is missing; this stub owns the document so the
    // permission plumbing below is what gets exercised.
    documentOwnership: (id) => ({ id, ownerId: 'guild-admin' }),
  };
  const command = createKnowledgeCommand({ knowledgeBase });
  const interaction = (subcommand) => ({
    user: { id: 'guild-admin' },
    memberPermissions: { has: () => true },
    options: { getSubcommand: () => subcommand, getString: () => 'doc-1' },
    async reply(payload) { this.replyPayload = payload; },
  });
  await command.execute(interaction('delete'));
  assert.deepEqual(calls[0], ['delete', { userId: 'guild-admin', isOwner: false }]);
  await command.execute(interaction('publish'));
  assert.deepEqual(calls[1], ['publish', { userId: 'guild-admin', isOwner: false, canPublish: true }]);
});

test('intent policy exposes only requested tools and memory only for private user requests', () => {
  assert.deepEqual(classifyToolIntent('Find sources in my uploaded documents'), { knowledge: true, memory: false, code: false, calculate: false, runtime: false });
  const privateIntent = classifyToolIntent('What do you remember from last time? Calculate 2 + 2 and show runtime status.', { privateOutput: true, analysis: { math: true } });
  assert.deepEqual(privateIntent, { knowledge: false, memory: true, code: false, calculate: true, runtime: true });
  assert.equal(classifyToolIntent('What do you remember from last time?', { privateOutput: false }).memory, false);
});

test('local embedding helpers split bounded chunks and calculate cosine safely', () => {
  assert.equal(splitChunks('one\n\ntwo', 10).length, 1);
  assert.equal(splitChunks('abcdefghijklmnop', 4).length, 4);
  assert.equal(cosineSimilarity([1, 0], [2, 0]), 1);
  assert.equal(cosineSimilarity([1], [1, 0]), 0);
});
