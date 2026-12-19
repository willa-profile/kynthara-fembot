# Architecture map

This document describes the actual module boundaries in the repository. It is a
map of *responsibilities*, not a prescription of folders: the folder layout
predates the boundary work and is kept stable deliberately.

## Layers

```
            ┌─────────────────────────────────────────────┐
Discord     │ src/index.js → src/bot.js → src/commands/   │
Core        │ event handling, command dispatch, lifecycle │
            └───────────────────────┬─────────────────────┘
                                    │
            ┌───────────────────────▼─────────────────────┐
Application │ src/core/engines.js (routing, memory, truth)│
Core        │ src/ai/reply-engine.js (request lifecycle)  │
            └───────┬───────────┬───────────┬─────────────┘
                    │           │           │
      ┌─────────────▼──┐ ┌──────▼──────┐ ┌──▼──────────────┐
AI    │ src/ai/        │ │ src/generator│ │ src/knowledge/  │
Layer │ ollama.js      │ │ (fallback    │ │ (local RAG)     │
      │ modelManager   │ │  templates)  │ │                 │
      │ providers/     │ │              │ │                 │
      │ selection+     │ │              │ │                 │
      │ gemini.js      │ │              │ │                 │
      └───────┬────────┘ └─────────────┘ └─────────────────┘
              │
      ┌───────▼──────────────────────────────────────────┐
      │ src/personality/  — character, tone, policy      │
      │ systemPrompt, conversationTone, conversationIntent│
      │ presentation (layout, warm endings, variety)      │
      │ responsePolicy, ethicalGuard, referenceFacts     │
      └──────────────────────────────────────────────────┘

      ┌──────────────────────────────────────────────────┐
AEGIS │ src/aegis/ — independent enforcement layer       │
      │ registry, classifier, context, policy,           │
      │ outputGuard, actionValidator, agentGuard, audit  │
      └──────────────────────────────────────────────────┘

      ┌──────────────────────────────────────────────────┐
Agent │ src/agent/ — tool registry, orchestrator         │
      └──────────────────────────────────────────────────┘
      ┌──────────────────────────────────────────────────┐
KYNTHARA │ src/kynthara/ — ephemeral multi-agent         │
      └──────────────────────────────────────────────────┘

      ┌──────────────────────────────────────────────────┐
Context │ memory (core/engines), knowledge, storage/      │
& Memory│ SQLite-backed conversation and RAG              │
      └──────────────────────────────────────────────────┘

      ┌──────────────────────────────────────────────────┐
Infra   │ src/config/settings.js (validated at startup),   │
        │ src/utils/logger.js, src/storage/               │
      └──────────────────────────────────────────────────┘
```

## Responsibility boundaries

| Layer | Owns | Must not |
| --- | --- | --- |
| **Discord Core** (`index.js`, `bot.js`, `commands/`) | gateway events, slash commands, interaction replies, shutdown | contain reply logic or policy |
| **Application Core** (`core/engines.js`, `ai/reply-engine.js`) | request lifecycle, routing, budgeting, retries, error propagation | hardcode policy decisions or prompt text |
| **AI Layer** (`ai/ollama.js`, `ai/modelManager.js`, `ai/providers/`) | local Ollama transport, optional Gemini transport, deterministic provider selection, timeouts and cancellation | decide what is safe to say |
| **Personality** (`personality/`) | character, tone hints, response-quality policy, ethical wording | grant permissions, evaluate risk |
| **AEGIS** (`aegis/`) | risk decisions, output validation, tool-argument validation, agent/KYNTHARA guards | write the persona or a moral lecture |
| **Context & Memory** (`core/engines.js` memory, `knowledge/`, `storage/`) | history, persistence, retrieval, retention bounds | make policy decisions |
| **Web Intelligence** (`intelligence/`, `apis/wikipedia.js`, `web/`) | deciding whether a question needs an outside source, fetching and screening it, ranking, and building a bounded evidence block | answer the question, call a model, grant permissions, or influence an AEGIS decision |
| **Infrastructure** (`config/`, `utils/`, `storage/`) | config validation, logging, DB access | depend on feature modules |

## Dependency direction

`index → bot → commands → core/ai → intelligence/personality/aegis/agent/kynthara → web/utils/config`

`intelligence/` reads through `web/` (the SSRF-safe fetcher) and is consumed by
`ai/reply-engine.js` only as an optional prompt block; it imports nothing from
`ai/` or `personality/`, so it cannot answer on its own.

Lower layers never import higher ones. The single circular require in the
repository existed inside the removed LeadHunter subsystem; the product code has
none (verified by `scripts/check-imports.js`).

## Enforcement points

AEGIS is consulted at four places, and nowhere else:

1. `reply-engine.generateReply()` — before generation (request assessment).
2. `reply-engine.generate()` — after generation (output guard).
3. `agent/orchestrator.js` — before every `registry.execute` (tool arguments).
4. `kynthara/orchestrator.js` — task start, each planet report, Sun synthesis.

Personality code cannot reach AEGIS decisions and cannot mark its own output
safe; AEGIS cannot author personality text. See [`AEGIS.md`](AEGIS.md) and
[`PERSONALITY.md`](PERSONALITY.md).
