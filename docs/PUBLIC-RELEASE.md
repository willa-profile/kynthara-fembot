# Preparing the first public release

The private repository keeps its full development history. The first public
release is **not** a visibility switch on that repository: it is a fresh
snapshot with a single commit, published to a new repository you create
yourself. This document describes that procedure and what it guarantees.

## Why a new history instead of publishing the private one

Deleted files stay in Git history. The private history contains material that
must never become public: an early configuration file with a Discord bot token
and real channel/user IDs, screenshots-and-logs upload commits, personal home
directory paths, and the private account name in commit metadata. Changing the
current tree does not remove any of that.

Rewriting the private history is out of scope and undesirable — the private
repository is the working record. The public repository therefore starts from a
clean tree and a new, single commit.

## Procedure

The private identifiers live in a **local denylist**, not in the tooling:

```bash
# once, in the private checkout — the file is git-ignored and never exported
cat > .privacy-denylist <<'LIST'
# one identifier per line; comments and blank lines are ignored
<private-account>
<private-repository>
<private-hostname-if-any>
LIST

# the release itself
scripts/prepare-public-snapshot.sh main /tmp/fembot-public
```

The same list can be used by the ordinary secret scan, so a leak is caught at
commit time rather than at release time:

```bash
node scripts/check-secrets.js --denylist .privacy-denylist
```

A denylist that was asked for and cannot be read exits 2; it is never skipped
silently.

The denylist is untracked by design. An earlier version of the script carried
the account and repository names inline, which meant the script itself had to be
kept out of the snapshot; a scanner that ships the strings it protects publishes
what it is protecting.

The script:

1. refuses to run without a readable, non-empty denylist, or if that denylist is
   tracked by Git (either case exits 2 before anything is exported);
2. exports the tree of the chosen ref with `git archive` — no commits, no
   branches, no tags, no reflog, and nothing untracked, so the denylist cannot be
   part of it;
3. runs `scripts/verify-snapshot.js`, which refuses local state (`.env` and
   friends except `.env.example`, `data/`, `node_modules/`, `.git/`, databases,
   logs, archives, keys, symlinks), scans **every file including binaries** for
   denylisted identifiers and for token shapes, checks that its own detection
   rules still match their canaries, and requires the pinned Gitleaks build
   (`8.28.0`) to report nothing;
4. initialises a new repository and commits everything once as `FemBot`;
5. verifies the result: exactly one commit, one root commit, no parent, no
   remote, no tags, no unreachable objects;
6. re-runs the snapshot's **own** copy of the checks inside the new directory —
   secret scan, English-only check and the identifier scan — so the shipped tree
   proves it can verify itself.

Failure paths leave the export on disk for inspection and commit nothing, with
exit code 1 for "sensitive material found" and 2 for "the checks could not run".
A check that cannot run is a failed check: the release stops.

It never contacts a remote and never pushes.

### Gitleaks

`check-secrets.js` is this project's own scanner; Gitleaks is the independent
second opinion, so a blind spot in one rule set is not a blind spot in the
release. Only a pinned build is accepted:

```bash
# the version is a constant in scripts/lib/gitleaks.js; verify it with:
gitleaks version        # must print 8.28.0

# explicit binary, or GITLEAKS_BIN, or `gitleaks` on PATH
scripts/prepare-public-snapshot.sh --gitleaks-bin /path/to/gitleaks main /tmp/out
```

A different version is a hard error, because two Gitleaks builds can disagree on
the same tree. A real public release **MUST** run the pinned Gitleaks `8.28.0`
binary. `--skip-gitleaks` is permitted **only** for synthetic/local tests and
never for an actual public release; a skipped Gitleaks scan is not an
acceptable alternative and does not satisfy the release checklist.

## Manual steps that the script deliberately does not do

1. **Revoke, do not just delete.** If a credential ever reached the private
   history, rotate it in the provider's console before publishing anything. A
   deleted file is not a rotated secret.
2. **Create the empty public repository yourself**, on your own account or
   organisation. No visibility change is made to the private repository, and no
   public remote is added to it.
3. **Push the snapshot** from the exported directory:

   ```bash
   cd /tmp/fembot-public
   git remote add origin <public-repository-url>
   git push -u origin main
   ```

4. **Re-verify after publishing**: run the same scans on the published tree
   (`git clone` it into a temporary directory and repeat the checks), because a
   `.github/workflows` change, a release asset or a wiki page can reintroduce
   content that the snapshot never contained.

## Verifying the script itself

The script is the only barrier between the private tree and a public repository,
so it is tested with synthetic canaries (fake token shapes, fake keys, fake home
directories — never a real credential):

```bash
node --test tests/public-snapshot.test.js
```

That suite proves the script fails closed for a tracked `.env`, `env.txt`, a
`data/` directory, a token-shaped string, key-shaped strings, a personal home
path, a synthetic denylisted identifier and a database file; that a missing,
empty or tracked denylist stops the run before the export; that a nested
`.env.example` is accepted while a nested `.env` is not; that a token hidden in
binary bytes is found; that the denylist is never copied into the snapshot; and
that a clean tree produces one commit with no remote and no parent.

The suite uses synthetic identifiers only (`acme-private-org`,
`secret-project-x`), never the real ones, and asserts that neither the report nor
the script's own source contains a denylisted value.

## Pre-publication checklist

- [ ] `LICENSE` copyright holder is the name or organisation you want to publish under.
- [ ] `SECURITY.md` describes a reporting channel that actually reaches you.
- [ ] `.privacy-denylist` exists in the private checkout, lists the account and repository names, and is not tracked (`git ls-files --error-unmatch .privacy-denylist` must fail).
- [ ] Gitleaks `8.28.0` is installed and passed without `--skip-gitleaks` (`--skip-gitleaks` is only for synthetic/local tests, never for a public release).
- [ ] `scripts/prepare-public-snapshot.sh main <dir>` finishes with `ok` on every check.
- [ ] The exported directory contains no `data/`, no `.env*` other than `.env.example`, no logs, no databases, no evaluation output, and no private `.github/workflows/prepare-public-snapshot.yml` (excluded via `.gitattributes` `export-ignore`).
- [ ] CI passes on the commit that becomes the snapshot (`.github/workflows/ci.yml`).
- [ ] The Discord bot token used during development has been regenerated, whether or not it appears anywhere in the private history.
- [ ] The README describes the behaviour of this exact commit.

## What the snapshot contains

The whole runnable project: `src/`, `tests/`, `scripts/`, `docs/`, `.github/`,
`README.md`, `QUICKSTART.md`, `HOW-TO-STOP.md`, `stop-bot.ps1`, `LICENSE`,
`.env.example`, `.gitignore`, `package.json`, `package-lock.json`.

## What it must never contain

Runtime state (`data/`, `*.sqlite`, `*.db`, `*.log`), credentials (`.env`,
`env.txt`, keys of any kind), personal paths, screenshots or transcripts from a
real server, evaluation reports produced on someone's machine, and the private
repository's history, branches, tags, issues or pull requests.
