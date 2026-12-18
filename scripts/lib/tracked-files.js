#!/usr/bin/env node
'use strict';

/**
 * The file list a repository check should scan.
 *
 * Both repository checks (`check-english-only.js` and `check-secrets.js`) start
 * with the same question: which files belong to this checkout? In a working tree
 * the index answers it, because `git ls-files` excludes `node_modules`, build
 * output and anything untracked by construction.
 *
 * An extracted release archive has no index. That is not an error: it is exactly
 * what a reviewer does first — download the ZIP, run the documented checks — so
 * the same helper walks the directory instead of failing with git's complaint.
 * The walk uses the same exclusions the index would have applied.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Directories that are never part of a checkout a reviewer should scan: version
// control metadata, installed packages, test coverage output and the runtime
// database directory.
const SKIP_DIRS = new Set(['.git', 'node_modules', 'coverage', 'data']);

function walk(directory, prefix, skipDirs) {
  const files = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (skipDirs.has(entry.name)) continue;
      files.push(...walk(path.join(directory, entry.name), `${prefix}${entry.name}/`, skipDirs));
    } else if (entry.isFile()) {
      files.push(`${prefix}${entry.name}`);
    }
  }
  return files;
}

/**
 * Run git in `cwd`. `binary` keeps the output as a Buffer, which the history
 * scan needs because blob contents are not guaranteed to be text.
 *
 * A directory that is not a repository is an expected input, so git's own
 * complaint is captured rather than printed to the terminal: a check that
 * recovers should not look like it crashed.
 */
function git(cwd, args, binary = false) {
  return execFileSync('git', ['-C', cwd, ...args], {
    encoding: binary ? 'buffer' : 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

/**
 * Tracked files relative to `root`, or every file in the directory when `root`
 * is not a repository.
 */
function trackedFiles(root, options = {}) {
  const skipDirs = options.skipDirs ?? SKIP_DIRS;
  try {
    return git(root, ['ls-files', '-z']).split('\0').filter(Boolean);
  } catch {
    // Either git is missing or this is an extracted archive; the directory walk
    // covers both. A directory that cannot be read still throws, so a broken
    // checkout fails loudly.
    return walk(root, '', skipDirs);
  }
}

module.exports = { SKIP_DIRS, git, trackedFiles, walk };
