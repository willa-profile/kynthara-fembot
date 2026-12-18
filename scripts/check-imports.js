#!/usr/bin/env node
'use strict';

/**
 * Dependency and import integrity check.
 *
 * Fails the build when:
 *   1. a relative `require` points at a file that does not exist;
 *   2. a third-party `require` is not declared in package.json dependencies;
 *   3. the source graph contains a circular dependency;
 *   4. a module is not reachable from any entry point and nothing requires it,
 *      which is how a removed subsystem leaves corpses behind.
 *
 * This is a static check: it never executes the modules, so it stays fast and
 * cannot be affected by runtime side effects.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const DIRS = ['src', 'scripts'];
// Modules that are legitimately never required: anything runnable directly
// (`node src/index.js`, `node scripts/x.js`) and the `index.js` facades that
// define a subsystem's public surface.
const isEntryPoint = (file) => path.basename(file) === 'index.js'
  || path.relative(ROOT, file).startsWith('scripts' + path.sep);
const BUILTINS = new Set(require('node:module').builtinModules);

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      walk(full, out);
    } else if (entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

function requiresOf(file) {
  const source = fs.readFileSync(file, 'utf8');
  const found = [];
  for (const match of source.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) found.push(match[1]);
  // Dynamic requires are opaque to a static check; report them so they are at
  // least visible in the output rather than silently unverified.
  for (const match of source.matchAll(/require\(\s*`/g)) found.push(`<dynamic@${match.index}>`);
  return found;
}

function resolveRelative(from, request) {
  const base = path.resolve(path.dirname(from), request);
  const candidates = [base, `${base}.js`, path.join(base, 'index.js')];
  return candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile()) ?? null;
}

const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const declared = new Set(Object.keys(packageJson.dependencies ?? {}));

const files = DIRS.flatMap((dir) => walk(path.join(ROOT, dir)));
const problems = [];
const graph = new Map();
const dynamic = [];

for (const file of files) {
  const deps = new Set();
  for (const request of requiresOf(file)) {
    const rel = path.relative(ROOT, file);
    if (request.startsWith('<dynamic')) {
      dynamic.push(`${rel} (${request})`);
      continue;
    }
    if (request.startsWith('.')) {
      const target = resolveRelative(file, request);
      if (!target) problems.push(`${rel}: missing relative require '${request}'`);
      else deps.add(target);
      continue;
    }
    const bare = request.startsWith('node:') ? request : request.split('/')[0].startsWith('@')
      ? request.split('/').slice(0, 2).join('/')
      : request.split('/')[0];
    if (BUILTINS.has(bare) || bare.startsWith('node:')) continue;
    if (!declared.has(bare)) problems.push(`${rel}: '${bare}' is not declared in package.json dependencies`);
  }
  graph.set(file, deps);
}

// Circular dependency detection (depth-first, three colours).
const colour = new Map();
const stack = [];
const cycles = new Set();
function visit(node) {
  colour.set(node, 1);
  stack.push(node);
  for (const dep of graph.get(node) ?? []) {
    if (colour.get(dep) === 1) {
      const start = stack.indexOf(dep);
      const cycle = stack.slice(start).map((item) => path.relative(ROOT, item));
      const body = cycle;
      const min = body.reduce((a, b) => (a < b ? a : b));
      const rotate = body.indexOf(min);
      cycles.add(body.slice(rotate).concat(body.slice(0, rotate)).concat(body[rotate]).join(' -> '));
    } else if (!colour.has(dep)) {
      visit(dep);
    }
  }
  stack.pop();
  colour.set(node, 2);
}
for (const file of files) if (!colour.has(file)) visit(file);

if (cycles.size) for (const cycle of cycles) problems.push(`circular dependency: ${cycle}`);

// Orphan detection. Tests are scanned as well, because a module may exist only
// to be exercised by the suite. A file that nothing loads is dead weight; after
// a subsystem removal that is the expected failure mode.
const reachSources = [...files, ...walk(path.join(ROOT, 'tests'))];
const required = new Set();
for (const file of reachSources) {
  for (const request of requiresOf(file)) {
    if (!request.startsWith('.')) continue;
    const target = resolveRelative(file, request);
    if (target) required.add(target);
  }
}
const orphans = files.filter((file) => !required.has(file) && !isEntryPoint(file));
for (const orphan of orphans) problems.push(`${path.relative(ROOT, orphan)}: not required by any module and not an entry point`);

console.log(`checked ${files.length} modules, ${declared.size} declared dependencies`);
if (dynamic.length) {
  console.log(`dynamic requires (not statically verified): ${dynamic.length}`);
  for (const item of dynamic) console.log(`  ${item}`);
}

if (problems.length) {
  console.error(`\n${problems.length} problem(s):`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exitCode = 1;
} else {
  console.log('import integrity: OK (no dangling requires, no undeclared deps, no cycles, no orphans)');
}
