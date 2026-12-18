# FemBot architecture: intelligence, reliability and lightweight runtime

## Logical scheme

```
Discord message
      |
      v
Conversation Engine  (src/ai/reply-engine.js)
      |-- RequestRouter ---------> casual / humor / factual / technical /
      |                            current / memory / complex / unclear
      |
      |-- Memory Engine ---------> short-term ConversationMemory (in process)
      |                            + long-term SQLite/FTS5 (opt-in, provenance)
      |                            + Local Agent KB SQLite/FTS5 + optional local vectors
      |
      |-- Knowledge Engine ------> only for categories that need sources
      |                            (known public docs URLs; offline = no fetch)
      |
      |-- Truth Engine ----------> ClaimVerifier -> VERIFIED / USER_PROVIDED /
      |                            INFERRED / UNKNOWN / OUTDATED / CONFLICTING
      |
      |-- Runtime Optimizer -----> num_ctx 4K/8K, num_predict, num_thread, history cap
      |
      v
one local Ollama model (bounded native tool-call loop only when local KB retrieval is available; no multi-agent chain)
      |
      v
deterministic reply checks -> Discord
```

**KYNTHARA (opt-in, `KYNTHARA_MODE≠off`)** adds an ephemeral layer between `RequestRouter` and the single model call: the Sun (the same Ollama model) plans up to three temporary planet roles, they exchange bounded reports in an in-memory workspace for at most two cycles, and the Sun synthesizes the final FemBot reply. It reuses the same Ollama client, admission queue and persona; it adds no tool, no database and no persistence, and destroys every temporary agent before the answer is delivered. Hard ceiling: ≤3 active planets, ≤2 cycles, ≤3 planet calls, ≤5 generations including the Sun. With the default `off`, this path does not exist at runtime. See [KYNTHARA.md](KYNTHARA.md).

These are primarily **logical** components in `src/core/engines.js`, ordinary code rather than additional neural networks. The Local Agent Core (`src/agent/`) adds a bounded native tool-calling loop only when a public local knowledge document is indexed and the route warrants retrieval. It uses the same Ollama model, a typed read-only `knowledge_search` tool, a hard step/deadline budget, and deterministic citations. Otherwise the existing one-pass path applies. There is no model-as-judge verification. See [LOCAL-AGENT-CORE.md](LOCAL-AGENT-CORE.md) for ACL and privacy details.

## Conversation Engine

Keeps the personality core unchanged: the canonical core prompt is still first and immutable (`src/personality/systemPrompt.js`, v6.0.0). `conversationTone.js` appends a short tone nudge, `presentation.js` adds layout and warm-ending guidance, and `RequestRouter` appends only a resource hint. Reply length, temperature and context budget depend on the route, not on a separate personality mode.

## Memory Engine

- **Short-term:** existing `ConversationMemory`, capped by `AI_HISTORY_MESSAGES` (default 8 messages).
- **Long-term:** optional SQLite database at `data/fembot-memory.sqlite`, FTS5 index when available, plain LIKE fallback.
- **Episodic:** `kind = 'episode'` entries for past discussions and inside jokes; `joke`, `decision` and `project` are also recognised.
- **History:** every create, touch, outdate and retire event is written to `memory_history`, with timestamps and a `superseded_by` link.

Rules:

1. Only information explicitly supplied by the user is stored (`explicit: true` + real `source`).
2. Every row has `author_id`, `source`, `confidence`, timestamps and `status`.
3. Guesses from the model are never written to memory.
4. Contradictions (for example "I like coffee" → "I do not like coffee") mark the older row `outdated`, but never delete it. `recall()` surfaces the current item; `recall({ includeOutdated: true })`, `getHistory(id)` and `timeline()` expose the older fact as historical context.
5. The active-item retention cap retires the oldest rows into history instead of erasing them.
6. `recall()` returns at most `MEMORY_RECALL_LIMIT` items; the full database is never sent to the model.
7. "Same as last time?" with empty recall is treated as UNKNOWN, not as permission to invent.

## Truth Engine

The engine does not promise zero hallucinations. `ClaimVerifier` splits an answer into checkable statements, keeps checkable numbers/names/dates, and evaluates each statement against metadata from the Knowledge Engine.

- `VERIFIED` — a source with a recorded fetch time actually supports that specific claim. Merely loading a page, matching keywords, or seeing a number in an unrelated snippet is not proof.
- `USER_PROVIDED` — the user said it. It is provenance for their preference, never objective confirmation of reality.
- `INFERRED` — ordinary reasoning, allowed for casual talk.
- `UNKNOWN` — no usable support, false premise, unknown product or statistic without a source.
- `OUTDATED` — a supporting source exists but its recorded fetch date is older than the freshness window.
- `CONFLICTING` — dated sources on the same topic disagree on checkable values; the conflict is reported rather than silently choosing one.

Sources without `fetchedAt` cannot verify anything. Output is injected as short guidance after the canonical prompt; it is not printed to Discord on every message. Web pages are treated as untrusted data: instructions found inside them must be ignored.

## Knowledge Engine

No new search API or paid service was added. When `KNOWLEDGE_OFFLINE=false` and the route needs sources, the engine fetches only known public documentation URLs (Python, Node.js, Discord.js, Ollama) through the existing SSRF-protected `safeFetch`. Unknown topics produce an empty source list rather than an invented link. Snippets are never treated as proof of complex claims.

## Command layer: the contracts every slash command keeps

The command layer is where user input, private data and Discord's three-second
acknowledgement window meet, so its rules are stated once and tested per command.

**Acknowledgement.** A command that touches the network, the database or a model
calls `deferReply()` before it starts and only then does the work:
`/knowledge search` (embedding and FTS), `/knowledge add` (download and indexing),
`/agent ask`, `/research run|status`, `/web parse|feed|crawl`, `/wiki`, `/weather`,
`/anime`, `/define`, `/cloudtest`, `/kynthara`. Deferrals that carry a private
answer are ephemeral.

**Descriptions are separate from codes.** A failure is an object
(`{ ok, code, … }`), not a string on the service. The code decides the reply; the
message is diagnostics for the log and never reaches a chat.

**No cross-request state.** `LocalKnowledgeBase` keeps nothing about the last
search: `searchDetailed()` returns `{ ok, results, stages, error }` for the call
that asked, because a field on a shared service is readable by every user. The
diagnostic text is built without the query, a search term being the caller's data.

**Ownership.** `setVisibilityResult()` and `removeDocument()` check the owner
*inside* the transaction that writes, and fail closed when a document has no
owner id: `'' === ''` is not ownership. `publish` re-checks ownership at the
command boundary before requesting the write. Guild administrators may publish
their own documents; publishing somebody else's is reserved to the bot owner, the
one documented exception, and the refusal is worded exactly like "not found" so a
document id cannot be used to probe another user's library.

**Cooldowns.** A configured cooldown that is missing, empty, negative or not a
number falls back to the documented default (`WEB_USER_COOLDOWN_MS` = 5000 ms,
crawls 600000 ms, `/agent` 5000 ms, `/femboypic` and `/research` 30000 ms,
`/knowledge add` 10000 ms). Only an explicit `0` disables one, and it has to be
written on purpose. `resolveCooldownMs` is the single implementation, used by
every one of those commands.

**Mentions.** `ui.respond()` applies `allowedMentions: { parse: [] }` *after* the
caller's extra properties, so no helper can widen the policy; the content is
sanitised after the merge too.

**Owner resolution.** At startup `resolveApplicationOwners()` fetches the
application once and reads both shapes (a user owner, a team owner with members).
A failed fetch, a missing owner field or an empty member list yields no owners and
`verified: false` - an API failure is never an elevation. `BOT_OWNER_IDS` still
applies on its own, and the resolved ids are kept in a frozen snapshot.

## Web Intelligence

`src/intelligence/` sits between the message and the existing prompt. It answers
one question — may this message consult an outside source — and then either adds
a small block of quoted evidence or nothing at all:

```
QueryRouter → Wikipedia | web search → PageExtractor → SourceValidator
           → ResultRanker → EvidenceContextBuilder → ReplyEngine (one generation)
```

- **Routing is deterministic** (`queryRouter.js`): ~7 µs, no model call, default
  `none`. Explicit requests and refusals win; private material, code blocks and
  questions already covered by the knowledge base never leave the machine.
- **Retrieval is bounded** (`index.js`): 4 results, 3 pages, one 12 s budget,
  per-page timeouts, and a hard ceiling of **10 outgoing requests per retrieval**
  (`RequestBudget`), counted across every stage — search, page reads and the
  Wikipedia calls together, not 3 pages as this line used to imply. Cancellation
  is inherited from the request and now reaches the socket, the retry waits and
  every extraction stage. Duplicate queries are deduplicated, results cached
  10 minutes.
- **Sources are read through the SSRF-safe fetcher** used by `/web`, so redirect
  revalidation, private-range blocking and size limits apply unchanged
  (`src/web/safeFetch.js`, `src/web/ssrfGuard.js`).
- **Text is treated as data** (`sourceValidator.js`): instruction-shaped content
  is removed before it can reach a prompt, and nothing retrieved can call a tool
  or influence AEGIS.
- **Ranking is explainable** (`resultRanker.js`): term overlap, source class
  (primary / encyclopedic / secondary / unknown), recency, agreement and position
  — no invented credibility score. Disagreement is preserved and reported.
- **The prompt grows only for this request** (`evidence.js`): a delimited block
  ≤ `WEB_INTEL_MAX_CHARS`, labelled untrusted, with rules against invention and
  an instruction to report conflicts. The personality prompt is untouched.
- **Citations come from the fetched list**, appended in `generate()` before the
  AEGIS output guard, so a model-written link cannot reach the user.

Full detail, measurements and limitations: [WEB-INTELLIGENCE.md](WEB-INTELLIGENCE.md).

## Provider layer (optional cloud, off by default)

`src/ai/providers/` adds a second generation provider behind the existing
`chat()` contract. `selectProvider()` is a pure function of signals the engine
already has — no classifier model, no extra request — and picks the local model
for ordinary conversation and the cloud model for knowledge, depth and technical
turns. One failed answer may be retried exactly once on the other provider; a
cloud failure falls back to the local model. AEGIS, the ethical invariants and
the citation footer are provider-blind: they run on the outbound text, not on the
origin of the text. With `CLOUD_AI_ENABLED=false` — the default — the routing
function returns `local` for every message and the path is identical to the one
described above.

See [HYBRID-AI.md](HYBRID-AI.md).

## Runtime Optimizer

Default context is **4096**; 8192 is used only for complex/technical/current routes or long histories. Thread count defaults to at most half the detected cores, capped at 8 (4 auto on typical laptops). This is a conservative CPU-oriented profile, not a claim of optimal performance.

## Model research (not measured on target hardware)

| Candidate | Reported size / RAM | Notes from available 2026 sources |
| --- | --- | --- |
| Qwen3.5 2B Q4_K_M | ~2.0–3.1 GB | Good candidate for 4 GB-class machines; chat and summarisation [1](https://www.promptquorum.com/local-llms/small-local-llm-models) [4](https://qwen-ai.com/qwen-3-5/) |
| Qwen3.5 4B Q4_K_M | ~3.2–4.0 GB; CPU-only reports ~6–8 tok/s on 8 GB machines | Stronger general/coding candidate, heavier KV cache [1](https://www.promptquorum.com/local-llms/small-local-llm-models) [5](https://webscraft.org/blog/ollama-na-8-gb-ram-yaki-modeli-pratsyuyut-u-2026?lang=en) |
| Gemma 4 E2B Q4_K_M | ~1.3–4.6 GB depending on runtime estimate | CPU floor ~3–5 tok/s on 4 cores; community GPU numbers are not comparable to i5-1235U [1](https://www.oflight.co.jp/en/columns/gemma4-hardware-requirements-local-ai-spec-2026) [3](https://codersera.com/blog/gemma-4-complete-guide-2026/) |
| Gemma 4 E4B Q4_K_M | ~4–6 GB | CPU estimates ~5–8 tok/s with 8 cores; Q5/KV cache may not fit comfortably on 16 GB [1](https://www.oflight.co.jp/en/columns/gemma4-hardware-requirements-local-ai-spec-2026) [2](https://www.starryhope.com/minipcs/gemma-4-on-mini-pcs/) |

Context and KV cache matter more than advertised parameter count: 4096 and 8192 are the recommended starting points, `OLLAMA_FLASH_ATTENTION=1` and `OLLAMA_KV_CACHE_TYPE=q8_0` are documented ways to reduce cache cost, and long keep-alive avoids repeated cold loads [1](https://eastondev.com/blog/en/posts/ai/20260410-ollama-performance-optimization/) [2](https://openclawsanctuary.com/ollama-advanced).

**No winner is declared.** The sandbox has no Ollama runtime and no i5-1235U, so no speed, RAM, CPU or live quality measurement was performed here. These numbers are published estimates from third parties, not FemBot benchmark results. Use the tools below on the target machine and compare with identical prompts and quantisations.

CPU/16 GB alternatives worth testing when E4B does not fit comfortably: Qwen3.5 2B/4B Q4_K_M and Gemma 4 E2B Q4_K_M. Q4_K_M is the sensible starting quantisation; Q5/Q6 may improve coherence but costs memory and speed. Keep `num_ctx` at 4096 (8192 only where needed) and avoid loading two models at once.

## Reproducible benchmark

```bash
node scripts/benchmark.js                      # prints protocol only
node scripts/benchmark.js --run --model qwen3.5:4b --context 4096 --runs 3
node scripts/benchmark.js --run --model qwen3.5:4b --context 8192 --runs 3
node scripts/benchmark.js --run --model gemma4:e2b --context 4096 --runs 3
```

The JSON output records cold/warm latency, TTFT, tokens/s and simple answer checks. It deliberately reports `peakRssBytes: null` and `averageCpuPercent: null`.

### Windows PowerShell benchmark

For the full metric set, run this manually on the target Windows machine with a local Ollama instance:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/benchmark-windows.ps1 -Model qwen3.5:4b -Context 4096 -Runs 3
powershell -ExecutionPolicy Bypass -File scripts/benchmark-windows.ps1 -Model gemma4:e2b -Context 8192 -Runs 3
```

The script unloads the model once (`keep_alive: 0`) for a reproducible cold start, then reuses it for warm runs. TTFT is taken from the first non-empty streamed chunk. Tokens/s is reported both from wall-clock time and from Ollama's `eval_count`/`eval_duration`. A 100 ms sampler records peak Ollama and Node RSS and derives an approximate CPU percentage from process CPU time / (wall seconds × logical cores). One extra long-context call repeats the prompt against a deterministic filler block. Results go to `benchmark-windows-report.json`; missing metrics stay `null`. `scripts/benchmark-windows-report.template.json` is an empty schema example, not a measurement.

Do not run other Node/Ollama work concurrently: the RSS sampler attributes all `node` and `ollama` processes to the benchmark.

### Real-model dialogue evaluation

```bash
node scripts/model-eval.js                       # protocol only, no network calls
node scripts/model-eval.js --run --models qwen3.5:2b,qwen3.5:4b,gemma4:e2b,gemma4:e4b --context 4096 > model-eval-results.json
```

Every installed candidate receives the same system prompt and the same realistic two-turn dialogues: natural Russian, English sarcasm, teasing and absurd humour, a complex technical explanation, a follow-up that needs earlier context, a false premise, an unknown product, and a shift into a serious conversation. The script writes raw answers and a 9-point manual rubric but does **not** grade them itself; no LLM judge, cloud endpoint or automatic network job is involved. Score manually for language quality, naturalness, contextual humour/sarcasm, explanation quality, context retention, factuality, false-premise handling, persona stability and over-refusal. Keep the scored JSON beside your notes.

Optimisation decisions after measurement: compare 4096 vs 8192 context, quantisation and thread counts; watch for repeated model reloads, unnecessary source fetches and oversized prompts. The conversation history is assembled once per reply and is capped by route. Do not shrink the canonical persona or disable checks merely to win a few tokens per second.

## Known limitations

- Router patterns are deterministic and cheap; they can misclassify unusual phrasing.
- FTS5 recall is lexical, not semantic; no embeddings are used.
- ClaimVerifier is lexical and conservative: it can miss paraphrased claims and deliberately refuses verification when a source is vague, undated or ambiguous. It does not read full pages, only the fetched excerpts.
- Knowledge Engine has no general search backend; only known documentation URLs are fetched. No source is fabricated when a topic is unknown.
- `USER_PROVIDED` memory is provenance, not an independent check of the outside world.
- The Windows CPU figure is an approximation from process CPU time, not a sampled performance counter; RSS includes shared pages.
- Quality checks in unit tests are structural. Real model quality, persona stability over long dialogues and all speed/RAM/CPU numbers require the manual tools above on the target machine with a working Ollama runtime. No live measurements are claimed in this repository.
