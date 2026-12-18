'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const run = promisify(execFile);
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

test('evaluation runs real HTTP protocol sequentially, saves raw text, and unloads models', async () => {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      requests.push({ path: req.url, body });
      let result = {};
      if (req.url === '/api/tags') result = { models: [{ name: 'qwen2.5:1.5b' }, { name: 'qwen3.5:4b' }] };
      if (req.url === '/api/ps') result = { models: [] };
      if (req.url === '/api/chat') result = { message: { content: 'Тестовый ответ сервера, не свидетельство качества модели.' }, eval_count: 12 };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(result));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    for (const pipeline of ['raw', 'engine']) {
      requests.length = 0;
      const { stdout } = await run(process.execPath, ['scripts/model-eval.js', '--run', '--pipeline', pipeline,
        '--models', 'qwen2.5:1.5b,qwen3.5:4b'], {
        env: { ...process.env, OLLAMA_URL: `http://127.0.0.1:${server.address().port}` },
      });
      const report = JSON.parse(stdout);
      assert.equal(report.results.length, 2);
      // 12 quality cases + 8 dialogue suites + the 14 PR #20 and 7 PR #21 suites.
      assert.equal(report.results[0].suites.length, 41);
      const first = report.results[0].suites[0].turns[0];
      assert.equal(first.manualScores.factuality, null);
      assert.ok(first.ms >= 0);
      if (pipeline === 'raw') assert.match(first.assistant, /Тестовый ответ сервера/);
      else {
        assert.ok(first.attempts.length > 0);
        assert.equal(first.attempts[0].text, 'Тестовый ответ сервера, не свидетельство качества модели.');
        assert.equal(first.attempts[0].evalCount, 12);
        assert.ok(first.attempts[0].options.num_ctx > 0);
        assert.equal(typeof first.assistant, 'string');
      }
      const unloads = requests.filter((item) => item.path === '/api/generate' && item.body.keep_alive === 0);
      assert.equal(unloads.length, 2);
      const secondModel = requests.findIndex((item) => item.path === '/api/chat' && item.body.model === 'qwen3.5:4b');
      assert.ok(requests.indexOf(unloads[0]) < secondModel);
      assert.ok(!requests.some((item) => item.path === '/api/pull'));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});


test('evaluation writes UTF-8 safely and signals missing models without generating answers', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fembot-eval-'));
  let chats = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/chat') chats++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ models: [] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const output = path.join(dir, 'report.json');
  const env = { ...process.env, OLLAMA_URL: `http://127.0.0.1:${server.address().port}` };
  const args = ['scripts/model-eval.js', '--run', '--models', 'qwen3.5:4b', '--output', output];
  try {
    await assert.rejects(run(process.execPath, args, { env }), (error) => error.code === 1);
    const report = JSON.parse(fs.readFileSync(output, 'utf8'));
    assert.equal(report.results[0].installed, false);
    assert.deepEqual(report.results[0].suites, []);
    const before = fs.readFileSync(output);
    await assert.rejects(run(process.execPath, args, { env }), /Output file already exists/);
    assert.deepEqual(fs.readFileSync(output), before);
    assert.equal(chats, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
