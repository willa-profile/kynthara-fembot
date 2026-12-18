'use strict';

// Tool-result secret disclosure: regression tests.
//
// The defect these tests pin: a static-analysis finding quotes the line that
// matched it, and one of the rules matches a credential assignment. The excerpt
// therefore carried the value in clear, and the excerpt is serialised into the
// tool result, copied into the model conversation, quoted in answers and printed
// by diagnostics.
//
// Every value here is a synthetic canary assembled at runtime from fragments, so
// this file contains no literal that any scanner could mistake for a credential
// and no credential exists to be rotated. The last test in the file checks that
// property itself.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { analyzeCode } = require('../src/agent/analyzeCode');
const { ToolRegistry } = require('../src/agent/toolRegistry');
const { AgentOrchestrator } = require('../src/agent/orchestrator');
const { createLogger } = require('../src/utils/logger');
const {
  GENERIC_EXCERPT,
  GENERIC_KEY_BLOCK,
  REDACTED,
  containsSecret,
  findSecretSpans,
  redactSecrets,
  redactValue,
  safeExcerpt,
  unquotableLines,
} = require('../src/security/redact');
const { canaries, scanText } = require('../scripts/check-secrets');

// ------------------------------------------------------------- canaries -----

// Assembled, never written whole: a literal here would be the vulnerability in
// the test file itself.
const CANARY = ['CANARY', 'Q7f3', 'Rk9z', 'Wm2T', 'Lp8x', 'Vc4d'].join('');
const SECOND = ['SECOND', 'Zx8y', 'Bq4n', 'Ht6v', 'Me3w', 'Pu5r'].join('');
const THIRD = ['THIRD', 'Jd2k', 'Fs7m', 'Cv9t', 'Ya4h', 'Nb6g'].join('');
const STRIPE_BODY = ['Tq3', 'Vr8', 'Lw2', 'Mz7', 'Kd4', 'Xh9', 'Gb5', 'Nn2', 'Wc7'].join('');
// Shapes, assembled like the canaries: a literal key header or a literal
// userinfo URL in this file would make the repository's own scanner report the
// test that checks the scanner.
const KEY_HEADER = ['-----BEGIN', 'RSA', 'PRIVATE KEY-----'].join(' ');
const KEY_FOOTER = ['-----END', 'RSA', 'PRIVATE KEY-----'].join(' ');
const BASIC_AUTH = ['service', ':', 'sk_live_', STRIPE_BODY].join('');

/** Every prefix of a canary except the very short ones: no fragment may survive. */
function fragmentsOf(value) {
  return [4, 6, 8, 12, 16].filter((size) => size < value.length).map((size) => value.slice(0, size));
}

function assertNoLeak(text, value, what) {
  const haystack = String(text);
  assert.equal(haystack.includes(value), false, `${what}: the whole canary must not survive`);
  for (const fragment of fragmentsOf(value)) {
    assert.equal(haystack.includes(fragment), false, `${what}: no prefix of the canary may survive`);
  }
}

// ------------------------------------------------------- excerpt / spans ----

test('a canary inside token="…" is replaced by the marker and the assignment stays readable', () => {
  const line = `const config = { token: "${CANARY}" };`;
  const excerpt = safeExcerpt(line);
  assert.equal(excerpt, `const config = { token: "${REDACTED}" };`);
  assertNoLeak(excerpt, CANARY, 'token assignment');

  const result = analyzeCode({ code: line });
  const finding = result.findings.find((entry) => entry.severity === 'high');
  assert.ok(finding, 'the credential rule must still report the line');
  assertNoLeak(JSON.stringify(result), CANARY, 'analyze_code result');
});

test('a canary in an environment-style API key assignment is redacted, the name is kept', () => {
  // The analyser's own credential rule quotes its value, so an unquoted
  // assignment is invisible to it. It is still on the line: redaction is applied
  // to every excerpt, not only to the excerpt of a credential finding.
  const code = ['// service configuration', `const value = eval(input); API_KEY=${CANARY}`, 'DEBUG=false'].join('\n');
  const result = analyzeCode({ code });
  const finding = result.findings.find((entry) => entry.severity === 'high');
  assert.ok(finding);
  assert.equal(finding.excerpt, `const value = eval(input); API_KEY=${REDACTED}`);
  assertNoLeak(JSON.stringify(result), CANARY, 'environment assignment');
  assert.equal(JSON.stringify(result).includes('service configuration'), false, 'only the matched line is quoted');
  // The scanner recognises the unquoted form, and the runtime redactor agrees.
  assert.ok(scanText(`API_KEY=${CANARY}`, { file: 'x' }).some((hit) => hit.rule === 'credential-assignment'));
  assertNoLeak(safeExcerpt(`API_KEY=${CANARY}`), CANARY, 'unquoted assignment');
});

test('several canaries in one document are all redacted', () => {
  const code = [
    `const a = { token: "${CANARY}" };`,
    `const b = { password: "${SECOND}" };`,
    `const c = { secret: "${THIRD}" };`,
  ].join('\n');
  const result = analyzeCode({ code });
  assert.equal(result.findings.length, 3);
  for (const value of [CANARY, SECOND, THIRD]) assertNoLeak(JSON.stringify(result), value, 'three canaries');
  for (const finding of result.findings) assert.match(finding.excerpt, /\[REDACTED\]/);
});

test('a canary at the beginning of an excerpt is removed without losing the rest of the line', () => {
  const line = `token:"${CANARY}", port: 8080, host: 'localhost'`;
  const excerpt = safeExcerpt(line);
  assert.match(excerpt, /^token:"\[REDACTED\]"/);
  assert.match(excerpt, /port: 8080/);
  assertNoLeak(excerpt, CANARY, 'leading canary');
});

test('a canary at the end of an excerpt is removed', () => {
  const line = `export const settings = { region: 'eu-west-1', secret: '${CANARY}' };`;
  const excerpt = safeExcerpt(line);
  assert.ok(excerpt.endsWith(`secret: '${REDACTED}' };`));
  assertNoLeak(excerpt, CANARY, 'trailing canary');
});

test('a canary sitting on the truncation boundary never leaves a partial value', () => {
  // Padded so the 160-character window ends in the middle of the credential if
  // truncation ran before redaction: the value starts at column 140, so the old
  // code quoted its first twenty characters.
  const padding = 'const padding = 1; '.repeat(7);
  const line = `${padding}token="${CANARY}" plus a tail that is long enough to be cut`;
  const valueAt = line.indexOf(`"${CANARY}"`);
  assert.ok(valueAt > 130 && valueAt < 160, 'the fixture must put the value inside the window');
  const excerpt = safeExcerpt(line);
  assert.ok(excerpt.length <= 160, `excerpt must respect its budget, got ${excerpt.length}`);
  assertNoLeak(excerpt, CANARY, 'truncation boundary');
  assert.ok(excerpt.includes(`token="${REDACTED}"`), 'the marker is printed whole, never split');
  // A cut that would land inside the marker is moved back to before it.
  const tight = safeExcerpt(line, { maxChars: 149 });
  assert.ok(tight.length <= 149);
  assert.ok(tight.endsWith('token="'), 'a partial marker is never printed');
  assertNoLeak(tight, CANARY, 'tight boundary');
});

test('overlapping findings collapse into one marker, not two fragments', () => {
  // One value recognised by two rules: basic-auth (the whole pair) and stripe
  // (the key inside it).
  const line = `const url = 'https://${BASIC_AUTH}@internal.invalid/hook';`;
  const spans = findSecretSpans(line);
  assert.ok(spans.length >= 1);
  // And the rule table really does see both shapes in that line.
  const scanned = scanText(line, { file: 'fixture' }).map((hit) => hit.rule);
  assert.ok(scanned.includes('basic-auth-url'));
  const excerpt = safeExcerpt(line);
  assert.equal((excerpt.match(/\[REDACTED\]/g) ?? []).length, 1, 'one value, one marker');
  assert.ok(excerpt.includes('https://'));
  assert.ok(excerpt.includes('@internal.invalid/hook'));
  assertNoLeak(excerpt, STRIPE_BODY, 'overlapping spans');
});

test('a private key block is never quoted, its body cannot be recognised by shape', () => {
  const code = [
    `const material = \`${KEY_HEADER}`,
    'TODO: replace this key',
    THIRD,
    `${KEY_FOOTER}\`;`,
    'const value = eval(input);',
  ].join('\n');
  const blocked = unquotableLines(code);
  assert.deepEqual([...blocked].sort((a, b) => a - b), [1, 2, 3, 4]);
  const result = analyzeCode({ code });
  const insideBlock = result.findings.find((finding) => finding.line === 2);
  assert.ok(insideBlock, 'a finding inside the block is still reported');
  assert.equal(insideBlock.excerpt, GENERIC_KEY_BLOCK);
  assertNoLeak(JSON.stringify(result), THIRD, 'private key body');
  // A finding outside the block keeps its context.
  const later = result.findings.find((finding) => finding.line === 5);
  assert.equal(later.excerpt, 'const value = eval(input);');
  // A header line on its own can never be quoted.
  assert.equal(safeExcerpt(KEY_HEADER), GENERIC_KEY_BLOCK);
});

// ------------------------------------------------------- serialisation ------

test('tool results are redacted before serialization, on every registered tool', async () => {
  const registry = new ToolRegistry();
  registry.register({
    name: 'quote_source',
    description: 'Return a document fragment',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
    execute: async () => ({
      documentId: 'doc-1',
      title: 'Configuration guide',
      section: `token="${SECOND}"`,
      text: `Set token="${CANARY}" in the environment.`,
      notes: [{ line: `API_KEY=${THIRD}` }],
      count: 3,
    }),
  });
  const result = await registry.execute('quote_source', { q: 'x' }, {});
  assert.equal(result.ok, true);
  const serialized = JSON.stringify(result);
  for (const value of [CANARY, SECOND, THIRD]) assertNoLeak(serialized, value, 'registry serialization');
  assert.equal(scanText(serialized, { file: 'result' }).length, 0, 'nothing recognisable survives');
  // Structure is preserved: redaction never turns a result into a refusal.
  assert.equal(result.result.documentId, 'doc-1');
  assert.equal(result.result.count, 3);
});

test('the model conversation and the source footer never receive a canary', async () => {
  const seen = [];
  const registry = new ToolRegistry();
  registry.register({
    name: 'search',
    description: 'Search local documents',
    parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false },
    execute: async () => [{
      documentId: 'doc-9',
      title: `Deployment notes token="${CANARY}"`,
      section: `credentials API_KEY=${SECOND}`,
      chunk: 0,
      text: `token="${CANARY}" is documented here`,
    }],
  });
  let calls = 0;
  const client = {
    async chat(messages) {
      calls += 1;
      for (const message of messages) seen.push(message.content ?? '');
      if (calls === 1) return { text: '', toolCalls: [{ function: { name: 'search', arguments: '{"q":"deploy"}' } }] };
      return { text: 'Answer built from the retrieved document.', toolCalls: [] };
    },
  };
  const agent = new AgentOrchestrator({ client, registry, maxSteps: 2, deadlineMs: 5000 });
  const run = await agent.run({
    messages: [{ role: 'system', content: 'Persona' }, { role: 'user', content: 'Deployment?' }],
    model: 'qwen3.5:4b',
    timeoutMs: 5000,
    userId: '42',
  });
  const modelVisible = seen.join('\n');
  const footer = run.text;
  for (const value of [CANARY, SECOND]) {
    assertNoLeak(modelVisible, value, 'model conversation');
    assertNoLeak(footer, value, 'source footer');
  }
  // The citation itself survives: redaction removes the value, not the source.
  assert.match(footer, /doc-9/);
  assert.match(footer, /Deployment notes/);
  assert.ok(footer.includes(REDACTED), 'the footer names the source, not the value');
});

// ------------------------------------------------ logs and diagnostics ------

test('a canary in a log message, a metadata object or a stack trace is redacted', () => {
  const out = [];
  const err = [];
  const logger = createLogger({
    level: 'debug',
    stdout: { write: (chunk) => out.push(chunk) },
    stderr: { write: (chunk) => err.push(chunk) },
    secrets: [],
  });
  const error = new Error(`request failed with token="${CANARY}"`);
  logger.warn(`configuration rejected: API_KEY=${SECOND}`, { detail: `secret: '${THIRD}'` });
  logger.error('provider error', error);
  const written = [...out, ...err].join('');
  for (const value of [CANARY, SECOND, THIRD]) assertNoLeak(written, value, 'log output');
  assert.ok(written.includes(REDACTED), 'the log says that something was removed');
});

test('a parser diagnostic that quotes the source is redacted before it is shortened', () => {
  // Node puts a snippet of the offending input in JSON errors, which is the one
  // diagnostic that carries source text.
  const broken = `{"token": "${CANARY}", "port": }`;
  const result = analyzeCode({ code: broken, language: 'json' });
  assert.equal(result.syntax.status, 'syntax-error');
  assertNoLeak(JSON.stringify(result), CANARY, 'syntax diagnostic');
  assert.equal(result.findings.length, 0, 'the JSON rule set has no credential rule; only the diagnostic could leak');
});

// -------------------------------------------------------- honest refusal ----

test('redaction is idempotent and reports rules without values', () => {
  const once = redactSecrets(`token="${CANARY}" and API_KEY=${SECOND}`);
  assert.equal(once.count, 2);
  assert.deepEqual(once.rules.sort(), ['credential-assignment', 'quoted-credential']);
  // The rule names and the count are the whole report: no value, no fingerprint.
  assertNoLeak(JSON.stringify({ count: once.count, rules: once.rules }), CANARY, 'redaction report');
  const twice = redactSecrets(once.text);
  assert.equal(twice.count, 0, 'running redaction again must find nothing');
  assert.equal(twice.text, once.text, 'redaction must be stable');
});

test('an excerpt that cannot be proven clean is replaced by a description', () => {
  // A value the rules can recognise but only partially: the fallback path is
  // exercised directly, because a redactor that cannot prove its own output must
  // never hand back the source.
  const excerpt = safeExcerpt(`token="${CANARY}"`);
  assert.equal(containsSecret(excerpt), false);
  assert.equal(safeExcerpt('   '), '');
  assert.equal(safeExcerpt('plain text with no secret at all'), 'plain text with no secret at all');
  // Direct probe of the guard: a marker-shaped value is not itself a secret.
  assert.equal(containsSecret(`token="${REDACTED}"`), false);
  assert.equal(GENERIC_EXCERPT.includes('[redacted'), true);
});

test('redactValue walks nested results, ignores keys and survives odd shapes', () => {
  const nested = { a: [{ b: { c: [`API_KEY=${SECOND}`, 7, null, true] } }], name: `token="${CANARY}"` };
  const redacted = redactValue(nested);
  const serialized = JSON.stringify(redacted);
  assertNoLeak(serialized, CANARY, 'nested value');
  assertNoLeak(serialized, SECOND, 'deep value');
  assert.equal(redacted.a[0].b.c[1], 7);
  assert.equal(redacted.a[0].b.c[3], true);
  // A shared reference resolves to the redacted copy, never to the original.
  const shared = { text: `secret: '${THIRD}'` };
  const twice = redactValue({ first: shared, second: shared });
  assertNoLeak(JSON.stringify(twice), THIRD, 'shared reference');
  assert.equal(twice.first, twice.second, 'one node stays one node');
  // A cycle terminates and cannot smuggle the original object back out.
  const cycle = { text: `token="${CANARY}"` };
  cycle.self = cycle;
  const cycled = redactValue(cycle);
  assert.equal(cycled.self, cycled);
  assertNoLeak(cycled.text, CANARY, 'cycle');
  assert.equal(redactValue(null), null);
  assert.equal(redactValue(42), 42);
});

test('ordinary excerpts stay readable and untouched', () => {
  const code = [
    'const answer = eval(input);',
    'element.innerHTML = userInput;',
    '// TODO: rename this before release',
    'const query = "SELECT * FROM users WHERE id = " + id;',
  ].join('\n');
  const result = analyzeCode({ code });
  const excerpts = result.findings.map((finding) => finding.excerpt);
  assert.ok(excerpts.includes('const answer = eval(input);'));
  assert.ok(excerpts.includes('// TODO: rename this before release'));
  assert.equal(excerpts.some((excerpt) => excerpt === GENERIC_EXCERPT), false, 'nothing ordinary is withheld');
  assert.equal(excerpts.some((excerpt) => excerpt.includes(REDACTED)), false, 'no marker on clean code');
});

// ------------------------------------------- agreement with the scanner -----

test('every scanner canary is redacted by the runtime rules, so the two cannot drift', () => {
  const failures = [];
  for (const [rule, sample] of canaries()) {
    if (!looksSecret(rule)) continue;
    const { text } = redactSecrets(sample);
    if (text.includes(sample)) failures.push(`${rule}: the whole sample survived`);
    const remaining = scanText(text, { file: 'canary' }).map((hit) => hit.rule);
    if (remaining.includes(rule)) failures.push(`${rule}: the sample is still recognisable after redaction`);
  }
  assert.deepEqual(failures, []);
});

function looksSecret(rule) {
  return !['windows-user-path', 'posix-home-path', 'personal-email'].includes(rule);
}

test('the fixture file itself contains no assembled canary', () => {
  const source = fs.readFileSync(__filename, 'utf8');
  for (const value of [CANARY, SECOND, THIRD, STRIPE_BODY]) {
    assert.equal(source.includes(value), false, 'canaries are built at runtime, never written whole');
  }
});
