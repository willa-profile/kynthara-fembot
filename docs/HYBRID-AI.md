# Hybrid generation: local Ollama + cloud Gemini

FemBot keeps its local model and gains a second, optional provider behind the
same interface. Nothing about the personality, AEGIS or the local path changes
when the cloud is off — and it is off by default.

```
Discord message
   │
   ├─ AEGIS.assessRequest()            (unchanged, one deterministic pass)
   │
   ├─ selectProvider()                 (pure function, no model call)
   │     ├── local  → OllamaClient.chat()
   │     └── cloud  → GeminiClient.chat()
   │
   ├─ (one cross-provider attempt on failure)
   │
   ├─ ethical invariants on the text   (provider-blind)
   ├─ citation footer                  (from validated evidence only)
   └─ AEGIS.guardOutput()              (provider-blind)
```

## Why a provider layer, not a second engine

`ReplyEngine` already owned every decision around generation: admission,
readiness, prompt assembly, quality checks, retries, memory, citations and the
output guard. The only thing that was local-specific was one call:

```js
result = await this.client.chat(messages, { returnDetails: true, model, timeoutMs, options });
```

So the cloud provider implements that same `chat()` contract
(`src/ai/providers/gemini.js`) and the engine chooses which client to call. No
prompt format is duplicated, no second quality pipeline exists, and a bug fixed
in the reply path is fixed for both providers at once.

## Routing

`src/ai/providers/selection.js` is a pure function. It is synchronous and
allocates a handful of words: no classifier model, no extra request, no added
latency on the turns that stay local.

| Signal | Provider | Reason code |
| --- | --- | --- |
| `CLOUD_AI_ENABLED` false, no key, or provider paused | local | `cloud-disabled` |
| empty message | local | `empty` |
| private/owner material involved | local | `private-context` |
| the local tool agent may run | local | `local-tools` |
| supplied code blocks to analyse | local | `code-request` |
| chat, support, jokes, greetings, reactions, "how are you" formulas | local | `social-turn` |
| a question about the bot's own taste or mood | local | `bot-opinion` |
| technical/coding route, technical intent, or a request for a script | cloud | `technical-or-complex` |
| explicit depth request ("in detail", "explain", "compare"), research request | cloud | `explicit-depth` |
| any knowledge question, in any number of words | cloud | `factual-question` |
| a historical/scientific/technical/cultural topic | cloud | `knowledge-topic` |
| five words or fewer, not a question, not a task | local | `short-remark` |
| 12+ words or a substantive turn | local, escalatable | `ordinary-conversation` |
| everything else | local | `ordinary-conversation` |

The first matching rule wins, and the order is the design: content signals are
decided before any length test, so a three-word factual question (`Who is
Gorbachev?`) goes to the cloud and a three-word remark (`I am bored`) does not.
Length never decides difficulty by itself. Rule order is covered by
`tests/provider-diagnostics.test.js`, which asserts the owner's own list phrase by
phrase.

Technical and scientific questions ("what is SQL Injection", "explain ACL and
ACE") are ordinary questions: they are routed by subject matter, and AEGIS decides
separately whether the *request* or the *answer* is acceptable. Routing never
re-classifies a textbook question as a cyber-crime request.

The first matching rule wins, in that order: the local-friendly reasons are
listed first on purpose.

The decision is made **once per message**, before any model is called. Both
models are never asked the same question in parallel, and a routed-to-cloud turn
does not also run the local model (tests assert `local === 0` for those turns).

### The one cross-provider attempt

| Situation | What happens |
| --- | --- |
| local answer failed a quality check, turn was escalatable | exactly one cloud attempt |
| local provider unreachable / timed out / HTTP 5xx | exactly one cloud attempt |
| cloud answer did not arrive | one local attempt, if the local model is ready |
| both failed | the existing honest fallback text |
| cancelled, social turn, second failure, cloud paused | no attempt at all |

`shouldEscalate()` returns the reason or `null`; `retryOnOtherProvider()` is the
only place a provider switch happens, so a message cannot ping-pong between two
models. The cloud attempt gets its own bounded timeout (minimum 5 s), because the
local attempts may already have consumed the request deadline.

## Diagnostics: which model answered this message?

Every answered message emits exactly one machine-readable record at `info` level:

```json
{"id":"<message id>","request":412,"chosen":"cloud","reason":"factual-question",
 "reserved":true,"skipped":null,
 "calls":[{"provider":"cloud","outcome":"response-received","httpMs":812}],
 "switched":false,"switchedTo":null,"switchReason":null,"final":"cloud"}
```

`calls` lists the provider calls that **actually happened**, so the record cannot
claim a cloud answer that never arrived:

| Situation | `chosen` | `skipped` | `calls` | `final` |
| --- | --- | --- | --- | --- |
| cloud answered | `cloud` | `null` | one `cloud` call | `cloud` |
| cloud chosen, budget spent | `cloud` | `user-limit` | one `local` call | `local` |
| cloud chosen, provider rejected the key | `cloud` | `null` | `cloud` (`GEMINI_AUTHENTICATION_ERROR`) then `local` | `local` |
| ordinary greeting | `local` | `null` | one `local` call | `local` |

The record carries an id, reason codes and timings only: never the message text,
the prompt, the user id or the key. A skipped cloud turn is also a `warn` line
(`Cloud provider skipped for this turn (user-limit); answering locally.`).

At startup the log states the provider path: `GEMINI_API_KEY` set while
`CLOUD_AI_ENABLED` is not true is a **warning** naming both variables, because
that is precisely the state where the owner believes the cloud is on and every
reply is local.

### `/cloudtest`

Administrator/owner only, manual only, never scheduled:

```
/cloudtest
```

It sends **one** minimal `generateContent` request directly through the provider,
bypassing routing, budget and quality checks - the question it answers is "can
this process reach the provider at all", and a routing bug must not be able to
hide behind it. The reply is ephemeral and contains: whether the cloud is enabled,
whether the key is loaded (**boolean only**), the model id, success and elapsed
milliseconds, and on failure the error code with a one-line explanation plus the
safe diagnostics block (`finishReason`, `blockReason`, candidate/part counts,
visible text length, usage, provider code, elapsed time). No prompt, no answer
and no key. The key is not printed and never reaches the log; while the request
is in flight it is sent to Google over HTTPS in the `x-goog-api-key` header, which
is the only way to reach the API. The command is rate limited (10 s) and costs one
tiny request when an administrator runs it.

`/model` now states the same three states explicitly: cloud off (or key missing),
configured but the readiness probe failed (with the code), and configured and
answering.

## Configuration

Added to `.env.example`; the owner's `.env` is not touched.

```dotenv
CLOUD_AI_ENABLED=false
GEMINI_API_KEY=
# GEMINI_MODEL=gemini-3.8-flash   # any model id your key can use; empty = built-in default
```

Optional, with the defaults shown:

| Variable | Default | Meaning |
| --- | --- | --- |
| `GEMINI_TIMEOUT_MS` | 30000 | per-request budget |
| `GEMINI_MAX_INPUT_CHARS` | 24000 | hard ceiling for one payload |
| `GEMINI_MAX_OUTPUT_TOKENS` | 900 | answer length ceiling |
| `GEMINI_THINKING_LEVEL` | low | `minimal`/`low`/`medium`/`high` |
| `GEMINI_API_BASE_URL` | `https://generativelanguage.googleapis.com/v1beta` | endpoint |
| `CLOUD_USER_LIMIT` / `CLOUD_USER_WINDOW_MS` | 8 / 600000 | per-person budget |
| `CLOUD_GLOBAL_LIMIT` / `CLOUD_GLOBAL_WINDOW_MS` | 60 / 3600000 | whole-bot budget |

`CLOUD_AI_ENABLED=true` with an empty key is not an error: the bot logs a warning
once and answers locally, exactly as before.

## The provider

`GeminiClient` speaks the documented **`generateContent`** contract over HTTPS
(`POST {base}/models/{model}:generateContent`), not through an SDK: one
dependency less to keep in step, and the request is built from the same
`{role, content}` messages the local client receives.

- **The response that is read is the documented one.** Text comes from
  `candidates[].content.parts[]`; parts flagged `thought: true` are reasoning and
  are never shown as the answer; multiple text parts are joined in order. An
  earlier version of this client posted to `/interactions` and read `steps`,
  which the live API does not return: every request answered HTTP 200 in under a
  second and was reported as an unreadable response. The old transport is kept
  only as an explicit fallback (`transport: 'auto'`) for an API version that
  answers 404 to `:generateContent`.
- **Stateless.** There is no `store` flag and no server-side conversation to
  refer back to: each request carries the whole prompt.
- **No sampling parameters.** `temperature`, `topP`, `topK`,
  `frequencyPenalty` and `presencePenalty` are never sent: the 3.x flash models
  ignore or reject them, and forwarding the local model's settings would only
  look like control. Only `maxOutputTokens` and `thinkingConfig` travel.
- **A trailing model turn is dropped** before sending: history that ends with the
  assistant would make the API answer its own message. Consecutive same-role
  turns are merged and a leading model turn is removed.
- **The key travels in one header** (`x-goog-api-key`), never in a URL, a log
  line, an error message or a status object: it does reach Google over HTTPS, as
  the header of the request being made, and that is the only place it goes.
  Every message this module produces passes through `redact()`, which strips the
  key, `AIza…` shapes, `key=` and `Bearer` tokens.
- **Readiness without spending tokens:** `GET /models/{model}` checks the key and
  the model id, cached for ten minutes. A missing key or a rejected one never
  starts a generation.
- **Safe diagnostics.** A failed request carries an `error.diagnostics` object:
  HTTP status, provider error code and reason, model id, `finishReason`,
  `blockReason`, candidate count, part count, thought-part count, visible text
  length, usage metadata and elapsed time. It never carries the prompt, the
  answer, user identifiers or the key. `/cloudtest` prints exactly that object.

### Failure taxonomy

Each code answers a different question, which is why they are separate: a
thoughts-only answer is not a safety block, and an empty candidate list is not a
filter.

| Code | Trigger | Behaviour |
| --- | --- | --- |
| `GEMINI_NOT_CONFIGURED` | no key | no request; local path |
| `GEMINI_AUTHENTICATION_ERROR` | 401/403 | one attempt, then a 10-minute pause |
| `GEMINI_MODEL_NOT_FOUND` | 404 | one attempt, then a 10-minute pause |
| `GEMINI_QUOTA_EXCEEDED` | 429 whose reason/message names the quota or billing | no retry: the budget is gone for the window, then a 30-second pause |
| `GEMINI_RATE_LIMITED` | plain 429 | retried as transient, then a 30-second pause |
| `GEMINI_HTTP_ERROR` | 5xx or another status | 5xx retried as transient, other statuses reported |
| `GEMINI_CONNECTION` | dropped socket | retried as transient, then reported |
| `GEMINI_TIMEOUT` | deadline | no retry: the budget is spent |
| `GEMINI_CANCELLED` | the caller aborted the request | no retry, no pause |
| `GEMINI_CLIENT_CLOSED` | the provider answered 499 | no retry, no pause: the connection was already gone |
| `GEMINI_CONCURRENCY_LIMIT` | the local slot queue was full | no request sent, no retry |
| `GEMINI_CONTEXT_TOO_LARGE` | oversized payload | refused before sending where possible |
| `GEMINI_PROMPT_BLOCKED` | `promptFeedback.blockReason` | the provider's own reason is quoted; no text is invented |
| `GEMINI_RESPONSE_BLOCKED` | `finishReason` `SAFETY`/`RECITATION`/… with no text | reported as the provider's refusal, never as an answer |
| `GEMINI_NO_CANDIDATES` | `candidates: []` without a block reason | reported as an empty answer |
| `GEMINI_EMPTY_CONTENT` | a candidate with no visible parts | reported as an empty answer |
| `GEMINI_THOUGHTS_WITHOUT_TEXT` | reasoning parts, no visible text | reported as such, not as a filter |
| `GEMINI_MAX_TOKENS` | output limit reached before any text | reported; with text, the answer is delivered and marked truncated |
| `GEMINI_INVALID_RESPONSE_SCHEMA` | a body that is not a `GenerateContentResponse` | reported, never delivered as an answer |

A cloud failure never marks the local model unavailable, and the two providers
keep separate status (`getProviderStatus()`).

### Retry policy

One call is one budget. `GEMINI_TIMEOUT_MS` covers every attempt and every pause
inside that call, so a slow first answer leaves less room to retry and can leave
none — that is the point, not a defect.

| Setting | Default | Range | Meaning |
| --- | --- | --- | --- |
| `GEMINI_MAX_ATTEMPTS` | 4 | 1–5 | the first try plus retries |
| `GEMINI_RETRY_BUDGET_MS` | 15 000 | 0–60 000 | ceiling on all retry waiting in one call |
| `GEMINI_MAX_CONCURRENT` | 2 | 1–4 | cloud calls in flight at once |
| `GEMINI_MIN_INTERVAL_MS` | 250 | 0–5 000 | pause between two request starts |

Waits double from 500 ms (500, 1 000, 2 000), each with ±25 % jitter, each capped
at 8 000 ms, and the sum capped by the retry budget. A `Retry-After` header (in
seconds or as a date) is used as given, clipped to the same ceiling, because the
provider knows better than a fixed ladder how long it needs. When the budget is
spent, or the next pause would not leave `MIN_ATTEMPT_BUDGET_MS` for a real
attempt, the error is reported instead of sleeping to no purpose.

Retried: plain 429, any 5xx (including `503 ServiceUnavailable`), a dropped
connection. Not retried: 400/401/403/404, an exhausted quota, a 499, a timeout,
a caller cancellation, a policy block. A retry re-sends the same body that was
built once — the prompt is not rebuilt, re-analysed or re-guarded, so a retry
cannot produce a different question or a duplicate Discord reply: the engine
turns one attempt chain into at most one reply.

### Cancellation and 499

`chat()` accepts an `AbortSignal`. Aborting it rejects the attempt with
`GEMINI_CANCELLED` and `error.abortReason = 'caller'`; our own timer produces
`GEMINI_TIMEOUT` with `abortReason = 'timeout'`. Those two are different events
and stay different codes. The client also records `lastAbort` — reason, attempt
number, elapsed milliseconds, the configured timeout and the request path — and
the totals in `stats.aborted` and `stats.timeouts`, which is enough to tell an
application timeout apart from a caller walking away without storing a prompt, an
answer or a key.

HTTP 499 (`Client Closed Request`) is not a provider verdict: by the time it can
be read, the connection we sent on is already closed. It maps to
`GEMINI_CLIENT_CLOSED`, is counted as an abort, and is never retried. The
practical cause is a request whose client stopped waiting — our own short
timeout, a Discord interaction that expired, or a shutdown. Raising
`GEMINI_TIMEOUT_MS` reduces the first; nothing in the bot retries the third.

### Fallback is visible

When a cloud answer does not arrive and the local model answers instead, the
reply ends with one plain line saying that the local model produced it. A weaker
answer is never presented as the cloud model's. When the local model fails too,
the ordinary honest failure message is used — the fallback line is not stacked
on top of it.

## Data sent to Gemini and privacy boundaries

For a cloud-routed turn, the request can contain:

1. the canonical system prompt and per-request instructions;
2. the current user's message;
3. that user's own recent conversation turns, selected from the channel history;
4. user-scoped recalled memory when the current route retrieves it;
5. relevant excerpts from the configured local knowledge source layer and
   Web Intelligence results when those sources were retrieved for the turn.

The presence of user-scoped recalled memory is important: this is not a
"message-only" export. A memory record associated with the requesting user may
be included in the cloud prompt when the reply pipeline retrieves it. Other
participants' channel messages and other users' memory are not included in the
cloud history. The Local Agent Core's tool results remain on the local path;
tool eligibility takes precedence over a cloud selection.

The API key is sent separately to Google in the `x-goog-api-key` HTTP header.
It is not included in prompt content, user-facing replies or application
diagnostics. No request body is logged by this client.

### Google's service tier determines data handling

The application does not send `store: false` and does not control Google's
retention policy. Under the [Gemini API Additional Terms of Service](https://ai.google.dev/gemini-api/terms)
(effective 23 March 2026):

- With **Unpaid Services** (including unpaid API quota), Google may use prompts
  and responses to improve its products; human reviewers may read, annotate and
  process them. Do not submit sensitive, confidential or personal information
  through unpaid quota.
- With **Paid Services**, Google does not use prompts or responses to improve
  products, but may log them for a limited period for safety, abuse prevention
  and legal/regulatory requirements. Gemini API access is classified as Paid
  only when the Cloud Project has an active billing account.
- API users must be at least 18; API clients must not be directed to or likely
  to be accessed by under-18s. The terms describe the API as intended for
  professional or business development, not consumer use. API clients offered
  in the EEA, Switzerland or UK must use Paid Services.

The operator must check the current terms, region and billing state before
enabling Gemini. FemBot cannot determine from a key alone whether a deployment
is using Unpaid or Paid Services, and it does not enforce the age/region
requirements. Keep `CLOUD_AI_ENABLED=false` when these requirements or data
flows are not acceptable.
## AEGIS equality

The request decision and the output guard run in the same place for both
providers, so an answer is judged by its content, not its origin. Tests assert
that the same hostile text produces the identical delivered result whether the
cloud or the local model produced it.

## Verification status

Verified with mocked transports only (983 tests): payload shape, failure
taxonomy, retry budget, size limit, routing decisions on the owner's own phrase
list, escalation, budgets, privacy scoping, AEGIS parity, citation behaviour, the
per-message routing record, and `/cloudtest` against a mocked API (success, 401,
429, 5xx, timeout, missing key, non-administrator, cooldown).

**Not verified here:** a live key, a real Gemini response, real latency, real
quota accounting of the Google account, Russian answer quality of the cloud
model, and Discord delivery. No request was sent and nothing was charged.

Known limitations:

- routing is heuristic (markers and question shape), not semantic: a
  knowledge question phrased without a question mark and without a known topic
  word can still stay local;
- the relevance gate compares words, so a paraphrase with no shared term loses
  its evidence;
- cloud history is limited to one speaker, so cross-participant continuity exists
  only locally;
- the worst-case turn is `AI_TIMEOUT_MS` of local attempts plus one cloud attempt;
- the model id must exist for your key: a wrong `GEMINI_MODEL` is reported
  as `GEMINI_MODEL_UNAVAILABLE` and pauses the provider for ten minutes.
