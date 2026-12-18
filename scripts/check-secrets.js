#!/usr/bin/env node
'use strict';

/**
 * Secret and personal-path scan for the tracked tree, and optionally for every
 * blob in the Git history.
 *
 * The check exists because the tree is the only thing a reader receives: an
 * archive of a commit carries no history, so anything left in a tracked file is
 * shipped with it. `prepare-public-snapshot.sh` performs a similar scan on the
 * export of a ref; this one runs on the working repository and is part of
 * `npm run check`, so a secret cannot reach a commit unnoticed.
 *
 * Design rules:
 *   - a finding never prints the matched value, only its file, line, the rule
 *     name and the length, so running the scan in a shared terminal or CI log
 *     cannot leak what it found;
 *   - every tracked file is scanned, including ones Git treats as binary: a
 *     token inside a `.png` or a minified bundle is still a token;
 *   - the detection rules are verified on every run against synthetic canaries
 *     assembled at runtime, so a rule that stops matching fails the build
 *     instead of silently reporting "clean";
 *   - an allowlist entry pins the SHA-256 of the exact matched value. Changing
 *     the value in the file invalidates the entry, and an entry with no match
 *     fails the check, so an allowlist cannot be used to smuggle new content in.
 *
 * Usage:
 *   node scripts/check-secrets.js                 scan tracked files
 *   node scripts/check-secrets.js --all-history   also scan every blob in history
 *   node scripts/check-secrets.js --json          machine-readable report
 *   node scripts/check-secrets.js --selftest      only run the canary self-test
 *   node scripts/check-secrets.js --root <dir>    scan another checkout
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { git, trackedFiles } = require('./lib/tracked-files');

// The table lives in `src/security/secretPatterns.js` because the runtime
// redactor has to recognise exactly what this check reports. Guarding commits and
// guarding tool results are the same question asked at two points in time.
const { RULES, looksLikeKeyMaterial } = require('../src/security/secretPatterns');

const ALLOWLIST_FILE = path.join('scripts', 'secret-scan-allow.json');
// Loaded lazily: the scanner must keep working in a checkout with no private
// denylist, and a missing denylist is only an error when one was requested.
let denylistModule = null;
function denylist() {
  if (!denylistModule) denylistModule = require('./lib/denylist');
  return denylistModule;
}
const MAX_FILE_BYTES = 4 * 1024 * 1024;

function fingerprint(value) {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 12);
}

/**
 * A file is scanned as UTF-8 text when it decodes cleanly, and as Latin-1
 * otherwise: Latin-1 maps every byte to one character, so a token embedded in
 * binary data is still a contiguous match instead of being dropped as "binary".
 */
function decodings(buffer) {
  const out = [];
  try {
    out.push(buffer.toString('utf8'));
  } catch {
    /* fall through to latin1 only */
  }
  const latin1 = buffer.toString('latin1');
  if (!out.length || latin1 !== out[0]) out.push(latin1);
  return out;
}

function scanText(text, { file, commit = null }) {
  const findings = [];
  const lines = text.split('\n');
  for (const rule of RULES) {
    const global = new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index];
      global.lastIndex = 0;
      let match;
      while ((match = global.exec(line)) !== null) {
        const value = rule.valueGroup ? match[rule.valueGroup] : match[0];
        if (!value) continue;
        // A generic credential value must look like key material: at least one
        // digit and one letter. `NODE_ENV_VARIABLE_TOKEN = something_long` and
        // `other.API_KEY` are namespaced identifiers, not credentials.
        if (rule.keyMaterial && !looksLikeKeyMaterial(value)) continue;
        findings.push({
          rule: rule.name,
          secret: Boolean(rule.secret),
          file,
          line: index + 1,
          commit,
          length: value.length,
          fingerprint: fingerprint(value),
        });
        if (match.index === global.lastIndex) global.lastIndex += 1;
      }
    }
  }
  return findings;
}

/**
 * Scan every tracked file for private identifiers from a local denylist.
 *
 * The list is not part of the repository: it names the accounts, repositories
 * and hostnames the owner does not want published. Passing it is optional, but
 * asking for it and not getting it is an error, never a silent skip.
 */
function scanTreeForDenylist(root, entries) {
  const findings = [];
  for (const file of trackedFiles(root)) {
    const absolute = path.join(root, file);
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    const buffer = fs.readFileSync(absolute);
    const seen = new Set();
    for (const text of decodings(buffer)) {
      for (const hit of denylist().scanTextForEntries(text, entries, file)) {
        const key = `${hit.file}:${hit.line}:${hit.entry}`;
        if (seen.has(key)) continue;
        seen.add(key);
        // The value is never carried into a finding: only its fingerprint, so a
        // report can be pasted anywhere without republishing the identifier.
        findings.push({
          rule: 'private-identifier',
          secret: true,
          file: hit.file,
          line: hit.line,
          commit: null,
          length: null,
          fingerprint: hit.entry,
        });
      }
    }
  }
  return findings;
}

function scanTree(root) {
  const findings = [];
  for (const file of trackedFiles(root)) {
    const absolute = path.join(root, file);
    let stat;
    try {
      stat = fs.statSync(absolute);
    } catch {
      continue; // a deleted-but-still-indexed path: nothing to scan
    }
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) continue;
    const buffer = fs.readFileSync(absolute);
    const seen = new Set();
    for (const text of decodings(buffer)) {
      for (const finding of scanText(text, { file })) {
        const key = `${finding.rule}:${finding.line}:${finding.fingerprint}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(finding);
      }
    }
  }
  return findings;
}

function scanHistory(root) {
  const findings = [];
  const names = git(root, ['rev-list', '--objects', '--all']).split('\n').filter(Boolean);
  const objects = names.map((line) => {
    const space = line.indexOf(' ');
    return { sha: line.slice(0, space), file: space === -1 ? '' : line.slice(space + 1) };
  });
  const blobs = execFileSync('git', ['-C', root, 'cat-file', '--batch'], {
    input: objects.map((object) => object.sha).join('\n') + '\n',
    maxBuffer: 512 * 1024 * 1024,
  });
  // `cat-file --batch` output: "<sha> <type> <size>\n<content>\n"
  let offset = 0;
  for (const object of objects) {
    const headerEnd = blobs.indexOf(10, offset);
    if (headerEnd === -1) break;
    const header = blobs.slice(offset, headerEnd).toString('utf8').split(' ');
    const size = Number(header[2]);
    if (header[1] !== 'blob' || !Number.isFinite(size)) {
      offset = headerEnd + 1 + (Number.isFinite(size) ? size + 1 : 0);
      continue;
    }
    const content = blobs.subarray(headerEnd + 1, headerEnd + 1 + size);
    offset = headerEnd + 1 + size + 1;
    if (content.length > MAX_FILE_BYTES) continue;
    const seen = new Set();
    for (const text of decodings(content)) {
      for (const finding of scanText(text, { file: object.file || '(unnamed blob)', commit: object.sha.slice(0, 9) })) {
        const key = `${finding.rule}:${finding.line}:${finding.fingerprint}`;
        if (seen.has(key)) continue;
        seen.add(key);
        findings.push(finding);
      }
    }
  }
  return findings;
}

function loadAllowlist(root) {
  const file = path.join(root, ALLOWLIST_FILE);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && parsed.entries ? parsed.entries : {};
  } catch (error) {
    throw new Error(`${ALLOWLIST_FILE} is not valid JSON: ${error.message}`);
  }
}

/**
 * An entry is keyed by file, then lists rule names with the fingerprints that
 * were reviewed. A value whose fingerprint is not listed is a finding; an entry
 * that no longer matches anything is reported as stale instead of being ignored.
 */
function applyAllowlist(findings, allowlist) {
  const allowed = [];
  const remaining = [];
  const used = new Set();
  for (const finding of findings) {
    const entries = allowlist[finding.file];
    const match = entries?.find((entry) => entry.rule === finding.rule && entry.fingerprint === finding.fingerprint);
    if (match) {
      used.add(`${finding.file}|${finding.rule}|${finding.fingerprint}`);
      allowed.push({ ...finding, reason: match.reason ?? 'reviewed' });
    } else {
      remaining.push(finding);
    }
  }
  const stale = [];
  for (const [file, entries] of Object.entries(allowlist)) {
    for (const entry of entries ?? []) {
      if (!used.has(`${file}|${entry.rule}|${entry.fingerprint}`)) stale.push({ file, rule: entry.rule, fingerprint: entry.fingerprint });
    }
  }
  return { remaining, allowed, stale };
}

// ---------------------------------------------------------------- canaries ----

/**
 * Synthetic values, assembled at runtime so this file contains no literal that
 * looks like what it detects. Returns a list of [rule, sample] pairs.
 */
function canaries() {
  const repeat = (character, count) => character.repeat(count);
  const hex = '0123456789abcdef'.repeat(3);
  return [
    ['discord-bot-token', `M${repeat('a', 25)}.${repeat('b', 6)}.${repeat('c', 30)}`],
    ['discord-webhook', `https://discord.com/api/webhooks/${'123456789012345678'}/${repeat('z', 30)}`],
    ['google-api-key', `AI${'za'}${repeat('B', 35)}`],
    ['github-token', `gh${'p'}_${repeat('D', 36)}`],
    ['openai-key', `sk-${repeat('E', 32)}`],
    ['slack-token', `xox${'b'}-${'1234567890'}-${repeat('F', 20)}`],
    ['slack-webhook', `https://hooks.slack.com/services/${'T00000000'}/${'B00000000'}/${repeat('G', 24)}`],
    ['huggingface-token', `hf${'_'}${repeat('H', 34)}`],
    ['gitlab-token', `gl${'pat'}-${repeat('I', 20)}`],
    ['npm-token', `np${'m'}_${repeat('J', 36)}`],
    ['stripe-key', `sk${'_'}${'live'}_${repeat('K', 24)}`],
    ['google-oauth-secret', `GOC${'SPX'}-${repeat('L', 24)}`],
    ['aws-access-key', `AK${'IA'}${hex.toUpperCase().slice(0, 16)}`],
    ['private-key-block', `-----BEGIN ${'RSA '}PRIVATE KEY-----`],
    ['basic-auth-url', `https://canary:${repeat('s', 12)}@internal.invalid/path`],
    ['credential-assignment', `SOME_SERVICE_TOKEN=${'A1b2C3d4'.repeat(5)}`],
    ['windows-user-path', `C:\\${'Users'}\\canary-machine\\project`],
    ['posix-home-path', `/ho${'me'}/canary-machine/project`],
    ['personal-email', `canary${'@'}mail.invalid`],
  ];
}

function selftest() {
  const failures = [];
  for (const [rule, sample] of canaries()) {
    const hits = scanText(sample, { file: 'canary' });
    if (!hits.some((hit) => hit.rule === rule)) failures.push(`rule "${rule}" no longer matches its canary`);
  }
  // A benign sample must stay clean: placeholders and documentation paths.
  const benign = [
    'GEMINI_API_KEY=',
    'DISCORD_TOKEN=""',
    'GEMINI_API_KEY=<your key>',
    'Set `BOT_OWNER_IDS` to your own id.',
    'cd C:\\fembot && npm ci',
    'See /home/user/project and C:\\Users\\Owner\\app',
    'contact: maintainer@example.com',
    'const token = process.env.DISCORD_TOKEN;',
    // The prefixes on their own are documentation, not credentials.
    'Both `hf_` and `sk-` prefixes are recognised; `glpat-` is GitLab, `npm_` is npm.',
    'stripe keys look like sk_live_ followed by the secret',
  ].join('\n');
  const noise = scanText(benign, { file: 'benign' });
  for (const hit of noise) failures.push(`rule "${hit.rule}" fires on a benign line ${hit.line}`);
  return failures;
}

// ------------------------------------------------------------------- report ----

function formatReport({ findings, allowed, stale, history, json }) {
  if (json) return JSON.stringify({ findings, allowed, stale, history }, null, 2);
  const lines = [];
  for (const finding of findings) {
    const where = finding.commit ? `${finding.file}@${finding.commit}` : `${finding.file}:${finding.line}`;
    lines.push(`  ${where}  ${finding.rule}  ${finding.secret ? 'secret' : 'personal'}  length=${finding.length}  fingerprint=${finding.fingerprint}`);
  }
  for (const staleEntry of stale) lines.push(`  stale allowlist entry: ${staleEntry.file} ${staleEntry.rule} ${staleEntry.fingerprint}`);
  return lines.join('\n');
}

function main(argv) {
  const options = { root: process.cwd(), history: false, json: false, selftest: false, denylist: null };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--all-history') options.history = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--selftest') options.selftest = true;
    // Both `--root <dir>` and `--root=<dir>` are accepted: the English-only
    // check uses the first form, and two checks in one build should not need the
    // reader to remember which spelling belongs to which script.
    else if (arg === '--root') {
      const value = argv[index + 1];
      if (!value) throw new Error('--root needs a directory');
      options.root = path.resolve(value);
      index += 1;
    } else if (arg.startsWith('--root=')) options.root = path.resolve(arg.slice('--root='.length));
    else if (arg === '--denylist') {
      const value = argv[index + 1];
      if (!value) throw new Error('--denylist needs a file');
      options.denylist = path.resolve(value);
      index += 1;
    } else if (arg.startsWith('--denylist=')) options.denylist = path.resolve(arg.slice('--denylist='.length));
    else throw new Error(`Unknown option: ${arg}`);
  }

  const failures = selftest();
  if (options.selftest) {
    if (failures.length) {
      console.error(failures.map((line) => `FAIL  ${line}`).join('\n'));
      return 1;
    }
    console.log(`ok  ${canaries().length} detection rules match their canaries; benign samples stay clean`);
    return 0;
  }

  let denyEntries = [];
  if (options.denylist) {
    const loaded = denylist().loadDenylist(options.denylist);
    if (!loaded.ok) {
      console.error(`check-secrets: ${loaded.reason}`);
      if (loaded.hint) console.error(`check-secrets: ${loaded.hint}`);
      for (const problem of loaded.problems ?? []) console.error(`check-secrets: ${problem}`);
      return 2;
    }
    denyEntries = loaded.entries;
  }

  const treeFindings = scanTree(options.root).concat(
    denyEntries.length ? scanTreeForDenylist(options.root, denyEntries) : [],
  );
  const historyFindings = options.history ? scanHistory(options.root) : [];
  const allowlist = loadAllowlist(options.root);
  const { remaining, allowed, stale } = applyAllowlist(treeFindings, allowlist);

  if (options.json) {
    console.log(formatReport({ findings: remaining, allowed, stale, history: historyFindings, json: true }));
  } else {
    console.log(`scanned ${trackedFiles(options.root).length} tracked file(s) with ${RULES.length} rules${options.history ? ' and every blob in history' : ''}`);
    if (remaining.length) console.log(`\nfindings in the tracked tree (${remaining.length}):\n${formatReport({ findings: remaining, allowed, stale, history: [], json: false })}`);
    if (stale.length) console.log(`\nstale allowlist entries (${stale.length}): remove the entry or restore the reviewed value`);
    if (allowed.length) console.log(`\nreviewed exceptions (${allowed.length}):`);
    for (const entry of allowed) console.log(`  ${entry.file}  ${entry.rule}  ${entry.fingerprint}  ${entry.reason}`);
    if (options.history) {
      const distinct = new Set(historyFindings.map((finding) => `${finding.rule}:${finding.fingerprint}`));
      console.log(`\nhistory findings: ${historyFindings.length} match(es), ${distinct.size} distinct value(s) — history is read-only, rotate anything live`);
      for (const finding of historyFindings.slice(0, 40)) console.log(`  ${finding.file}@${finding.commit}  ${finding.rule}  length=${finding.length}  fingerprint=${finding.fingerprint}`);
      if (historyFindings.length > 40) console.log(`  … ${historyFindings.length - 40} more`);
    }
  }

  if (failures.length) {
    console.error(failures.map((line) => `FAIL  ${line}`).join('\n'));
    return 1;
  }
  // History findings are reported, never fatal: the past cannot be changed
  // without rewriting history, which this project deliberately does not do.
  return remaining.length || stale.length ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`check-secrets: ${error.message}`);
    process.exitCode = 2;
  }
}

module.exports = {
  RULES, scanText, scanTree, scanTreeForDenylist, scanHistory, applyAllowlist, selftest, canaries, fingerprint,
};
