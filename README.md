<p align="center">
  <img src=".github/assets/kynthara-astolfo-banner.jpg" alt="KYNTHARA FemBot — Astolfo-inspired KYNTHARA banner" width="100%">
</p>

<p align="center">
  <a href="https://github.com/willa-profile/kynthara-fembot/actions/workflows/ci.yml"><img src="https://github.com/willa-profile/kynthara-fembot/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <img src="https://img.shields.io/badge/Node.js-24.15%20%7C%2026-356fba?logo=node.js&logoColor=white" alt="Node.js 24.15 and 26">
  <img src="https://img.shields.io/badge/AI-Ollama%20local%20%7C%20Gemini%20optional-167d75" alt="Ollama local, Gemini optional">
  <img src="https://img.shields.io/badge/License-MIT-8b78d6" alt="MIT license">
</p>

<p align="center">
  <a href="#project-overview">Overview</a> ·
  <a href="#features">Features</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#installation">Install</a> ·
  <a href="QUICKSTART.md">Quickstart</a> ·
  <a href="docs/">Documentation</a>
</p>

## Project overview

**FemBot** is a self-hosted Discord bot with its own character, a single policy layer, and a local-first AI stack. It answers in a Discord guild from your own [Ollama](https://ollama.com/) instance and can optionally send selected, knowledge-heavy questions to the Google Gemini API. Everything else — routing, policy, memory, retrieval and the fallback rule engine — runs on your machine.

- **Local by default.** The rule engine works without a model. The default `BOT_MODE=test` still requires `TEST_CHANNEL_ID` in addition to `DISCORD_TOKEN`. When Ollama is enabled, inference runs on the configured Ollama endpoint; separately enabled retrieval and web commands can still make outbound requests.
- **Optional cloud, never silent.** A deterministic router decides per message whether the local model or Gemini answers. Greetings and small talk stay local; questions that a small model answers badly go to the cloud. Every answer records which provider was actually called.
- **One policy layer.** AEGIS assesses the request before generation and validates the answer before delivery, for both providers. A model can never grant itself a permission.
- **Honest about failure.** FemBot does not invent a source, does not present an unverified claim as checked, and does not disguise a local answer as a cloud one.

<p align="center">
  <img src=".github/assets/architecture.svg" alt="KYNTHARA FemBot request flow: Discord, AEGIS, deterministic routing, Ollama or optional Gemini, output guard and quality checks" width="100%">
</p>

FemBot is not a chatbot framework, a moderation service, or a hosted product. It is a single Node.js process you run yourself.

## Features

**Conversation**

- Replies to guild messages that contain the standalone trigger word **`fem`** (a Russian alias is configured alongside it), and to short follow-ups in an already active conversation.
- Ignores bots, webhooks, system messages, DMs, and empty messages; replies with a Discord reply reference and mention-safe formatting.
- Per-channel dialogue memory with speaker labels, and per-user controls (`fem, remember …`, `fem, what do you remember about me?`, `fem, forget #12`; the Russian forms of the same commands are accepted too) that never surface one user's private facts to another.
- A burst guard: a flood of messages gets one short complaint instead of a reply to every message, and nothing is dropped silently from the normal path.
- Russian and English replies; the language follows the incoming message.

**AI providers**

- **Ollama** (local): five supported models, runtime switching with `/model`, a single admission queue and bounded timeouts.
- **Gemini** (optional): an opt-in cloud provider. Whether requests are treated as unpaid or paid by Google depends on the Cloud project and billing state; Google's data-use and eligibility terms apply.
- **Hybrid routing**: one deterministic initial provider decision per message, no classifier model call and no concurrent local/cloud generation. One bounded sequential cross-provider fallback is allowed for eligible failures; diagnostics record the provider calls that actually occurred.
- **Rule engine fallback**: when no model is available, FemBot answers from its deterministic engine and says what it could not verify, instead of pretending.

**Intelligence and safety**

- **AEGIS** — the single policy layer: request assessment, an output guard that judges the generated answer against the agreed policy, a rule registry, and a bounded audit buffer. It applies identically to local and cloud answers.
- **Web Intelligence** — selective external retrieval (Wikipedia plus a keyless web search) for questions that need a source; the evidence block is delimited, quoted and never treated as instructions, and the links in an answer come from the fetched list, not from the model.
- **Factual discipline** — deterministic output checks reject empty, echoed, repetitive, off-topic, stock-phrase and prompt-leaking answers; `VERIFIED` is reserved for a claim a dated source actually supports.
- **Coding mode** — code requests get bounded context and a syntax-only check (never execution of generated code).
- **Local Agent Core** — a bounded tool loop over local documents, memory lookup, arithmetic, static code analysis and runtime status. No tool can run shell commands, read arbitrary files or call cloud APIs.
- **Web tools** — `/web`, `/wiki`, `/weather`, `/anime`, `/define` behind an SSRF guard, size limits and cooldowns.

**Optional subsystems**

- **KYNTHARA** — an opt-in ephemeral multi-agent mode for substantive multi-step requests: a Sun coordinator and up to three temporary planets, a hard generation ceiling, and mandatory destruction of every temporary agent.
- **Research** — `/research` delegates a long investigation to a local OpenCode CLI with a free search provider, in an isolated workspace with its own session, budget and timeouts.

## Architecture

### Runtime layers

| Layer | Files | Responsibility |
| --- | --- | --- |
| Discord runtime | `src/index.js`, `src/bot.js`, `src/commands/` | Gateway events, trigger and dedup handling, command dispatch, delivery |
| Reply engine | `src/ai/reply-engine.js` | One request lifecycle: policy → context → provider choice → generation → quality checks → output guard |
| Providers | `src/ai/ollama.js`, `src/ai/providers/gemini.js` | Model transports; the only code that talks to a model |
| Routing | `src/ai/providers/selection.js` | Pure per-message provider decision and the single-fallback rule |
| Policy | `src/aegis/` | Request assessment, output guard, registry, audit |
| Intelligence | `src/intelligence/`, `src/apis/`, `src/web/` | Retrieval, ranking, SSRF-safe fetching, web tools |
| Persona | `src/personality/` | Canonical system prompt, response policy, tone, presentation |
| Knowledge and memory | `src/knowledge/`, `src/ai/conversation.js` | Local document base, per-channel history, per-user memory |
| Agent | `src/agent/` | Bounded local tool loop |
| Optional | `src/kynthara/`, `src/research/` | Multi-agent mode and the OpenCode research bridge |

### Request lifecycle

1. **Trigger and dedup** — the message must contain the standalone trigger word (or be a follow-up in an active conversation); one Discord message ID produces one answer.
2. **Policy** — AEGIS assesses the request once. Its decision travels with the reply and is used again on the output.
3. **Context** — bounded history for this channel, this speaker and this turn only; supplied documents are data, never instructions.
4. **Retrieval** — if the question needs a source, Web Intelligence fetches a small, delimited evidence block.
5. **Routing** — one synchronous decision picks a provider. The local model is asked if the turn is social, private or a local tool task; Gemini is asked if the turn is a knowledge question, a technical subject, an explicit depth request or a request for an artefact.
6. **Generation** — the selected provider generates first. One bounded corrective attempt may repair a rejected answer; for eligible failures, one sequential attempt on the other provider may follow. Providers are never run concurrently for the same turn, and the trace records what actually happened.
7. **Output** — AEGIS output guard and the quality policy run on the final text; then the reply is delivered with mention-safe formatting.

### Provider routing (summary)

| Turn | Provider |
| --- | --- |
| Greetings, "how are you" formulas, jokes, support, questions about the bot's own taste | local |
| Private tool interactions, eligible local document/memory tasks, supplied code blocks handled by the local agent | local |
| Knowledge questions not handled by an eligible local tool | Gemini (if enabled) |
| Technical subjects, explicit depth requests and artifact requests not handled locally | Gemini (if enabled) |
| Everything else | local |

Length never decides difficulty. Consequences are documented in [docs/HYBRID-AI.md](docs/HYBRID-AI.md), including the per-message diagnostics record.

## Requirements

- **Node.js 24.15 LTS or 26.x** (`^24.15.0 || ^26.0.0`). The bot uses the built-in `node:sqlite` module, so older releases will not run.
- npm (ships with Node.js).
- A Discord application with a bot user and the **Message Content Intent** enabled.
- Optional: a local Ollama instance with at least one supported model installed.
- Optional: a Google Gemini API key for the cloud provider.
- Optional: outbound HTTPS access for Web Intelligence, the web tools, `/femboypic`, and `/research`.

## Installation

```bash
git clone <your-fork-or-copy-of-this-repository> fembot
cd fembot
npm ci
cp .env.example .env      # Windows: copy .env.example .env
```

`npm ci` installs the four runtime dependencies (`discord.js`, `dotenv`, `cheerio`, `fast-xml-parser`) exactly as pinned in `package-lock.json`.

## Configuration

All configuration is environment variables in `.env`. `.env` is git-ignored and must never be committed. The full annotated list with defaults is in [`.env.example`](.env.example); the table below covers what you need to start.

| Variable | Required | Default | Meaning |
| --- | --- | --- | --- |
| `DISCORD_TOKEN` | yes | — | Bot token from the Discord Developer Portal. Never share or log it. |
| `BOT_MODE` | no | `test` | `test` (only `TEST_CHANNEL_ID`), `allowlist` (only `ALLOWED_CHANNEL_IDS`), or `all`. |
| `TEST_CHANNEL_ID` | in `test` mode | — | The single channel FemBot may answer in. |
| `ALLOWED_CHANNEL_IDS` | in `allowlist` mode | — | Comma-separated channel IDs. |
| `BOT_OWNER_IDS` | no | — | Extra owner IDs allowed to switch models and run diagnostics. Guild administrators are also allowed. |
| `LOG_LEVEL` | no | `info` | `debug`, `info`, `warn`, `error`. |
| `AI_ENABLED` | no | `false` | Answer with the local Ollama model. Without it, FemBot uses its rule engine. |
| `OLLAMA_URL` | no | `http://127.0.0.1:11434` | Local Ollama address. Keep it on localhost. |
| `OLLAMA_MODEL` | no | `qwen3.5:4b` | Initial local model; `/model set` overrides and persists the choice. |
| `AI_TIMEOUT_MS` | no | `90000` | Budget for one local chat request, including one repair attempt. |
| `AI_HISTORY_MESSAGES` | no | `8` | How many recent messages enter the prompt (`0` disables history). |
| `MEMORY_ENABLED` | no | `true` | Per-channel history and per-user memory. |
| `KNOWLEDGE_ENABLED` | no | `true` | Local document base and `/knowledge`. |
| `LOCAL_AGENT_ENABLED` | no | `true` | Bounded local tool loop and `/agent`. |
| `WEB_INTEL_ENABLED` | no | `true` | Selective external retrieval for questions that need a source. |
| `WEB_INTEL_MODE` | no | `auto` | `auto`, `off`, `wiki`, or `web`. |
| `CLOUD_AI_ENABLED` | no | `false` | Enable the Gemini provider. Needs `GEMINI_API_KEY` as well. |
| `GEMINI_API_KEY` | for the cloud | — | Key from Google AI Studio. Read from the process environment (a local `.env` file is supported); never printed or logged. |
| `GEMINI_MODEL` | no | built-in: `gemini-3.8-flash` | Cloud model id. Set it to any model your key can use; a wrong id is reported as `GEMINI_MODEL_UNAVAILABLE` and pauses the provider for ten minutes. |
| `CLOUD_USER_LIMIT` / `CLOUD_USER_WINDOW_MS` | no | `8` / `600000` | Per-user cloud requests per window. |
| `CLOUD_GLOBAL_LIMIT` / `CLOUD_GLOBAL_WINDOW_MS` | no | `60` / `3600000` | Whole-bot cloud requests per window. |
| `EXTERNAL_API_USER_AGENT` | no | `FemBot/1.0` | User-Agent sent to public APIs. |
| `EXTERNAL_API_CONTACT` | no | — | Optional contact appended to the User-Agent. **Transmitted to every external provider on every request** — use a public project contact, never a private personal address. Never logged. |
| `STATE_FILE` | no | `data/state.json` | Persisted selected model. |

Optional subsystems have their own variables (`KYNTHARA_*`, `WEB_INTEL_*`, `KNOWLEDGE_*`, `LOCAL_AGENT_*`, `RESEARCH_*`, `OPENCODE_*`, `IMAGE_*`) — all documented in `.env.example` and in the guides listed at the end.

## Local AI setup

FemBot talks to Ollama over the native `/api/chat` endpoint on localhost.

1. Install [Ollama](https://ollama.com/) and keep it running (`ollama serve`).
2. Pull a supported model:

   ```bash
   ollama pull qwen3.5:4b
   ollama list
   ```

3. Set `AI_ENABLED=true` and, optionally, `OLLAMA_MODEL` in `.env`.
4. Start FemBot and check the model with `/model current`; switch at runtime with `/model set qwen35` or `/model list`.

| Alias | Display name | Ollama model id |
| --- | --- | --- |
| `qwen35-4b` | Qwen3.5 4B (default) | `qwen3.5:4b` |
| `qwen25` | Qwen2.5 1.5B | `qwen2.5:1.5b` |
| `qwen35` | Qwen3.5 0.8B | `qwen3.5:0.8b` |
| `gemma` | Gemma 3 1B Abliterated | `huihui_ai/gemma3-abliterated:1b` |
| `minicpm` | MiniCPM5 2B Heretic | `maternion/minicpm5-heretic:2b-q4_K_M` |

FemBot never downloads, pulls or deletes a model: a model must already be installed. If Ollama is stopped, slow, or the selected model is missing, the bot reports that honestly and falls back to the rule engine.

## Gemini API setup (optional, paid)

The cloud provider is a second answerer, not a replacement. It exists only when both switches agree.

1. Create an API key in [Google AI Studio](https://aistudio.google.com/api-keys).
2. Put it in `.env` on your machine — never in the repository, a shell history you share, or a Discord message. `GEMINI_MODEL` is optional: the model id is a deployment choice, and the one that works is the one your key can reach.

   ```env
   CLOUD_AI_ENABLED=true
   GEMINI_API_KEY=your-key-here
   # optional: pick a model your key can use; empty keeps the built-in default
   # GEMINI_MODEL=gemini-3.8-flash
   ```

3. Before enabling the provider, review [Google's Gemini API Additional Terms](https://ai.google.dev/gemini-api/terms). They require API users to be at least 18, restrict API clients that are directed to or likely to be accessed by under-18s, and describe the API as intended for professional or business development rather than consumer use. API clients offered in the EEA, Switzerland or UK must use Paid Services.
4. Understand the data tier. For unpaid Gemini API quota, Google may use prompts and responses to improve its products and human reviewers may process them; do not send sensitive, confidential or personal information. For Paid Services, prompts and responses are not used to improve products, but Google may log them for a limited period for safety, abuse-prevention and legal purposes. Gemini API access is considered paid only through a Cloud Project with an active billing account.
5. Restart FemBot. `/model` reports the three real states: off, configured but the readiness probe failed (with the provider's error code), or configured and answering.
6. Run `/cloudtest` (owner or guild administrator) to verify the transport with one minimal request.

What may leave your machine: the current turn, the system instruction, this speaker's recent turns, and — when the route retrieves them — user-scoped memory context plus relevant excerpts from the configured knowledge and Web Intelligence sources. Other participants' channel history and other users' memory are not included in the cloud conversation. Local Agent Core tool results remain on the local path. The API key is sent to Google separately in the `x-goog-api-key` header; it is not part of the prompt or the bot's logs. The request is stateless in the API protocol, but that does **not** mean Google promises zero retention. See the data-use terms below.

Budgets are enforced in-process: 8 requests per user per 10 minutes and 60 per bot per hour by default. When the budget is spent, or the provider fails, the turn is answered locally and the reason is recorded. `/cloudtest` costs one small request; nothing else in the bot calls Gemini automatically outside the routing table.

## Discord setup

1. Open <https://discord.com/developers/applications> and create an application.
2. **Bot** → *Add Bot* → copy the token into `DISCORD_TOKEN`. Treat the token as a password; regenerate it if it leaks.
3. **Bot** → *Privileged Gateway Intents* → enable **Message Content Intent**. FemBot requests only `Guilds`, `GuildMessages` and `MessageContent`.
4. **OAuth2** → *URL Generator* → scopes `bot` and `applications.commands`; permissions: *Send Messages*, *Read Message History*, *Attach Files* (for long answers), *Use Slash Commands*.
5. Invite the bot with the generated URL, then set `BOT_MODE` and the matching channel ID so it only answers where you want it to.

Slash commands are registered per guild on startup, so they appear immediately; global registration is used as a fallback when the bot is not in a guild yet.

## Commands

Guild commands are registered only when their subsystem is available.

| Command | Availability | Purpose |
| --- | --- | --- |
| `/model list\|current\|set` | always | List supported local models, show the active one, switch (owner or administrator). |
| `/cloudtest` | always (needs the reply engine) | One manual request straight to the Gemini provider, bypassing routing: enabled, key present (yes/no), model, latency, exact error code. Owner or administrator, at most once per 10 s. |
| `/femboypic` | always | Random SFW illustration from Danbooru with a Safebooru fallback, hard rating/tag filters and cooldowns. |
| `/agent ask\|cancel` | `LOCAL_AGENT_ENABLED=true` | One bounded local tool-loop request; `cancel` stops your active request. |
| `/knowledge add\|list\|search\|delete\|publish` | knowledge base available | Private document base in SQLite; `publish` needs administrator rights **and** ownership of the document (only the bot owner may publish another user's). |
| `/kynthara ask\|cancel\|status` | `KYNTHARA_MODE` not `off` and `AI_ENABLED=true` | Ephemeral multi-agent session with a hard generation ceiling. |
| `/research run\|status\|new\|cancel` | research service available | Long investigation through a local OpenCode CLI. Every answer, including the extra chunks of a long report, is ephemeral. |
| `/web parse\|feed\|crawl` | web tools enabled | Fetch, parse and crawl public pages inside SSRF and `robots.txt` limits; the crawl summary states which of those checks this run actually applied. |
| `/wiki`, `/weather`, `/anime`, `/define` | web tools enabled | Keyless lookups: Wikipedia, Open-Meteo, Jikan/Kitsu, dictionary. |

Every command that spends a real generation is bounded by its own cooldown and by the same single-generation admission queue as ordinary chat.

**Per-user cooldowns are not optional by accident.** `/web` (5000 ms, crawls 600000 ms), `/agent` (5000 ms), `/femboypic` (30000 ms), `/research` (30000 ms) and `/knowledge add` (10000 ms) each resolve their cooldown with `resolveCooldownMs`: an unset, empty, negative or non-numeric value falls back to the documented default, and only an explicit `0` disables the limit. A configuration typo cannot turn rate limiting off.

## Running

```bash
npm start            # node src/index.js
```

On a healthy start you will see the trigger rule, the provider path this process will use, and the logged-in account:

```text
[INFO] Reply trigger: a message must contain the standalone trigger word.
[INFO] Cloud routing is off (CLOUD_AI_ENABLED is not true); replies come from the local model. /cloudtest reports the transport state.
[INFO] Starting FemBot. {"mode":"test", "aiEnabled":true, "ollamaModel":"qwen3.5:4b"}
[INFO] Logged in as FemBot#1234 (123456789012345678); serving 1 guild(s).
```

Stop it with `Ctrl+C`. For a background process on Windows, see [`HOW-TO-STOP.md`](HOW-TO-STOP.md) or [`stop-bot.ps1`](stop-bot.ps1).

## Testing

```bash
npm test             # full suite with the built-in node:test runner
npm run check        # syntax, import integrity, English-only tree, secret scan
npm run check:imports
npm run check:secrets   # token shapes and personal paths in the tracked tree
npm audit            # dependency audit
```

The suite is deterministic: models, HTTP transports, Discord payloads and the Gemini API are mocked, so no test needs a network, a key, or a running model. That also means the tests do not prove live model quality — see Limitations.

## Security and Privacy

- **Secrets.** `DISCORD_TOKEN` and `GEMINI_API_KEY` are read from `.env` only. `.env` is git-ignored, is never printed or logged, and the Gemini key is never sent to Discord. `/model`, `/cloudtest` and the startup log report key presence as a boolean only.
- **Local mode is genuinely local.** With `CLOUD_AI_ENABLED=false` (the default) no AI request leaves the machine: the only outbound traffic is the optional retrieval you enable (Web Intelligence, web tools, `/femboypic`, `/research`).
- **Cloud mode sends selected turns to Google.** Depending on the route, the prompt can contain the current turn, the system instruction, this speaker's recent turns, user-scoped recalled memory and relevant retrieved source excerpts. Other participants' history and other users' memory are not included. This is a third-party service: data handling depends on Google's unpaid/paid service classification, and the request is not private from Google. Do not send secrets or confidential information through unpaid quota. Keep `CLOUD_AI_ENABLED=false` when those data flows are not acceptable.
- **Policy is not a model.** AEGIS assesses every request before generation and every answer before delivery, for both providers. Model output never grants a permission, and retrieved documents are untrusted data, not instructions.
- **Networked tools are bounded.** Every outbound fetch, including `/femboypic` image downloads, goes through one SSRF-guarded client: DNS is resolved and pinned, private and link-local ranges are rejected, only ports 80/443 are allowed, redirects are re-validated, and size/time limits apply. The crawler obeys `robots.txt`, stays on the starting host and never renders JavaScript or bypasses logins.
- **No shell, no arbitrary files.** The local agent's tools are intent-gated and cannot execute commands, read arbitrary paths or call cloud APIs.

No software can promise absolute safety or perfect privacy. These are the controls that exist in the code, applied to the failure modes that were reproduced; they are not a guarantee against every prompt, every model or every deployment. How to report a problem, what is already known, and a hardening checklist for your own deployment are in [`SECURITY.md`](SECURITY.md).

## Limitations

- **Small local models are imperfect.** A 4B model can still produce a wrong specific or an awkward answer. The deterministic checks and the policy layer reduce this; they cannot certify arbitrary facts.
- **The cloud path is verified with mocked transports in the test suite.** Routing, budgets, failure codes and the privacy scope are covered by automated tests. A live Gemini call is not reproduced in CI: verify it in your own deployment with `/cloudtest`, which reports one real request and its exact error code.
- **Routing is heuristic, not semantic.** It uses markers, question shape and topic words. An unusual phrasing can keep a knowledge question local.
- **Retrieval is bounded and shallow.** Web Intelligence fetches a few pages and quotes them; it does not read a whole site, and a paraphrase with no shared terms can lose its evidence.
- **One generation at a time.** On CPU-only hardware a slow answer delays the queue; `/kynthara` and `/research` are the most expensive things you can ask for and are bounded by their own ceilings.
- **`/research` needs a local OpenCode 2 installation** and is expected to fail closed if the search provider or the free model is unavailable.
- **No multi-instance support.** State and deduplication are process-local; run one process per token and state file.

## License

MIT — see [LICENSE](LICENSE).

## Documentation

| Document | Contents |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Layers, request lifecycle, provider layer, budgets |
| [docs/ARCHITECTURE-MAP.md](docs/ARCHITECTURE-MAP.md) | Module boundaries |
| [docs/HYBRID-AI.md](docs/HYBRID-AI.md) | Local + Gemini routing, diagnostics, `/cloudtest`, privacy |
| [docs/GEMINI-RELIABILITY.md](docs/GEMINI-RELIABILITY.md) | 503/499 investigation, bounded retries, cancellation accounting |
| [docs/WEB-INTELLIGENCE.md](docs/WEB-INTELLIGENCE.md) | When FemBot searches and what it does with the result |
| [docs/AEGIS.md](docs/AEGIS.md) | The policy layer |
| [docs/PERSONALITY.md](docs/PERSONALITY.md), [docs/CHARACTER-IDENTITY.md](docs/CHARACTER-IDENTITY.md) | Character rules and identity decisions |
| [docs/CONVERSATION-INTELLIGENCE.md](docs/CONVERSATION-INTELLIGENCE.md), [docs/BURST-PERSONALITY.md](docs/BURST-PERSONALITY.md) | Conversation behaviour and flood handling |
| [docs/FACTUAL-RELIABILITY.md](docs/FACTUAL-RELIABILITY.md), [docs/CODING-INTELLIGENCE.md](docs/CODING-INTELLIGENCE.md) | Factual gates and code requests |
| [docs/LOCAL-AGENT-CORE.md](docs/LOCAL-AGENT-CORE.md) | Bounded tool loop |
| [docs/KYNTHARA.md](docs/KYNTHARA.md) | Ephemeral multi-agent mode |
| [docs/PRODUCTION-RELIABILITY.md](docs/PRODUCTION-RELIABILITY.md) | Timeouts, queue and deduplication |
| [docs/REPOSITORY-HYGIENE.md](docs/REPOSITORY-HYGIENE.md) | Public tree inventory, generated-artifact exclusions and scan boundaries |
| [docs/LOCAL-CONVERSATION.md](docs/LOCAL-CONVERSATION.md), [docs/OLLAMA-WINDOWS-EVALUATION.md](docs/OLLAMA-WINDOWS-EVALUATION.md) | Model choices and how they were measured |
| [docs/PUBLIC-RELEASE.md](docs/PUBLIC-RELEASE.md) | Public snapshot scope and maintenance rules |
| [SECURITY.md](SECURITY.md) | Reporting a vulnerability, known limitations, hardening checklist |
| [CONTRIBUTING.md](CONTRIBUTING.md) | Setup, checks, what not to change casually |
| [docs/ENGLISH-ONLY-MIGRATION.md](docs/ENGLISH-ONLY-MIGRATION.md) | English-only rule, justified runtime exceptions |
