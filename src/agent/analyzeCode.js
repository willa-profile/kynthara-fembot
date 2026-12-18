'use strict';

const vm = require('node:vm');

const {
  GENERIC_KEY_BLOCK, QUOTED_CREDENTIAL, redactSecrets, safeExcerpt, unquotableLines,
} = require('../security/redact');

const MAX_CODE_CHARS = 12_000;
// One source line per finding: enough to see the shape of the code, short enough
// that twenty findings stay inside a tool-result budget.
const EXCERPT_CHARS = 160;
const LANGUAGE_HINTS = Object.freeze({
  javascript: /\b(?:const|let|var|function|require\s*\(|=>|async\s+function)\b|\b(?:import|export)\s+.*\bfrom\b/s,
  python: /^\s*(?:def |class |import |from .+ import )|\b(?:print|lambda|elif|None|self)\b/m,
  typescript: /\b(?:interface|type)\s+[A-Z_a-z]|:\s*(?:string|number|boolean|unknown)\b/,
  java: /\b(?:public|private|protected)\s+(?:static\s+)?(?:class|void|int|String)\b/,
  c: /#include\s*<[^>]+>|\bint\s+main\s*\(/,
  rust: /\b(?:fn|let mut|use)\s+[a-z_]+|->\s*(?:Result|String|i\d+)/,
  go: /\bpackage\s+main\b|\bfunc\s+\w+\s*\([^)]*\)/,
  sql: /\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE\s+TABLE)\b/i,
});

function detectLanguage(code, hint = '') {
  const requested = String(hint ?? '').toLowerCase().replace(/[^a-z+#]/g, '');
  const aliases = { js: 'javascript', jsx: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', cc: 'cpp', hpp: 'cpp', csharp: 'csharp', cs: 'csharp', rs: 'rust', golang: 'go' };
  if (requested) return aliases[requested] ?? requested;
  const text = String(code ?? '');
  const trimmed = text.trim();
  if (/^[{[]/.test(trimmed)) {
    try { JSON.parse(trimmed); return 'json'; } catch { /* likely a code block; continue detection */ }
  }
  for (const [language, pattern] of Object.entries(LANGUAGE_HINTS)) if (pattern.test(text)) return language;
  return 'unknown';
}

function findings(code) {
  const rules = [
    { re: /\beval\s*\(|\bnew\s+Function\s*\(/g, severity: 'high', message: 'Dynamic code execution broadens the attack surface; avoid it for untrusted input.' },
    { re: /\b(?:child_process|execSync|spawnSync|shell\s*:\s*true)\b/g, severity: 'high', message: 'Process or shell execution needs strict authorization and argument handling.' },
    { re: /\b(?:innerHTML|outerHTML)\s*=/g, severity: 'medium', message: 'HTML injection risk if the assigned value contains untrusted input.' },
    // The expression is shared with the redactor, so the excerpt of this finding
    // is guaranteed to lose exactly the value the finding is about.
    { re: QUOTED_CREDENTIAL.pattern, severity: 'high', message: 'Possible hard-coded credential; rotate it if it is real and load it from protected configuration.' },
    { re: /\b(?:pickle\.loads|yaml\.load)\s*\(/g, severity: 'high', message: 'Deserializing untrusted data can instantiate unsafe objects; prefer a safe parser.' },
    { re: /\b(?:SELECT|UPDATE|DELETE|INSERT)\b[^\n;]{0,120}(?:\+\s*\w+|\$\{)/gi, severity: 'medium', message: 'Possible SQL construction from concatenated input; use parameterized statements.' },
    { re: /\b(?:TODO|FIXME|XXX)\b/g, severity: 'low', message: 'Unfinished-work marker; verify this path before relying on it.' },
  ];
  const source = String(code);
  const lines = source.split('\n');
  // Lines inside a private key block are never quoted: the header is recognised
  // but the body is plain encoded material that no pattern can identify.
  const blocked = unquotableLines(source);
  const output = [];
  for (const rule of rules) {
    rule.re.lastIndex = 0;
    for (const match of source.matchAll(rule.re)) {
      const before = source.slice(0, match.index);
      const line = before.split('\n').length;
      const excerpt = blocked.has(line)
        ? GENERIC_KEY_BLOCK
        : safeExcerpt(lines[line - 1] ?? '', { maxChars: EXCERPT_CHARS });
      output.push({ severity: rule.severity, line, excerpt, message: rule.message });
      if (output.length >= 20) return output;
    }
  }
  return output.sort((a, b) => a.line - b.line || ['high', 'medium', 'low'].indexOf(a.severity) - ['high', 'medium', 'low'].indexOf(b.severity));
}

function delimiterCheck(code) {
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const stack = [];
  let quote = null, escaped = false, lineComment = false, blockComment = false;
  let line = 1;
  const source = String(code);
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i], next = source[i + 1];
    if (char === '\n') { line += 1; lineComment = false; }
    if (lineComment) continue;
    if (blockComment) { if (char === '*' && next === '/') blockComment = false, i += 1; continue; }
    if (quote) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === quote) quote = null;
      continue;
    }
    if ((char === '/' && next === '/')) { lineComment = true; i += 1; continue; }
    if ((char === '/' && next === '*')) { blockComment = true; i += 1; continue; }
    if (char === '"' || char === "'" || char === '`') { quote = char; continue; }
    if ('([{'.includes(char)) stack.push({ char, line });
    else if (pairs[char]) {
      const open = stack.pop();
      if (!open || open.char !== pairs[char]) return { ok: false, line, error: `Unexpected closing delimiter ${char}` };
    }
  }
  if (quote && quote !== '`') return { ok: false, line, error: 'Unclosed string literal (approximate check)' };
  if (stack.length) return { ok: false, line: stack.at(-1).line, error: `Unclosed delimiter ${stack.at(-1).char}` };
  return { ok: true };
}

/**
 * A parser message can quote the source it choked on. The message is redacted
 * before it is shortened, so a truncated excerpt can never end mid-credential.
 */
function diagnostic(message) {
  return redactSecrets(String(message ?? '')).text.slice(0, 240);
}

function analyzeCode({ code, language: languageHint = '' } = {}) {
  const text = String(code ?? '');
  if (!text.trim()) return { ok: false, error: 'No code was provided.' };
  if (text.length > MAX_CODE_CHARS) return { ok: false, error: `Code exceeds the ${MAX_CODE_CHARS}-character analysis limit.` };
  const language = detectLanguage(text, languageHint);
  let syntax = { checked: false, status: 'not-checked', note: 'A complete parser for this language is not available; only bounded static heuristics were used.' };
  if (language === 'javascript') {
    try {
      // vm.Script parses/compiles source but is never run; no user statements execute.
      new vm.Script(text, { filename: '<user-code-static-analysis>' });
      syntax = { checked: true, status: 'parsed', note: 'JavaScript syntax parsed in-process; the program was not run.' };
    } catch (error) {
      const line = Number(error?.lineNumber) || Number(String(error?.stack ?? '').match(/<user-code-static-analysis>:(\d+)/)?.[1]) || null;
      syntax = { checked: true, status: 'syntax-error', line, error: diagnostic(error?.message ?? 'Syntax error') };
    }
  } else if (language === 'json') {
    try { JSON.parse(text); syntax = { checked: true, status: 'parsed', note: 'JSON parsed successfully.' }; }
    catch (error) {
      const pos = Number(String(error.message).match(/position (\d+)/i)?.[1]);
      const line = Number.isFinite(pos) ? text.slice(0, pos).split('\n').length : null;
      syntax = { checked: true, status: 'syntax-error', line, error: diagnostic(error.message) };
    }
  } else {
    const approximate = delimiterCheck(text);
    if (!approximate.ok) syntax = { checked: false, status: 'possible-delimiter-error', line: approximate.line, error: approximate.error, note: 'Heuristic only; not a full parser.' };
  }
  const issues = findings(text);
  return {
    ok: true,
    language,
    syntax,
    findings: issues,
    executed: false,
    compiled: false,
    summary: issues.length ? `Found ${issues.length} static concern(s); review them in context.` : 'No configured static-pattern finding. This is not proof that the code is correct or safe.',
  };
}

module.exports = { MAX_CODE_CHARS, analyzeCode, delimiterCheck, detectLanguage };
