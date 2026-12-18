'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { OllamaClient } = require('../src/ai/ollama');

test('Ollama client sends native JSON-schema tools and preserves tool-only responses', async () => {
  let posted;
  const client = new OllamaClient({ fetchImpl: async (url, init) => {
    assert.equal(url, 'http://127.0.0.1:11434/api/chat');
    posted = JSON.parse(init.body);
    return new Response(JSON.stringify({ message: { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'knowledge_search', arguments: { query: 'local' } } }] }, done_reason: 'tool_calls' }), { status: 200, headers: { 'content-type': 'application/json' } });
  } });
  const result = await client.chat([{ role: 'system', content: 'canonical' }, { role: 'user', content: 'search' }], { returnDetails: true, tools: [{ type: 'function', function: { name: 'knowledge_search', parameters: { type: 'object', properties: {} } } }] });
  assert.equal(posted.model, 'qwen3.5:4b');
  assert.equal(posted.think, false);
  assert.equal(posted.tools[0].function.name, 'knowledge_search');
  assert.equal(result.text, '');
  assert.equal(result.toolCalls[0].id, 'c1');
});

test('Ollama embeddings require an explicit configured local model', async () => {
  let requestCount = 0;
  const client = new OllamaClient({ fetchImpl: async (url, init) => {
    requestCount += 1;
    assert.equal(url, 'http://127.0.0.1:11434/api/embed');
    assert.equal(JSON.parse(init.body).model, 'nomic-embed-text:latest');
    return new Response(JSON.stringify({ embeddings: [[0.1, 0.2]] }), { status: 200 });
  } });
  await assert.rejects(client.embed('text'), /explicitly configured/);
  assert.equal(requestCount, 0);
  assert.deepEqual(await client.embed('text', { model: 'nomic-embed-text:latest' }), [0.1, 0.2]);
  assert.equal(requestCount, 1);
});
