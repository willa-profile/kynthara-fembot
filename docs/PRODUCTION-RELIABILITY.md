# PR17 — Production Reliability & Runtime Diagnostics

Base: main `cca6dc724a9d1f9875047d7d695f130ff922f550` (PR16).
Target: Qwen3.5:4b, reported Ollama 0.40.18, i5-1235U / 16 GB / CPU-only.
No live access to that environment; this is application reliability work, not a measured speedup.

## Findings and implemented changes

1. **Default chat budget was below observed tail latency.** Earlier user measurements: median 37.693s, p95 62.338s, maximum 92.839s. The default is now **90000ms**, consistently in settings, ReplyEngine and OllamaClient. An existing explicit `AI_TIMEOUT_MS` still wins. This covers the historical p95 with margin, NOT the historical maximum or every new prompt. It does not slow a completed short request: there is no minimum wait. PR16's intent/detail/code token selection, context size and content rules are untouched.
2. **Startup preload bypassed admission.** `bot.js` starts warmUp asynchronously after startup. Previously warmUp could run `/api/generate` while the first chat ran independently. It now occupies the same slot as chat. It skips rather than queues behind an already active request. Failure releases the slot; there is no warmup retry loop. This is a real serialization fix, not another preload on every request. `/api/tags`, preload success and successful user-answer generation remain different states. Preload does not set lastGeneratedModel.
3. **Interrupted/invalid bodies were swallowed.** Response JSON failures previously returned null (except abort), collapsing a broken connection/malformed JSON into an empty answer or missing-model result. A successful HTTP response with bad JSON is now `OLLAMA_INVALID_RESPONSE`; an interrupted body/connection is `OLLAMA_CONNECTION`; abort is still `OLLAMA_TIMEOUT`. Non-JSON HTTP error pages retain their actual HTTP status. Model-list shape and chat content type are checked without coercing arbitrary objects into answers.
4. **Failure state could be stale.** A later unclassified generation failure now replaces an old reason, rather than reusing an earlier timeout. Empty/invalid answers are identified directly. Infrastructure failure takes priority over joke/absurdity fallbacks, so an unsuccessful call is not disguised as a canned social reply. No safety filter was added.
5. **No event deduplication with zero/expired cooldowns.** The existing text handler now tracks Discord message IDs, scoped to its cooldown instance, before its first async operation. Concurrent or completed duplicate events do not generate/send twice. The bounded cache stores IDs/state/time only (1000 entries, completed entries expire after 10min; oldest completed entry can be evicted sooner). In-flight entries are retained until completion. A different message ID is a new request, even with identical text. If all 1000 tracked entries are in flight, the incoming event gets a busy response rather than unbounded storage. Failed generation/delivery is not replayed automatically: the user can send a new message. This is process-local best-effort deduplication, not durable exactly-once delivery across restarts, multiple bot instances, TTL or capacity eviction.

## Queue and time budgets

Unchanged: **one active slot, two FIFO waiters, 30s wait per queued request**. A full or expired queue returns the existing busy reply; timed-out entries are removed and cannot execute later. Memory-control fast paths remain outside inference admission, preserving deletion/in-flight privacy semantics.

A 90s active request can cause waiters to expire after 30s. That is deliberate finite backpressure, not a hidden retry or a 270s backlog. This change does not enlarge queue depth or wait time just to match a longer active budget. Startup preload is also subject to admission; its existing client default is max(chat timeout, 120s). Requests during a slow cold preload may receive busy after 30s. Preload failure permits a later real request to start cold.

The chat deadline starts after admission, readiness and context preparation. Within it, load, server scheduling, prefill and decode share one HTTP budget. The existing quality repair still needs at least min(15s, half the configured budget), with a 1s minimum, and uses only the remaining deadline. HTTP/connection errors are not replayed. No model switching, endless retry or second heavy model.

Queue wait (<=30s), readiness HTTP (<=15s), context/source preparation, chat budget, bounded JS syntax checks and Discord delay/delivery are distinct costs. Therefore 90s is **not an end-to-end Discord SLA**. Optional knowledge tools and Discord network delivery retain their own bounds/behaviour. A cancelled client request may still consume server resources briefly; actual Ollama runner cancellation cannot be certified here.

## Runtime diagnostics and privacy

Existing logger, no new service, database, command or configuration requirement:

- `Ollama runtime {...}`: process-local numeric request sequence; admission (`admitted`, `queue-full`, `queue-timeout`); measured queueMs, readinessMs and totalMs; available flag (cached readiness), generated flag (this request passed application validation); final outcome; attempts array.
- Each attempt: measured **httpMs**, response-received or a fixed error category; numeric HTTP status / timeout budget if available. `response-received` alone does not mean a usable answer. A repair produces a second attempt, never an unbounded list.
- If returned by Ollama: numeric finite nonnegative **total_duration, load_duration, prompt_eval_duration, eval_duration, prompt_eval_count, eval_count**. Durations retain Ollama's **nanosecond** units; counts are tokens. Missing fields are omitted, not estimated or replaced with zero. These are server-reported metrics, not independent measurements of CPU or RAM. Client HTTP/queue/total clocks use monotonic performance.now() and milliseconds; concurrent server timing should not be added to client wall time.
- `Ollama warmup {...}`: measured whole preload path duration/outcome. No invented split for unavailable server phase timings.
- `Discord text runtime {...}`: measured accepted text-handler total through reply attempt, including configured delay and typing/generation; not confirmation that the user viewed the reply. Early ignored/duplicate/cooldown events are not logged as new generations. Engine fast-path memory controls are not logged with their text/data.

On aborted non-streaming responses, final Ollama timings are unavailable. Logs say timeout, not “model loading took N seconds”. Other categories distinguish HTTP error/status, connection failure, invalid response and allowlisted quality-rejection reasons. Readiness/model-missing and queue-busy states remain distinct. Connection failure uses the existing 30s cooldown; failed readiness/missing model uses the existing 60s cooldown. A fresh request after expiry rechecks and recovers; no background hammering.

The changed generation/warmup/readiness/Discord error paths do **not** serialize exceptions, server error bodies, URLs, message/user/channel IDs, prompts or memories. Arbitrary server errors may echo sensitive data, so their text is deliberately not included in production generation diagnostics. Only fixed categories and numeric metadata are retained. The new runtime records contain no .env values, tokens or content. Existing unrelated command/startup logging is not a new global log sanitizer. IDs used for event deduplication are in-memory only and never emitted by this feature.

## Preserved scope

No changes to the canonical system prompt, character, intent classifier, PR16 generation-budget expressions, history selection, private-memory owner filtering, schema, safety policy, installed five-model set or default qwen3.5:4b. No .env edits, model downloads, cloud AI calls, dependencies, new features/commands or general-purpose executor. Whole-code handling/attachment route and syntax-only verification remain.

## Verification and remaining limits

Tests exercise 90s defaults/explicit override; real local HTTP broken bodies and bad JSON; server metric allowlisting/missing fields; private-content canaries in logs; FIFO/full/expiry/removal and release; missing server/model cooldown recovery; HTTP/invalid/timeout recovery without replay; concurrent preload vs chat; duplicate Discord event IDs; unchanged memory deletion/isolation controls and existing coding/budget regressions. Fixed transport responses establish application invariants, not model quality.

Still unverified on the user's machine: actual load/prefill/decode times and metric availability in Ollama 0.40.18, cancellation propagation, RAM/CPU contention, tail latency under Windows, real gateway duplicate delivery, Discord attachment/permissions and natural response quality. No promise that 90s removes every timeout or that a busy queue can answer every message. Next stage is real Discord trials; PR17 remains open and must not be merged before user trials.

### Recorded local verification

Targeted AI/client/HTTP/queue/Discord/memory/startup/Windows/code/character tests: **120/120 on Node 24.15.0 and 120/120 on Node 26.13.1**. `npm run check` and `git diff --check` pass. Full repository validation is left to the existing GitHub Node24/26 CI, rather than another local benchmark/full-suite marathon. Local HTTP fault tests and mocked Discord payloads are not live Ollama/Discord production tests.
