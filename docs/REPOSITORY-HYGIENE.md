# Repository hygiene: what a checkout contains, and what history still holds

This page answers one question for a reviewer: **if I take this repository as it
is, what do I get?** It separates three things that are easy to confuse:

1. the tracked tree — what an archive of a commit contains;
2. the Git history — what the private repository carries in addition;
3. the published artefacts — a tag, a release asset, a snapshot.

## 1. The tracked tree

`git ls-files` is the definition. At the time of writing it holds the source, the
tests, the documentation, `package.json`, `package-lock.json`, `.env.example`,
`.github/workflows/ci.yml` and the helper scripts. It contains:

| Category | Status |
| --- | --- |
| Binaries, images, archives | none |
| Databases, logs, coverage output | none |
| `.env`, `env.txt`, `secrets.json`, `*.pem`, `*.key` | none — all git-ignored |
| `.npmrc` | not tracked, and no registry token is configured |
| Personal home directories | none |
| Discord user, guild or channel IDs | none; tests use synthetic snowflakes such as repeated digits |
| Email addresses | documentation examples (`example.com`), the GitHub noreply address and two allow-listed CDN fixture hosts |
| IP addresses | RFC 1918 ranges only, where the SSRF guard and its tests need them |
| Credentials in examples | none — `.env.example` ships every secret as an empty value |

`.gitignore` is the first line of defence: `.env`, `.env.*` (except
`.env.example`), `env.txt`, `secrets.json`, `*.pem`, `*.key`, `*.db`, `*.sqlite*`,
`*.log`, `*.zip`, `*.tar*`, `*.tgz`, `data/`, `node_modules/`, `coverage/` and the
editor noise files are excluded by name, not by habit.

## 2. The scan that enforces it

```bash
npm run check:secrets                 # the tracked tree (part of npm run check)
node scripts/check-secrets.js --json  # machine-readable
node scripts/check-secrets.js --all-history   # history, report only
node scripts/check-secrets.js --selftest      # detection rules against canaries
```

Thirteen rules cover Discord bot tokens and webhooks, Google API keys, GitHub,
OpenAI, Slack and AWS credentials, private-key blocks, URLs with embedded basic
auth, credential-looking assignments, Windows and POSIX home paths and personal
email addresses.

Three properties make the scan worth trusting rather than merely present:

- **It scans binary files too.** A file with NUL bytes is decoded a second time
  as Latin-1, so a token inside a `.png` or a minified bundle is still one
  contiguous match. A scanner that skips "binary" content is the blind spot that
  lets such a file through.
- **Its own rules are tested on every run.** The canary self-test assembles token
  shapes at runtime and fails the build if a rule stops matching, or if a benign
  sample (an empty `.env.example` line, a `process.env` reference, a
  `C:\fembot` install path, an `example.com` address) starts matching.
- **It never prints what it found.** A finding is a file, a line, a rule name, a
  length and a twelve-character SHA-256 prefix. That is enough to locate the
  value in an editor and to compare two runs, and it is safe to paste into a
  review, a log or a chat.

The allowlist (`scripts/secret-scan-allow.json`) is empty. It exists so that a
genuine exception can be recorded *by fingerprint*, which means editing the value
invalidates the exception and a leftover entry is reported as stale. An
allowlist without fingerprints is a mute button; this one is not.

## 3. What history still holds (cannot be fixed without a rewrite)

The private history is the working record and is deliberately **not** rewritten.
The scan reports the following, and this page states it plainly so nobody
discovers it later:

| Finding | Where | Effect on this build |
| --- | --- | --- |
| An early `env.txt` with a Discord bot token (72 characters) | one blob in history | the owner revoked that token; the file is not in any current tree |
| A personal Windows home path | an old `README.md`, an old `QUICKSTART.md`, and the archived `uwu-bot-source.zip` in history | not in the current tree |
| `v1.0.0` tag and the `FemBot-Clean` release with one zip asset | GitHub releases | the tag points at an early commit, not at `main`; the asset is not part of this build |
| Synthetic test fixtures: placeholder emails, a `TESTKEY…` Google-key shape, repeated-digit Discord ids | deleted test files and history | test data, not credentials |

Rotation, not deletion, is the remedy for anything that was ever live — a deleted
file is not a rotated secret. The owner-side checklist lives in
[`PUBLIC-RELEASE.md`](PUBLIC-RELEASE.md).

## 4. What the scan cannot see

- **Compressed and encrypted content.** A zip inside history is opaque to
  plaintext matching. The historical `uwu-bot-source.zip` was opened locally
  during the review: it contains source and the old README with the personal
  path, and no configuration file or token. That conclusion is from inspection,
  not from the scanner.
- **A secret assembled at runtime** from fragments, environment variables or
  string concatenation. Nothing in the tree does this, but a pattern matcher
  would not catch it if it did.
- **Release assets downloaded from GitHub.** The scanner reads the repository,
  not the release. The `v1.0.0` asset is out of this build's scope; the owner
  should treat it as an early artefact and delete it when convenient.
- **The owner's local `.env`.** It is never read by any check, and no check
  writes to it.

## 5. Reproducing the review

```bash
git clone <private-repository-url>    # private: authentication and access required
cd <private-repository-name>
git checkout <sha>
npm ci
npm test
npm run check
npm audit
node scripts/check-secrets.js --all-history
```

The same sequence runs on an extracted archive. Both tree checks
(`check-english-only.js` and `check-secrets.js`) fall back to walking the
directory when it is not a Git repository, with the same exclusions the index
would have applied (`node_modules`, `data`, `coverage`, `.git`), so a ZIP can be
verified before it is handed to anyone:

```bash
unzip <repository>-<sha>.zip && cd <repository>-<sha>
npm ci
npm test
npm run check          # syntax, imports, English-only, secret scan
npm audit
```

`--root <dir>` points either check at a checkout other than the current
directory; `--root=<dir>` is accepted too.

`--all-history` needs a repository, because the question it answers is about
commits. On an extracted archive there are none to read, which is the point of
the archive.
