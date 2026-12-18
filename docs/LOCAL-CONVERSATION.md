# FemBot: local conversation on the existing models

## Deployment decision and baseline

PR13 was reviewed with green Node 24/26 CI and merged as `1ff441b`. This stage starts from that main commit and keeps its concurrency and private-memory controls. No new model research was performed.

Target: Ollama **0.40.18** as reported by the owner, Windows 11, i5-1235U, 16 GB RAM, Iris Xe, no NVIDIA. Primary is **`qwen3.5:4b`**. The supported list is exactly the five existing models: Qwen3.5 4B/0.8B, Qwen2.5 1.5B, MiniCPM5 Heretic 2B Q4_K_M, Gemma3 Abliterated 1B. The two uninstalled PR13 research candidates were removed from the allowlist and slash choices. No pull/delete/download operation was added or executed.

Fresh defaults now point to Qwen3.5 4B consistently in settings, the Ollama client and ModelManager. **Existing persisted selections and explicit environment configuration still win**: this is not an automatic migration. `/model current` reports actual selection and last successful generation; `/model set qwen35-4b` remains the existing explicit switch. No `.env`, tokens or secrets were edited.

## What changed and why

### A smaller, coherent personality

At the time of this change the canonical RU/EN core was v4.0.0; it has since been revised and is **v6.0.0** today (see [PERSONALITY.md](PERSONALITY.md)). In v4.0.0 the RU core decreased from **5708 to 2851 characters**, EN from **5740 to 2805** (exact source-string measurements, not tokenizer counts). Repetitive facet lists and instructions asking for particular interjections were replaced with a consistent conversational identity and a connected few-shot exchange: teasing → technical explanation → reasoned disagreement. There is no separate persona per topic or model.

The core asks for context-sensitive length, observations instead of an obligatory closing question, reasoned opinions, disagreement, recognition of mistakes, and a serious tone when appropriate. History, politics, science, religion and culture are ordinary topics. General knowledge does not require an external source; current information must not masquerade as freshly verified. These are instructions, **not proof Qwen will obey them**.

Removed duplicated answer-first text and route/resource/act labels from generated system messages. Routing remains an internal resource/effort hint, not an output category or a fixed-answer menu. First-person opinion openings are no longer automatically rejected as corporate filler or self-absorption; unsolicited self-centred diversions are still checked. Short acknowledgments may repeat when that is conversationally appropriate.

### One conversation path, not a template detour

Previously greetings such as `hello` or its Russian equivalent could bypass inference and history. Greetings and reactions now use the selected model with normal context; local rules remain for unavailable/disabled inference, explicit memory controls, narrowly deterministic arithmetic/identity/time, and injection refusal. Mixed arithmetic/explanation requests no longer automatically turn into a calculator result.

An active exchange grants the last addressed author a two-minute follow-up window for messages up to 600 characters, without requiring a whitelisted question or <=4 words. Other participants still need the normal trigger/mention. Slash commands are excluded. This intentionally allows a longer disagreement or shared thought; it can also catch an unrelated message from the same author during the window. It does not let the bot join every channel conversation indefinitely.

### History that preserves exchanges and older topics

Per-channel short history retains up to 32 user/assistant messages by default (or a larger configured prompt limit), still with the existing 30-minute session TTL. `AI_HISTORY_MESSAGES` is the **prompt selection limit**, default 8; `0` now correctly disables it in ReplyEngine as well as settings.

Selection operates on whole user/assistant pairs:
1. Preserve the two latest exchanges when they fit.
2. Fill remaining slots with older exchanges ranked by lexical overlap with the current message, then recency.
3. Emit selected exchanges chronologically, with user speaker labels and their corresponding assistant replies.

The history budget is **6500 content/label-estimate characters**, not an unlimited transcript. A pair that cannot fit is skipped rather than cut halfway or emitted as an orphan assistant response. Private owner filtering happens before selection. No hidden LLM summary, invented topic state or embedding model is involved. The method can return to an earlier topic within the retained window, but cannot semantically resolve all pronouns or recover arbitrarily old chats. Durable records cover explicitly stated longer-lived information, not a complete chat archive.

### Language and formatting

Language detection ignores fenced/inline code and URLs. Two Russian words are not outvoted by long English library names. Very short neutral/ambiguous messages such as `...` inherit the current author's prior language in the channel; they do not inherit another participant's private history. Longer clear English switches normally. Transliteration and mixed-language ambiguity remain imperfect.

The technical/detailed output path now preserves fenced code, underscores, indentation and paragraph structure. The previous cleaner deleted entire fenced blocks and flattened code into prose. Mentions remain neutralised; prose URLs retain the existing filtering, while URLs inside code remain code. Chat output keeps its compact cleaner. Missing final punctuation alone is no longer treated as evidence of a truncated generation. Actual `done_reason=length` still gets bounded handling; an incomplete code block is not displayed as if complete.

This does not add a code execution tool. Returned code is untrusted model output and is never executed automatically.

### Gradual memory without a second model extracting imagined facts

Existing PR13 SQLite/FTS5 memory, ID-based view/correct/delete, revision chains and owner scope remain. Extended conservative capture of **user-stated** projects, interests, plans, tasks, decisions and explicitly deferred topics in RU/EN, in addition to the explicit `remember` command in either language. It reads only the current user's own text, not generated answers. For example:

- `I am working on the Signal project, doing the import`
- `I am interested in astronomy`
- `I need to finish the import`
- `let us come back to choosing the city later`

Named first-person project declarations get a stable per-user project key. A later declaration about the same named project supersedes the earlier one. Names use a per-user profile key. Exact duplicate content touches the existing record. Explicit structured `type name: value` remains the most reliable keyed update; arbitrary paraphrase deduplication or contradiction resolution is not claimed. Multiword/unusual names can need explicit structured records or correction by ID. The app does not extract memories from model output or infer unstated personal details. Conservative first-person capture is not a semantic parser: it can still mistake a joking first-person declaration for a serious one. Records remain attributed user statements, not independently established personal facts; ID-based correction/deletion remains important.

Relevant private retrieval now applies to casual chat and opinions as well as questions: previously the casual route disabled memory altogether. It is still query-dependent, owner-scoped, and capped by `MEMORY_RECALL_LIMIT`, not dumped into every prompt. Records at least 30 days old carry an age note rather than silently being asserted as current. Age is not proof a preference expired; no automatic deletion based on age was added. No semantic summarizer claims to know when an open topic is resolved.

Public user statements may remain in shared channel history because they were spoken publicly; **private retrieved memory and replies derived from it do not enter another author's prompt**. PR13 provenance propagation, correction/deletion controls, actual revision/FTS/audit deletion and in-flight invalidation are preserved. Deletion cannot retract Discord messages, backups or another participant's public quotations.

## Performance and resource accounting

No new model, process, worker pool, dependency or cloud service. One active generation per ReplyEngine, two waiting requests maximum, 30-second queue expiry, same lease/unload protection. Other Discord commands and explicit memory controls do not wait for that inference slot.

A corrective retry now shares the first generation's timeout budget instead of gaining a second full timeout. At most two generation attempts, no critic pass. Existing Ollama `think:false`, output-token caps, automatic <=4 threads / explicit <=8 threads, cooldowns and backoff remain. Context defaults to 4096 and is **not raised by topic**. Technical replies have room for code within the existing Discord length ceiling; this does not raise their configured token budget merely because they contain code.

Measured here: core string size above; deterministic suite execution. Not measured here: production Node/Ollama RSS, CPU utilisation, tokens/s, TTFT or wall latency on Windows. No trustworthy new total-RAM estimate can substitute for those measurements. Qwen weights/KV/runtime dominate inference memory; retaining 32 text messages per active channel adds bounded text per channel, but the number of active channels and actual message lengths determine total bot memory. SQLite retains superseded history until deletion; its disk usage is not a fixed-size ring buffer. FTS still uses ordinary local SQLite, not a heavy embedding index.

The history cap is character-based, **not token-perfect 4K fitting**. Long user messages, code and optional sources still compete for context. More useful selected history can cost more prefill than a two-turn transcript even though the fixed core is about half as long. No speedup is promised.

## Verification and evidence boundary

The existing Windows fixtures and regression tests continue to cover observed `UNKNOWN` reactions, joke endings, language mismatch, fabricated quotation/biography checks, dot-safe technical output, and the real Discord message-to-reply path. These remain transport/application tests using prior evidence, not a fresh Qwen run.

New fixed-transport dialogue tests cover greeting/reaction context, neutral language continuation, mixed RU/English technical language, an eight-turn topic-switch/return conversation, old assistant replies, complete-pair budgets, live follow-up admission, automatic project updates, owner isolation, opinion acceptance, repeated acknowledgments, and code preservation. They deliberately describe themselves as orchestration tests, not model intelligence scores. Existing SQLite reopen, deletion-during-generation, queue and privacy tests remain.

Live preflight in this sandbox: `GET http://127.0.0.1:11434/api/tags` failed with connection refused. **No real Qwen3.5 4B answer, Ollama 0.40.18 compatibility run, new humor/disagreement transcript, hallucination rate or i5 resource benchmark was obtained.** No substitute model or simulated live report was used. The user's main qualitative success criteria cannot honestly be certified by passing these tests.

Remaining Qwen limitations include hallucination, weak subtle-reference resolution, inconsistent sarcasm and factual calibration, language drift, and failure on long/multistep reasoning. The reduced core and corrected orchestration remove application obstacles; they do not upgrade the model's weights or provide independent fact-checking. Existing scoped factual constraints/checks remain limited heuristics, not a universal truth engine.

### Validation result

Final local suite: **593/593 passed** on Node 24.15.0 and Node 26.13.1. `npm run check` and `git diff --check` passed; `npm audit --omit=dev` reported **0 vulnerabilities**. The PR's GitHub CI checks run the same suite on both supported Node lines. These counts are regression coverage, not a conversation-quality rating.
