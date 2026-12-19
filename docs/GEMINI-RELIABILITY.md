# Gemini reliability: 503, 499 and bounded retries

This page records what the cloud path did, what it does now, and what could not
be proven without a live key. It is deliberately narrow: provider transport,
cancellation and retry accounting. Routing, prompts, AEGIS and the personality
layer are unchanged by it.

## The evidence

The cloud transport has to distinguish provider overload from a client-side
disconnect. The failure classes this document covers are HTTP 503
(`ServiceUnavailable`) and HTTP 499 (`Client Closed Request`). A 503 can be a
transient provider failure; a 499 usually means the requesting client closed
the connection before the response completed. The implementation records these
as different outcomes so retry logic does not turn a caller cancellation into
another provider request.

The historical examples that motivated this work are not published as private
account-usage statistics. The reproducible evidence in this repository is the
test suite: fake HTTP responses, loopback transport tests, injected clocks and
assertions over the resulting diagnostics.

## Root causes

**1. 503 was retried twice, blind and fast.** The old loop allowed two attempts,
waited a fixed `400 ms × attempt` (capped at 2 s), added no jitter and treated
`Retry-After` as a suggestion to be clipped at 2 s. Two attempts, 400 ms apart,
is exactly the shape that turns a provider hiccup into a second failed request:
Google's own guidance for 503 is seconds of backoff, not hundreds of
milliseconds. Nothing serialised the calls either, so several channels asking a
knowledge question in the same minute produced simultaneous requests, each
retrying on its own schedule.

**2. There was no concurrency or pacing limit at all.** Every routed turn called
`fetch` immediately. The bot's own queue is per-channel; it never bounded the
number of cloud requests in flight.

**3. 499 had no meaning in the code.** `classifyStatus()` mapped it into the
generic HTTP bucket, so a request that *we* abandoned was reported as a provider
failure. The abort path itself was thin: `AbortController` existed for the local
model, and the cloud request took a `signal` only through the agent context, with
no distinction between "the caller cancelled" and "our timer fired", and no
record of how long the aborted request had been running.

**4. The timeout was not a budget.** `GEMINI_TIMEOUT_MS` (default 30 000,
minimum 2 000) applied per attempt, with no account of the time already spent
retrying, so an answer could in principle burn several timeouts inside one
Discord turn whose own budget (`AI_TIMEOUT_MS`, default 90 000) was already
partly used.

## What changed

One call now has one budget, and the transport enforces all of it:

| Behaviour | Before | Now |
| --- | --- | --- |
| Attempts | 2 | 4 (`GEMINI_MAX_ATTEMPTS`, 1–5) |
| Wait between attempts | fixed 400 ms × n, cap 2 s | exponential 500 → 1 000 → 2 000 ms, ±25 % jitter, cap 8 000 ms |
| Total wait | unbounded per attempt | `GEMINI_RETRY_BUDGET_MS` (15 000) |
| `Retry-After` | clipped to 2 s | honoured as sent (seconds or HTTP date), clipped to the same ceiling |
| Timeout | per attempt | whole call, retries included |
| Concurrency | none | `GEMINI_MAX_CONCURRENT` (2) with a bounded queue |
| Pacing | none | `GEMINI_MIN_INTERVAL_MS` (250) between request starts |
| 499 | generic HTTP error | `GEMINI_CLIENT_CLOSED`, counted as an abort, never retried |
| Cancellation | retried like a failure in some paths | `GEMINI_CANCELLED`, `abortReason: 'caller'`, never retried |
| Diagnostics | status and elapsed | status, elapsed, attempt number, abort reason, retry wait |

A retry re-sends the request body that was built once. The prompt is not
rebuilt, re-analysed or re-guarded, and the engine turns one attempt chain into
at most one reply, so a retry cannot duplicate a Discord message or change the
question.

### Which failures are transient

Retried: plain 429, any 5xx including `503 ServiceUnavailable`, a dropped
connection. Not retried: 400/401/403/404, an exhausted quota (waiting does not
restore a spent budget), 499, our own timeout, a caller cancellation, a policy
block, an oversized payload. The full table lives in
[HYBRID-AI.md](HYBRID-AI.md#failure-taxonomy).

### Cancellation, in four different senses

The distinction matters because only one of them is a bug:

| Situation | Signal | Code |
| --- | --- | --- |
| The caller aborted (`AbortSignal`) | `abortReason: 'caller'` | `GEMINI_CANCELLED` |
| Our timer expired | `abortReason: 'timeout'` | `GEMINI_TIMEOUT` |
| The provider saw the connection close | HTTP 499 | `GEMINI_CLIENT_CLOSED` |
| The provider cancelled a generation itself | body with no candidates, or `finishReason` | `GEMINI_NO_CANDIDATES` / `GEMINI_RESPONSE_BLOCKED` |

`stats.aborted` counts the first and third, `stats.timeouts` the second, so the
two are never conflated. `lastAbort` records the reason, attempt, elapsed
milliseconds, configured timeout and request path — never the prompt, the answer
or the key.

A 499 is the provider's view of *our* disconnect: a Discord turn that expired, a
shutdown, or the 30-second budget running out while Google was still generating.
The last one is the plausible explanation for a 62-request project, because it
would show up as 499 rather than 503 whenever the model was thinking longer than
the budget. What the code can do about it is bounded and honest: stop retrying,
report the abort, and leave the timeout configurable rather than silently
enlarging it. Enlarging `GEMINI_TIMEOUT_MS` is the owner's call — the default was
not changed here.

## What could not be verified

- Whether Google returned `Retry-After` on those 503s. The header is parsed and
  honoured now, but no live key exists in this environment, so the historical
  responses are not inspectable. If the header was absent, the ladder above is
  what runs.
- Whether the 499s line up with the 30-second budget in the owner's log. AI
  Studio does not show per-request durations next to the status column, and the
  bot's own logs before this change did not record elapsed time for aborted
  requests — which is precisely why they do now.
- Live provider latency, throughput and error rates. All tests use synthetic
  HTTP servers and injected clocks; none of them is a live measurement and none
  is presented as one.

## Google data handling and eligibility

This client sends a request to Google's Gemini API; it does not send a
`store: false` parameter, and stateless request construction is not a promise
that Google retains no data. Under Google's Additional Terms effective
23 March 2026:

- Unpaid Services, including unpaid Gemini API quota, may use submitted prompts
  and responses to improve Google products; human reviewers may read, annotate
  and process them. Google explicitly says not to submit sensitive, confidential
  or personal information to Unpaid Services.
- For Paid Services, prompts and responses are not used to improve Google
  products, but Google may log them for a limited period for safety, abuse
  prevention and legal or regulatory requirements. Gemini API access is
  classified as Paid only when the Cloud Project has an active billing account.
- API users must be at least 18. API clients must not be directed to or likely
  to be accessed by under-18s. The terms describe the API as intended for
  professional or business development, not consumer use. API clients offered
  in the EEA, Switzerland or UK must use Paid Services.

The operator is responsible for checking the current terms, available region
and actual billing state before enabling the cloud provider. The application
does not infer whether a key is on an unpaid or paid tier and does not enforce
the age/region requirements.

Primary source: [Gemini API Additional Terms of Service](https://ai.google.dev/gemini-api/terms).

## Tests

`tests/gemini-reliability.test.js` (19 tests) covers 503 followed by success,
repeated 503 exhaustion, `Retry-After` in both forms, 499, timeout abort,
deliberate cancellation, concurrent calls and queue overflow, pacing, retry
budget accounting and diagnostics shape. `tests/gemini-provider.test.js` (36
tests) covers the response taxonomy against the same fake transport.
`tests/hybrid-routing.test.js` adds the engine-level guarantee that a cancelled
cloud answer falls back to the local model, is named as local, and is diagnosed
as a stop rather than an outage.

Two of the 503 tests build a real loopback HTTP server and let the client talk to
it, so the status-code path is exercised over a socket, not only through a mock.
No test contains a real API key; keys are clearly synthetic strings and the
tests assert that they never appear in diagnostics.

Run them with `npm test` (the full suite), or
`node --test tests/gemini-reliability.test.js` for this file alone.
