# Security policy

FemBot is a self-hosted Discord bot: it holds a Discord bot token, talks to a
local Ollama instance, and optionally sends selected turns to the Google Gemini
API. The controls in the code are described in the [README](README.md#security-and-privacy)
and in [`docs/AEGIS.md`](docs/AEGIS.md).

No software can promise absolute safety. This document describes what to report,
what is already known, and how to check a deployment yourself.

## Reporting a vulnerability

Please **do not** open a public issue with a working exploit, a token, or a
transcript that contains personal data.

Use one of these instead:

1. A private security advisory on this repository (GitHub → *Security* →
   *Advisories* → *Report a vulnerability*). This keeps the report and the fix
   private until a patched version exists.
2. If advisories are unavailable, contact the maintainer through the repository
   owner account and say only that you have a security report — no details, no
   credentials.

Useful reports include: the file and function, a minimal reproduction (a test
case rather than a live attack against someone's server), the impact you expect,
and the version or commit you tested.

## What is in scope

- Policy bypass: making the bot answer what `src/aegis/` refused, granting itself
  a permission, or smuggling an instruction through retrieved content, history or
  a tool result.
- Prompt or data leaks: the system prompt, another user's memory or documents,
  the Gemini key, the Discord token.
- SSRF, redirect, DNS-rebinding, size or timeout bypasses in
  `src/web/ssrfGuard.js`, `src/web/safeFetch.js`, `src/web/crawler.js`.
- Authentication and authorization in slash commands (`src/commands/auth.js`):
  an administrator-only action reachable by a normal member, or a channel/guild
  boundary crossed.
- Command injection, path traversal, unsafe deserialization, or a way to make
  the bot execute generated code. The syntax check in `src/ai/coding.js` runs
  fixed parsers only; a way to change the executable or its arguments is a bug.
- Denial of service that is not already bounded by a documented limit.

## What is known and accepted

- **The private development history contains an early configuration file with a
  Discord bot token.** The token was revoked by the owner. The file is not in the
  current tree, and the public release is a fresh single-commit snapshot that
  does not inherit the private history — see
  [`docs/PUBLIC-RELEASE.md`](docs/PUBLIC-RELEASE.md). Git history is not rewritten.
  `npm run check:secrets -- --all-history` lists the affected blobs by rule name,
  fingerprint and length; it never prints the value.
- **Early documentation and an archived source zip in that same history quote a
  personal Windows home path.** The path appears in an old README and in
  `uwu-bot-source.zip`, both reachable from history and from the `v1.0.0` tag.
  Neither is in the current tree. Deleting them would mean rewriting history,
  which this project does not do; treat the private history as private.
- **The current tree is clean by construction, not by promise.** `npm run check`
  scans every tracked file — including ones Git treats as binary — for token
  shapes, private-key blocks, credential assignments and personal paths, and it
  fails on a finding. The scan is verified on every run against synthetic
  canaries, so a rule that silently stops matching fails the build instead of
  reporting "clean".
- **Cloud mode sends selected turns to Google.** That is the documented function
  of the feature, not a leak; it is off by default and requires two explicit
  switches.
- **Local models are imperfect.** A wrong fact, an awkward tone or an answer
  that ignores an instruction is a quality bug, not a security report — unless it
  crosses one of the boundaries above.
- **`/research` runs a local OpenCode CLI in an isolated workspace.** It is
  opt-in, allow-listed by user ID and bounded by its own timeouts; a report about
  the third-party CLI itself belongs to that project unless FemBot passes it
  attacker-controlled arguments.

## Hardening checklist for your own deployment

- Keep `.env` out of the repository, out of screenshots and out of Discord. Never
  paste a token into an issue, a PR comment or a log.
- Run with `BOT_MODE=test` or `BOT_MODE=allowlist` until you have seen the bot
  behave in your guild.
- Rotate the token after any suspicion of exposure: a deleted message is not a
  rotated secret.
- Keep `npm audit` clean and update dependencies deliberately, not blindly.
- Prefer `CLOUD_AI_ENABLED=false` when you do not need the cloud provider: the
  local path sends nothing to a third party.
- Treat anyone who can pass `BOT_OWNER_IDS`-style configuration as an
  administrator of your deployment.

## Verifying a checkout

```bash
npm ci
npm test          # deterministic suite, no network, no model, no key
npm run check     # syntax, import integrity, English-only tree, secret scan
npm audit
node scripts/check-secrets.js --all-history   # report-only: what history still holds
```

`check-secrets.js` prints a finding as `file:line`, the rule name, whether it is a
secret or a personal path, its length and a SHA-256 prefix — never the value
itself, so the output is safe to paste into a review. History findings are
reported but never fail the build: the past cannot be changed without rewriting
history, and rotation is the only real remedy for a value that was ever live.
`scripts/secret-scan-allow.json` is empty and is meant to stay that way; an entry
pins one reviewed value by fingerprint, so an edited value does not inherit it.

The public-snapshot script is covered by canary tests
(`tests/public-snapshot.test.js`): it must refuse a tracked `.env`, `env.txt`, a
`data/` directory, token-shaped strings, key-shaped strings and personal home
paths, and it must produce exactly one commit with no remote and no parent.
