# KYNTHARA — Ephemeral Multi-Agent Intelligence System

KYNTHARA is an opt-in layer of FemBot in which a central coordinating model (**the Sun**) temporarily spawns a small set of short-lived specialised workers (**planets**) for **one** user request, collects their reports, finds contradictions, and returns a single answer in the existing FemBot voice. Everything that the planets produce lives in an in-memory workspace that is destroyed before the request promise resolves.

It reuses the existing Local Agent Core (Ollama client, typed tool registry, model manager, memory, RAG, privacy rules) and duplicates none of them. It adds **no** new dependency, **no** new database, **no** process, and **no** network destination.

```
user request
     │
     ▼
  🌞 SUN  (qwen3.5:4b)  ── planner call ──►  planets needed?  ──►  OFF  ──►  ordinary fast path
     │
     │ cycle 1 (≤3 planets, sequential by default)
     ├── ANALYST      ─┐
     ├── RESEARCHER   ─┼─► Cognitive Workspace (in memory, bounded)
     └── STRATEGIST   ─┘         │
     │                          │ Inter-Agent Router: each planet receives
     │                          │ only the role-relevant slice of earlier results
     │ cycle 2 (only when a CRITIC is planned and a generation is free)
     └── CRITIC       ──────────┘
     │
     ▼
  🌞 SUN  ── synthesis call ──►  final FemBot reply
     │
     ▼
  destroy: planets, abort controllers, workspace, counters
```

## Roles

| Role | Purpose | Default per request |
| --- | --- | --- |
| **SUN** (Sun, coordinator) | Plans which planets are needed, then writes the final reply from their reports. | 2 generations (planning + synthesis) |
| **ANALYST** | Technical analysis: constraints, failure modes, separating observations from hypotheses. Requestable only when the topic is technical. | 1 |
| **RESEARCHER** | Source discipline: which supplied material is relevant and what it does not cover. Has no internet or tools. | 2 |
| **CRITIC** | Independent review of the other planets' findings and contradictions. | 2 |
| **STRATEGIST** | Executable plan with ordering, prerequisites and the smallest useful next step. | 1 |
| **SPECIALIST** | A narrow expert part the other roles cannot answer; requires an explicit focus. | 1 |

All roles are *definitions* in `PlanetRegistry`. A planet instance is created per call and destroyed in the same `finally` block.

## Hard limits (not configurable upward)

| Limit | Value | Where |
| --- | --- | --- |
| Active planets at once | ≤ **3** | `HARD_LIMITS.maxPlanets`, `OrbitScheduler`, `LifecycleManager`, `ResourceManager` |
| Inter-agent interaction cycles | ≤ **2** | `ResourceManager.beginCycle()`, `KyntharaSession` |
| Additional planet model calls | ≤ **3** | `ResourceManager.maxPlanetModelCalls` |
| Generations in total, Sun included | ≤ **5** | `ResourceManager.maxModelCalls` |
| Parallel model calls | default **1**; ≤ 3 only if explicitly configured | `KYNTHARA_MAX_PARALLEL_MODELS` |
| Workspace lifetime | until the request's `finally` | `KyntharaSession.destroy()` |
| OS command execution | none — there is no shell, spawn, `exec`, or file tool anywhere in `src/kynthara/` | code review + `tests/kynthara.test.js` |
| Model downloads | none — `verifyModels()` only reads `/api/tags`; an unknown role model falls back to an installed one or the role is disabled | `PlanetRegistry.filterByInstalled()` |

The Sun always keeps two generations (planning + synthesis). Planets can only spend what remains, so a slow or greedy plan can never leave the request without an answer.

## Components

| Component | File | Responsibility |
| --- | --- | --- |
| **Planet Registry** | `src/kynthara/planetRegistry.js` | Declarative role catalogue: charter, budget, model binding, topic entitlement, installed-model filtering. |
| **Kynthara Orchestrator** | `src/kynthara/orchestrator.js` | The Sun: planning, cycle loop, planet execution, synthesis, deadline and budget enforcement, final cleanup. |
| **Cognitive Workspace** | `src/kynthara/workspace.js` | The only place planet output is stored. Bounded entries, bounded digest, throws after `destroy()`. |
| **Inter-Agent Router** | `src/kynthara/router.js` | Decides which earlier artifacts a recipient planet may see, caps the size, rejects direct planet-to-planet messages. |
| **Orbit Scheduler** | `src/kynthara/orbitScheduler.js` | Runs one cycle's planets sequentially by default, enforces the ≤3 active ceiling, never leaves a failed planet active. |
| **Resource Manager** | `src/kynthara/resourceManager.js` | Single accounting point for generations, planet calls, cycles, spawned planets and parallelism. |
| **Lifecycle Manager** | `src/kynthara/lifecycle.js` | Spawns, tracks, cancels and destroys every temporary agent; refuses to spawn after close. |
| **Session** | `src/kynthara/session.js` | Owns the resources of one request, has one mandatory `destroy()` exit, reports content-free summaries. |
| **Event bus** | `src/kynthara/eventBus.js` | Process-local progress events for Discord; a throwing listener cannot break a session. |
| **Prompts** | `src/kynthara/prompts.js` | Planet/planner/synthesis prompts; the user request is always delivered as untrusted data. |
| **Report parser** | `src/kynthara/reportParser.js` | Deterministic parsing of `FINDINGS/RISKS/STATUS`, contradiction detection without a model-as-judge call. |
| **Auto trigger** | `src/kynthara/autoTrigger.js` | Local rules that decide whether `KYNTHARA_MODE=auto` should use KYNTHARA at all. |

## Modes

| `KYNTHARA_MODE` | Behaviour |
| --- | --- |
| `off` (default) | KYNTHARA is not constructed; no session, no planner, no extra call. `/kynthara` is not registered and the ordinary fast path is byte-for-byte the old one. |
| `manual` | Only an explicit request (`/kynthara ask`, or an explicit flag) uses KYNTHARA. Ordinary chat never triggers it. |
| `auto` | `decideKynthara()` may route a *substantive multi-step* request to KYNTHARA. Social replies, jokes, opinions, stop commands and short questions never trigger it. The decision is pure local code: it costs no model call. |

## Configuration

| Variable | Default | Notes |
| --- | --- | --- |
| `KYNTHARA_MODE` | `off` | `off` \| `manual` \| `auto`. |
| `KYNTHARA_TIMEOUT_MS` | `90000` | Whole-request deadline including planning, all cycles and synthesis. Clamped to 10 000–180 000. |
| `KYNTHARA_MAX_PLANETS` | `3` | Clamped to 1–3. |
| `KYNTHARA_MAX_MODEL_CALLS` | `5` | Clamped to 2–5. The number of planet calls is `min(3, value − 2)`. |
| `KYNTHARA_MAX_CYCLES` | `2` | Clamped to 1–2. |
| `KYNTHARA_MAX_PARALLEL_MODELS` | `1` | Clamped to 1–3. `1` = strictly sequential planets. |
| `KYNTHARA_MODEL_SUN` | `OLLAMA_MODEL` | Coordinator model. |
| `KYNTHARA_MODEL_ANALYST`, `…_RESEARCHER`, `…_CRITIC`, `…_STRATEGIST`, `…_SPECIALIST` | Sun model | Per-role model. Must already exist in Ollama; invalid names are ignored and reported at startup. |

KYNTHARA is only constructed when `AI_ENABLED=true` and `KYNTHARA_MODE≠off`. Model verification runs once after `ClientReady`; nothing is pulled.

### One name, one prefix

KYNTHARA has exactly one spelling. Settings are read only from `KYNTHARA_*`, error
codes are `KYNTHARA_*`, and `/kynthara` is the only registered command. The
pre-rename prefix that predates this subsystem is not read at all: a variable
nobody documents must not be able to switch a live subsystem on, and a silent
fallback is harder to notice than the documented default.

## `/kynthara`

- `/kynthara ask query:<text> [planets:<preset>]` — runs one request privately (ephemeral reply). `planets` forces a role list and skips the planning generation. Long answers are attached as `kynthara-answer.md`.
- `/kynthara cancel` — aborts the caller's active session; running planets are aborted, the workspace is destroyed.
- `/kynthara status` — mode, limits and the role→model mapping, without content.

`/kynthara` goes through the existing `ReplyEngine` admission queue, so it never runs alongside another generation and cannot bypass the single-model CPU budget.

## Failure and cancellation semantics

- **Planner failure** → the Sun answers alone (fast path) instead of failing the request.
- **Planet failure** → recorded as a `fault` entry in the workspace, never as an answer.
- **Synthesis failure** → an honest error, no partial planet text is returned.
- **Cancellation** (`/kynthara cancel`, `stop` phrases, shutdown) → planets aborted, `KYNTHARA_CANCELLED`, workspace destroyed.
- **Deadline** → `KYNTHARA_DEADLINE`, unanswered work cancelled and destroyed. The orchestrator bounds its own wait, so a client that ignores `AbortSignal` cannot keep a planet alive.
- **Mode off** → `/kynthara` is not registered; an explicit request through the engine gets an explanatory message and stays on the ordinary path.

## Privacy

- Planets receive only the current request plus the role-relevant slice of earlier **planet** reports from the same request. No long-term memory, chat history, user IDs or file paths are put into planet prompts.
- Contradictions are detected by lexical rules (`reportParser.detectContradictions`), not by an extra model, so no sixth generation is ever spent on judging.
- Session summaries, logs and `/kynthara status` contain counters, role names and durations only — never prompts, model output or user text.

## Tests

`tests/kynthara.test.js` (30 tests) and `tests/kynthara-command.test.js` (15 tests) cover: configuration clamping, role-model mapping, workspace destruction, budget/cycle/planet/parallel ceilings, sequential scheduling, router scoping, report parsing, contradiction detection, planner sanitization, fast-path preservation, forced planets, planet failure, cancellation, operator `cancelAll()`, session deadline, a client that ignores aborts, prompt untrusted-data framing, sequential-by-default versus opt-in parallel work, a lone-CRITIC plan, bot wiring, shared admission-slot release, command registration, progress text, engine integration, engine-level cancellation and model verification without downloads.

## Not verified

See the PR report. In short: the tests prove the control flow and budget enforcement deterministically; they do **not** prove that Qwen3.5 4B, or any other installed model, produces useful planet reports in a live Ollama session. That requires a live test on the target machine and is not claimed here.
