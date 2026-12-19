# FemBot — quick start

## Requirements

- Node.js **24.15+** or **26** (check with `node --version`).
- Network access to `discord.com` / `gateway.discord.gg`.

## Installation

Unpack the archive into any folder and open that folder in a terminal.

```bash
npm ci
copy .env.example .env   # Windows
# or: cp .env.example .env  (Linux / macOS)
```

Open `.env` in a text editor and fill in at least the required values:

- `DISCORD_TOKEN` — the bot token from the Discord Developer Portal.
- `BOT_MODE` — `test`, `allowlist` or `all`.
- `TEST_CHANNEL_ID` — required for `BOT_MODE=test`.
- `ALLOWED_CHANNEL_IDS` — required for `BOT_MODE=allowlist`.

Every other variable is optional; the defaults are documented in `README.md`.
Never add `.env` to Git and never send it to anyone.

## Updating an existing copy

If the project folder already contains `.env`, **do not copy `.env.example` over
it**. When the folder has a `.git` directory:

```powershell
cd C:\fembot
git status --short
git pull --ff-only
npm ci
npm run check
npm start
```

`.env` is not tracked by Git and stays in place. If the folder came from a ZIP
without `.git`, unpack the new version into a separate folder, copy only the old
`.env` there, then run `npm ci`, `npm run check`, `npm start`.

## Running

**Windows (cmd / PowerShell):**

```bat
npm start
```

Or directly:

```bat
node src\index.js
```

Stop it with `Ctrl+C`.

**Linux / macOS:**

```bash
npm start
# or: node src/index.js
```

## Checking it in Discord

1. In the Developer Portal, enable **Message Content Intent** for the
   application.
2. Invite the bot to your server with permission to read and send messages.
3. The bot answers only messages that contain the standalone trigger word
   (`fem`; the Russian alias defined as `TRIGGER_WORD` in `src/bot.js` works the
   same way).
4. In `test` mode replies go only to the channel named by `TEST_CHANNEL_ID`.

## Optional features

- Local AI: install Ollama and run `ollama pull qwen3.5:4b` (or install another supported model). Without Ollama
  the bot uses its built-in rule engine.
- `/research`: needs a local OpenCode 2 installation and a non-empty
  `OPENCODE_RESEARCH_ALLOWED_USER_IDS` list.
- Web search for answers (Web Intelligence): works without keys — Wikipedia and
  a public DuckDuckGo search, optionally your own SearXNG via
  `WEB_INTEL_SEARX_URL`. Requires outbound HTTPS. Disabled with one line:
  `WEB_INTEL_ENABLED=false` or `WEB_INTEL_MODE=off`; the bot keeps answering
  locally. Details: `docs/WEB-INTELLIGENCE.md`.
