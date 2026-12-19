# Contributing

Thanks for taking the time. This project is a self-hosted Discord bot with a
personality layer and a policy layer; most bugs are about behaviour, not syntax,
so the notes below are about what "correct" means here.

## Setting up

```bash
git clone <your-fork> fembot
cd fembot
npm ci                      # exact versions from package-lock.json
cp .env.example .env         # fill in DISCORD_TOKEN and BOT_MODE
```

Node.js `^24.15.0 || ^26.0.0` is required: the bot uses the built-in
`node:sqlite` module. Ollama, Discord and Google are optional for tests — the
suite mocks every transport.

## Before opening a pull request

```bash
npm test             # node:test, deterministic, no network
npm run check        # syntax, import integrity, English-only tree, secret scan
npm audit
```

All three must be clean. Do not weaken or delete a test to make CI green: a
failing test here usually means the behaviour regressed, and the fix belongs in
the code. If a test is genuinely wrong, say why in the pull request.

## What not to change casually

- **`src/personality/systemPrompt.js` is the canonical persona (v6.0.0).** It is
  one RU/EN core, built only from constants — never from user input, model
  output, environment variables or history. Changes to it are product decisions,
  not refactors, and they need their own tests.
- **`src/aegis/` is a boundary, not a style guide.** Do not relax a rule to make a
  generation succeed; a refusal has to be earned by the request, not avoided by
  the model.
- **Routing** (`src/ai/providers/selection.js`) makes one deterministic initial
  decision per message. One explicitly bounded, sequential cross-provider fallback
  is already part of the contract; do not add concurrent, repeated or unrecorded
  provider attempts, because they change cost and privacy.
- **Presenter side rules.** Do not add a post-processor that appends an ending to
  a delivered answer; the presentation layer invites, it never edits. Safety and
  serious turns must stay undecorated.
- **Secrets.** Never commit `.env`, `env.txt`, tokens, keys or logs; never print
  them in an issue. If you think a credential leaked, say so without quoting it.
- **Language.** Developer-maintained text is English: comments, docs, log lines,
  command descriptions. Data the bot needs to understand or answer in a supported
  language is the exception, and each file needs an entry with a reason in
  `scripts/english-only-exceptions.json`. See
  [`docs/ENGLISH-ONLY-MIGRATION.md`](docs/ENGLISH-ONLY-MIGRATION.md).

## Style

- CommonJS, `'use strict'`, two-space indent, single quotes, semicolons.
- Comment the *why* of a non-obvious decision, not the mechanics of a loop.
- Keep a module's public surface explicit in `module.exports`.
- Russian and English are both first-class in prompts and user-facing text; keep
  the tone of the character, not of a service assistant.

## Pull requests

- One concern per pull request, with a description of the behaviour before and
  after, and the tests that prove it.
- Keep the commit history: no force pushes, no history rewrites, no rebases of
  shared branches.
- New behaviour needs a test that fails without the change. A test that only
  checks a word appears is usually not enough — assert the behaviour.
- Report any security-relevant change per [`SECURITY.md`](SECURITY.md) instead of
  a public issue.

## Documentation

If behaviour changes, the document that describes it changes in the same pull
request: [`README.md`](README.md), [`QUICKSTART.md`](QUICKSTART.md), and the
matching file in [`docs/`](docs/). Stale documentation is treated as a bug — the
personality docs were wrong about the character's temperature for a while, which
is exactly the failure mode to avoid.
