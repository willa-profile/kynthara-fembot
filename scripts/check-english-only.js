#!/usr/bin/env node
'use strict';

/**
 * English-only repository check.
 *
 * Scans the tracked text files of a repository for Cyrillic characters and
 * reports them per file. The project keeps developer-maintained text in
 * English; runtime language support is a behaviour of the code, not a body of
 * Russian prose in the tree.
 *
 * Usage:
 *   node scripts/check-english-only.js                 report only (exit 0)
 *   node scripts/check-english-only.js --strict        exit 1 on findings
 *   node scripts/check-english-only.js --json          machine-readable report
 *   node scripts/check-english-only.js --verbose       list every excepted file
 *   node scripts/check-english-only.js --root <dir>    check another checkout
 *   node scripts/check-english-only.js src tests       only these paths
 *   node scripts/check-english-only.js --update-baselines
 *                                                      record current counts
 *
 * Exceptions live in scripts/english-only-exceptions.json. Each entry names a
 * path and the reason it keeps non-English data (for example a lexicon the
 * runtime needs to recognise a language the bot still answers in). An exception
 * is a reviewed decision, not a mute button: the report always prints the
 * counts, so growth is visible in every pull request.
 *
 * Each exception also records a baseline: the number of Cyrillic characters the
 * file contained when the exception was reviewed. A file that grows past its
 * baseline is a violation even though it is excepted, and an excepted file with
 * no baseline at all is a violation too. Without that, an exception list quietly
 * turns into "any amount of Russian, forever": a translation file could double in
 * size and the check would keep saying `allowed`. Shrinking is reported so the
 * baseline can be tightened, but it does not fail the build — less non-English
 * text is never the problem. `--update-baselines` rewrites the recorded counts;
 * the resulting diff is the review.
 */

const fs = require('node:fs');
const path = require('node:path');
const { trackedFiles } = require('./lib/tracked-files');

const CYRILLIC = /[\u0400-\u04FF]/u;
const CYRILLIC_GLOBAL = /[\u0400-\u04FF]/gu;
const TEXT_EXTENSIONS = new Set([
  '.js', '.cjs', '.mjs', '.ts', '.json', '.md', '.yml', '.yaml', '.sh', '.ps1',
  '.psm1', '.txt', '.example', '.toml', '.ini', '.cfg', '.conf', '.env', '',
]);
const DEFAULT_EXCEPTIONS = path.join('scripts', 'english-only-exceptions.json');

/**
 * What kind of non-English data an exception covers. The distinction matters
 * when reviewing the list: a lexicon the runtime matches against, a reply
 * template a user can read, and a recorded test input are three different
 * things, and "Russian is allowed here" is not an answer for any of them.
 */
const CATEGORIES = new Map([
  ['runtime-data', 'strings the runtime matches or uses to answer in another language'],
  ['user-facing-text', 'text a user reads: labels, replies, error messages'],
  ['test-data', 'inputs and expected answers used by the test suite'],
  ['scenario-data', 'scenario definitions for the evaluation and benchmark scripts'],
]);

function categoryFor(file) {
  if (file.startsWith('tests/')) return 'test-data';
  if (file.startsWith('scripts/')) return 'scenario-data';
  // Commands exist to talk to a user; everything else in src/ is data the
  // runtime matches against or feeds into a prompt.
  if (file.startsWith('src/commands/')) return 'user-facing-text';
  return 'runtime-data';
}

function parseArgs(argv) {
  const options = {
    strict: false, json: false, verbose: false, root: process.cwd(),
    paths: [], exceptions: null, updateBaselines: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--strict') options.strict = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--verbose') options.verbose = true;
    else if (arg === '--root') { options.root = path.resolve(argv[index + 1] ?? '.'); index += 1; }
    else if (arg === '--exceptions') { options.exceptions = argv[index + 1] ?? null; index += 1; }
    else if (arg === '--update-baselines') options.updateBaselines = true;
    else if (arg.startsWith('--')) throw new Error(`Unknown option: ${arg}`);
    else options.paths.push(arg);
  }
  return options;
}

function isTextFile(file) {
  return TEXT_EXTENSIONS.has(path.extname(file).toLowerCase());
}

function looksBinary(buffer) {
  const sample = buffer.subarray(0, 4096);
  return sample.includes(0);
}

function loadExceptions(root, explicitPath) {
  const target = explicitPath ? path.resolve(explicitPath) : path.join(root, DEFAULT_EXCEPTIONS);
  if (!fs.existsSync(target)) return { paths: {}, baselines: {}, categories: {}, file: target };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
  } catch (error) {
    throw new Error(`${target} is not valid JSON: ${error.message}`);
  }
  const paths = parsed && typeof parsed.paths === 'object' && parsed.paths ? parsed.paths : {};
  const normalized = {};
  for (const [key, reason] of Object.entries(paths)) {
    if (typeof reason !== 'string' || !reason.trim()) {
      throw new Error(`Exception for "${key}" needs a non-empty justification string`);
    }
    normalized[key.replace(/\\/g, '/')] = reason;
  }
  const rawBaselines = parsed && typeof parsed.baselines === 'object' && parsed.baselines ? parsed.baselines : {};
  const baselines = {};
  for (const [key, value] of Object.entries(rawBaselines)) {
    if (!Number.isInteger(value) || value < 0) {
      throw new Error(`Baseline for "${key}" must be a non-negative integer, got ${JSON.stringify(value)}`);
    }
    baselines[key.replace(/\\/g, '/')] = value;
  }
  const rawCategories = parsed && typeof parsed.categories === 'object' && parsed.categories ? parsed.categories : {};
  const categories = {};
  for (const [key, value] of Object.entries(rawCategories)) {
    if (!CATEGORIES.has(value)) {
      throw new Error(`Category for "${key}" is "${value}", expected one of ${[...CATEGORIES.keys()].join(', ')}`);
    }
    categories[key.replace(/\\/g, '/')] = value;
  }
  return { paths: normalized, baselines, categories, file: target };
}

function scanFile(root, file) {
  const absolute = path.join(root, file);
  const buffer = fs.readFileSync(absolute);
  if (looksBinary(buffer)) return null;
  const text = buffer.toString('utf8');
  if (!CYRILLIC.test(text)) return null;

  const lines = text.split('\n');
  const hits = [];
  let characters = 0;
  for (let index = 0; index < lines.length; index += 1) {
    const matches = lines[index].match(CYRILLIC_GLOBAL);
    if (!matches) continue;
    characters += matches.length;
    hits.push({ line: index + 1, characters: matches.length });
  }
  return { file, characters, lines: hits.length, hits };
}

function run(options) {
  const root = options.root;
  const exceptions = loadExceptions(root, options.exceptions);
  const filter = options.paths.map((entry) => entry.replace(/\\/g, '/').replace(/^\.\//u, ''));
  const files = trackedFiles(root)
    .filter((file) => isTextFile(file))
    .filter((file) => !filter.length || filter.some((prefix) => file === prefix || file.startsWith(`${prefix}/`)))
    .sort();

  const findings = [];
  for (const file of files) {
    const result = scanFile(root, file);
    if (result) findings.push(result);
  }

  const allowed = findings.filter((finding) => Object.hasOwn(exceptions.paths, finding.file));
  const violations = findings.filter((finding) => !Object.hasOwn(exceptions.paths, finding.file));
  const stale = Object.keys(exceptions.paths).filter((file) => !findings.some((finding) => finding.file === file));

  // The ratchet: an exception is a ceiling, not an open door.
  const growth = [];
  const shrank = [];
  const unmeasured = [];

  for (const finding of allowed) {
    const baseline = exceptions.baselines[finding.file];
    if (!Number.isInteger(baseline)) {
      unmeasured.push(finding.file);
      continue;
    }
    if (finding.characters > baseline) {
      growth.push({ file: finding.file, baseline, characters: finding.characters });
    } else if (finding.characters < baseline) {
      shrank.push({ file: finding.file, baseline, characters: finding.characters });
    }
  }

  const report = {
    root,
    scanned: files.length,
    filesWithCyrillic: findings.length,
    characters: findings.reduce((sum, finding) => sum + finding.characters, 0),
    violations: violations.map((finding) => ({ file: finding.file, characters: finding.characters, lines: finding.lines })),
    allowed: allowed.map((finding) => ({
      file: finding.file,
      characters: finding.characters,
      lines: finding.lines,
      reason: exceptions.paths[finding.file],
      baseline: exceptions.baselines[finding.file] ?? null,
      category: categoryFor(finding.file),
    })),
    staleExceptions: stale,
    baselines: {
      recorded: allowed.length - unmeasured.length,
      growth,
      shrank,
      unmeasured,
    },
    categories: {
      // Derived from the path, never read back from the file: the point is to
      // report what kind of data each exception covers, not to let a stale
      // hand-written label decide it.
      counts: [...CATEGORIES.keys()].reduce((counts, name) => {
        const files = allowed.filter((finding) => categoryFor(finding.file) === name).length;
        if (files) counts[name] = files;
        return counts;
      }, {}),
    },
  };

  if (options.updateBaselines) {
    if (options.json) {
      process.stdout.write(`${JSON.stringify({ updated: 0, reason: '--update-baselines writes the file, it does not print a report' })}\n`);
    }
    return writeBaselines(exceptions, allowed, violations);
  }

  if (!options.json) {
    process.stdout.write(`scanned ${report.scanned} tracked text files\n`);
    if (report.violations.length) {
      process.stdout.write(`\nCyrillic outside the exception list (${report.violations.length} file(s)):\n`);
      for (const item of report.violations) {
        process.stdout.write(`  ${String(item.characters).padStart(6)}  ${item.file}\n`);
      }
    }
    if (report.allowed.length && options.verbose) {
      process.stdout.write(`\nAllowed by exception (${report.allowed.length} file(s)):\n`);
      for (const item of report.allowed) {
        process.stdout.write(`  ${String(item.characters).padStart(6)}  ${item.file}  - ${item.reason}\n`);
      }
    } else if (report.allowed.length) {
      const characters = report.allowed.reduce((sum, item) => sum + item.characters, 0);
      process.stdout.write(`${report.allowed.length} file(s) with runtime language data allowed by `
        + `scripts/english-only-exceptions.json (${characters} characters); --verbose lists them\n`);
    }
    if (report.staleExceptions.length) {
      process.stdout.write('\nStale exceptions (no Cyrillic found, remove them):\n');
      for (const file of report.staleExceptions) process.stdout.write(`  ${file}\n`);
    }
    if (report.baselines.growth.length) {
      process.stdout.write('\nNon-English text grew past its reviewed baseline:\n');
      for (const item of report.baselines.growth) {
        process.stdout.write(`  ${item.file}  ${item.baseline} -> ${item.characters}\n`);
      }
      process.stdout.write('  justify the growth, then run --update-baselines so the diff records it\n');
    }
    if (report.baselines.unmeasured.length) {
      process.stdout.write('\nExcepted files without a recorded baseline (run --update-baselines):\n');
      for (const file of report.baselines.unmeasured) process.stdout.write(`  ${file}\n`);
    }
    if (report.baselines.shrank.length && options.verbose) {
      process.stdout.write('\nNon-English text shrank; tighten the baseline with --update-baselines:\n');
      for (const item of report.baselines.shrank) {
        process.stdout.write(`  ${item.file}  ${item.baseline} -> ${item.characters}\n`);
      }
    }
    process.stdout.write('\n');
  } else {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  }

  if (options.strict && (report.violations.length
    || report.staleExceptions.length
    || report.baselines.growth.length
    || report.baselines.unmeasured.length)) {
    return 1;
  }
  return 0;
}

/**
 * Rewrite the exception file with the current counts. Only excepted files are
 * recorded; reasons are preserved, and entries the scan no longer matches are
 * kept so the owner sees them as stale rather than having them deleted here.
 */
function writeBaselines(exceptions, allowed, violations) {
  if (violations.length) {
    process.stderr.write('check-english-only: refusing to record baselines while files are outside the '
      + `exception list (${violations.length}); justify or translate them first\n`);
    for (const finding of violations) process.stderr.write(`  ${finding.file}  ${finding.characters}\n`);
    return 1;
  }
  const baselines = {};
  const categories = {};
  for (const finding of allowed) {
    baselines[finding.file] = finding.characters;
    // Categories are derived from the path, so they are recomputed rather than
    // preserved: a hand-written category drifts the moment a file moves.
    categories[finding.file] = categoryFor(finding.file);
  }
  const sortedPaths = Object.fromEntries(Object.entries(exceptions.paths).sort(([a], [b]) => a.localeCompare(b)));
  const sortedBaselines = Object.fromEntries(Object.entries(baselines).sort(([a], [b]) => a.localeCompare(b)));
  const sortedCategories = Object.fromEntries(Object.entries(categories).sort(([a], [b]) => a.localeCompare(b)));
  const payload = {
    $comment: 'Reviewed exceptions for the English-only check. Each entry needs a reason and a category; each '
      + 'baseline is the Cyrillic character count that was reviewed. Growth past a baseline fails the check.',
    $categories: Object.fromEntries(CATEGORIES),
    paths: sortedPaths,
    baselines: sortedBaselines,
    categories: sortedCategories,
  };
  fs.writeFileSync(exceptions.file, `${JSON.stringify(payload, null, 2)}\n`);
  const counts = Object.entries(categories).reduce((tally, [, name]) => {
    tally[name] = (tally[name] ?? 0) + 1;
    return tally;
  }, {});
  process.stdout.write(`categories: ${Object.entries(counts).map(([name, count]) => `${name}=${count}`).join(' ')}\n`);
  process.stdout.write(`recorded ${Object.keys(baselines).length} baseline(s) `
    + `(${Object.values(baselines).reduce((sum, value) => sum + value, 0)} characters) in `
    + `${path.relative(process.cwd(), exceptions.file) || exceptions.file}\n`);
  return 0;
}

function main() {
  // A closed pipe (`| head`) is a normal way to read a long report, not an error.
  process.stdout.on('error', (error) => {
    if (error && error.code === 'EPIPE') process.exit(0);
    throw error;
  });
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  try {
    return run(options);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
}

if (require.main === module) {
  process.exitCode = main();
}

module.exports = {
  CATEGORIES,
  categoryFor, CYRILLIC, isTextFile, loadExceptions, parseArgs, run, scanFile, trackedFiles };
