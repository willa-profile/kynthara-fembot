'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_MODEL_ID,
  ModelManager,
  ModelUnavailableError,
  SUPPORTED_MODELS,
  UnknownModelError,
  isModelInstalled,
  resolveSupportedModel,
} = require('../src/ai/modelManager');
const { StateStore } = require('../src/storage/stateStore');

const ALL_IDS = [
  'qwen2.5:1.5b',
  'qwen3.5:0.8b',
  'qwen3.5:4b',
  'huihui_ai/gemma3-abliterated:1b',
  'maternion/minicpm5-heretic:2b-q4_K_M',
];

function makeClient({ models = ALL_IDS, unloadCalls = [] } = {}) {
  return {
    unloadCalls,
    async listModels() {
      return [...models];
    },
    async unload(modelId) {
      unloadCalls.push(modelId);
    },
  };
}

function makeLogger() {
  const logs = [];
  const push = (level) => (message) => logs.push({ level, message: String(message) });
  return { logs, error: push('error'), warn: push('warn'), info: push('info'), debug: push('debug') };
}

function tempStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'uwu-model-'));
  const filePath = path.join(directory, 'state.json');
  return {
    directory,
    filePath,
    store: new StateStore({ filePath }),
    cleanup() {
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('supported model IDs are exact and fixed', () => {
  assert.deepEqual(SUPPORTED_MODELS.map((model) => model.id), ALL_IDS);
  assert.equal(DEFAULT_MODEL_ID, 'qwen3.5:4b');
  assert.equal(resolveSupportedModel('qwen25').id, 'qwen2.5:1.5b');
  assert.equal(resolveSupportedModel('qwen35').id, 'qwen3.5:0.8b');
  assert.equal(resolveSupportedModel('qwen35-4b').id, 'qwen3.5:4b');
  assert.equal(resolveSupportedModel('gemma').id, 'huihui_ai/gemma3-abliterated:1b');
  assert.equal(resolveSupportedModel('minicpm').id, 'maternion/minicpm5-heretic:2b-q4_K_M');
  assert.equal(resolveSupportedModel('maternion/minicpm5-heretic:2b-q4_K_M').alias, 'minicpm');
});

test('arbitrary model IDs are rejected', () => {
  assert.equal(resolveSupportedModel('gpt-4o'), null);
  assert.equal(resolveSupportedModel('../../etc/passwd'), null);
  assert.equal(resolveSupportedModel('qwen2.5:1.5b; rm -rf /'), null);
});

test('initialize picks the default model when no state exists', async () => {
  const temp = tempStore();
  try {
    const manager = new ModelManager({
      client: makeClient(),
      storage: temp.store,
      logger: makeLogger(),
    });

    assert.equal(await manager.initialize(), true);
    assert.equal(manager.getCurrent().id, 'qwen3.5:4b');
    assert.equal(temp.store.load().modelId, 'qwen3.5:4b');
  } finally {
    temp.cleanup();
  }
});

test('initialize restores the persisted model', async () => {
  const temp = tempStore();
  try {
    temp.store.save({ modelId: 'qwen3.5:0.8b' });
    const manager = new ModelManager({
      client: makeClient(),
      storage: temp.store,
      logger: makeLogger(),
    });

    assert.equal(await manager.initialize(), true);
    assert.equal(manager.getCurrent().id, 'qwen3.5:0.8b');
  } finally {
    temp.cleanup();
  }
});

test('successful switching persists the model and unloads the previous one', async () => {
  const temp = tempStore();
  const unloadCalls = [];
  try {
    const manager = new ModelManager({
      client: makeClient({ unloadCalls }),
      storage: temp.store,
      logger: makeLogger(),
    });
    await manager.initialize();

    const result = await manager.setModel('minicpm');

    assert.equal(result.changed, true);
    assert.equal(result.previous, 'qwen3.5:4b');
    assert.equal(result.model.id, 'maternion/minicpm5-heretic:2b-q4_K_M');
    assert.equal(temp.store.load().modelId, 'maternion/minicpm5-heretic:2b-q4_K_M');
    assert.deepEqual(unloadCalls, ['qwen3.5:4b']);
  } finally {
    temp.cleanup();
  }
});

test('switching to the same model is a no-op', async () => {
  const manager = new ModelManager({
    client: makeClient(),
    storage: { load: () => ({}), save: () => {} },
    logger: makeLogger(),
  });
  await manager.initialize();

  const result = await manager.setModel('qwen35-4b');
  assert.equal(result.changed, false);
  assert.equal(result.model.id, 'qwen3.5:4b');
});

test('an unknown alias fails and leaves the previous model active', async () => {
  const manager = new ModelManager({
    client: makeClient(),
    storage: { load: () => ({}), save: () => {} },
    logger: makeLogger(),
  });
  await manager.initialize();

  await assert.rejects(() => manager.setModel('not-a-model'), UnknownModelError);
  assert.equal(manager.getCurrent().id, 'qwen3.5:4b');
});

test('a missing Ollama model fails and leaves the previous model active', async () => {
  const temp = tempStore();
  try {
    const manager = new ModelManager({
      client: makeClient({ models: ['qwen2.5:1.5b'] }),
      storage: temp.store,
      logger: makeLogger(),
    });
    await manager.initialize();

    await assert.rejects(() => manager.setModel('gemma'), ModelUnavailableError);
    assert.equal(manager.getCurrent().id, 'qwen2.5:1.5b');
    assert.equal(temp.store.load().modelId, 'qwen2.5:1.5b');
  } finally {
    temp.cleanup();
  }
});

test('a persistence failure leaves the previous model active', async () => {
  const storage = {
    load: () => ({ modelId: 'qwen2.5:1.5b' }),
    save: () => {
      throw new Error('disk full');
    },
  };
  const manager = new ModelManager({ client: makeClient(), storage, logger: makeLogger() });

  await assert.rejects(() => manager.setModel('gemma'), /persist/i);
  assert.equal(manager.getCurrent().id, 'qwen2.5:1.5b');
});

test('a generation keeps its original model during a concurrent switch', async () => {
  const temp = tempStore();
  const unloadCalls = [];
  try {
    const manager = new ModelManager({
      client: makeClient({ unloadCalls }),
      storage: temp.store,
      logger: makeLogger(),
    });
    await manager.initialize();

    const lease = manager.beginGeneration();
    assert.equal(lease.model.id, 'qwen3.5:4b');

    await manager.setModel('gemma');
    assert.equal(manager.getCurrent().id, 'huihui_ai/gemma3-abliterated:1b');
    assert.equal(lease.model.id, 'qwen3.5:4b');
    assert.deepEqual(unloadCalls, [], 'in-flight model must not be unloaded');

    lease.release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(unloadCalls, ['qwen3.5:4b']);
  } finally {
    temp.cleanup();
  }
});

test('isModelInstalled requires an exact supported ID', () => {
  assert.equal(isModelInstalled(ALL_IDS, 'qwen2.5:1.5b'), true);
  assert.equal(isModelInstalled(ALL_IDS, 'qwen2.5:1.5b:latest'), false);
  assert.equal(isModelInstalled(['qwen2.5-coder:14b'], 'qwen2.5:1.5b'), false);
});
