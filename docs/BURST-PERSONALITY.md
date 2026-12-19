# Burst-aware personality and conversation integrity

Three behaviours, one theme: an answer belongs to the person who asked for it,
and a machine that is still working should say so instead of queueing in
silence.

> Historical implementation record. Measurements and test totals below refer
to the stage described here, not the current full-suite count.

Everything below was measured or reproduced during the implementation stage. Where a number comes from a local code-path measurement rather than a
real model, it says so.

---

## 1. Burst detection

`src/conversation/burst-guard.js` — detection only. It makes no decision about
the answer, touches no model, and mutates nothing outside its own table.

**Identity is compound:** `guildId:channelId:userId`. A channel-wide counter
would treat four different people talking in the same minute as one flooder, and
would then aim the irritation at whoever spoke last. Different guilds are also
separate, so the same person flooding two servers is two situations.

**Placement in the pipeline.** The guard observes a message after every filter
that decides "this is a human message addressed to FemBot" (not a bot, not a
system message, not a webhook, in a guild, `Default`/`Reply` type, in an allowed
channel, non-empty, carrying the trigger or a valid follow-up) and **before** the
per-user cooldown. That ordering is deliberate: most of a flood is made of
messages the cooldown drops silently, so counting only what survives the cooldown
would make the flood invisible. What is counted is still exactly "a human message
aimed at the bot".

**Rules, and where each one lives.**

| Rule | Implementation |
| --- | --- |
| Count only messages entering the pipeline | observation point above |
| Ignore the bot's own messages | `message.author.bot` filter runs first |
| Ignore system/status messages | `message.system`, `webhookId`, message type checks run first |
| Edits and redeliveries are not new messages | `MessageUpdate` is not handled at all; redeliveries are rejected by the guard's bounded `messageId` memory (an `inFlight` copy already existed in the handler) |
| Separate state per user, channel, guild | compound key, verified by three tests |
| Predictable expiry | rolling window per entry, `sweep()` drops entries whose newest event is older than the window |
| Bounded memory | `maxEntries` (2 000) with oldest-first eviction |
| Monotonic intervals | `process.hrtime.bigint()`, never `Date.now()` |
| Concurrent events | single-threaded, no `await` inside `observe`; interleaved calls are covered by tests |

Defaults: threshold 3 (so the **fourth** message in the window triggers), window
10 s, interrupt cooldown 20 s. Overridable with `BURST_THRESHOLD`,
`BURST_WINDOW_MS`, `BURST_INTERRUPT_COOLDOWN_MS`, and switchable off entirely
with `BURST_GUARD_ENABLED=false`.

---

## 2. The interrupt

`src/conversation/interruptComposer.js` builds one short line from
**independently chosen fragments**, not from a list of complete pre-written
answers:

- **address** — the person's own display name (sanitised, mention syntax removed)
- **situation** — chosen from the live state: an answer in flight, queue depth,
  or the message count and window
- **demand** — "slow down", "take a breath", …
- **barb** — the sarcastic aside
- **shape** — one of six sentence structures, so the same slots read differently

The state that goes into the text is real: the message count inside the window,
whether a generation is active, and how deep the queue is, both read from
`engine.getRuntimeStatus()` **only when an interrupt actually fires**.

Honest description: this is constrained template composition with grammatical
slots, not language-model generation, and the documentation says so rather than
claiming otherwise. Variety comes from slot choice, sentence shape, punctuation
and state words. Measured: 500 interrupts with different seeds produced 500
distinct lines; within one conversation the last five lines are remembered and a
repeat is re-rolled.

**What it may and may not do.** It addresses the offender by name and never the
channel; a test sweeps 60 variants for channel-wide complaints, threats, slurs
and insult words. The mild profanity pool is deliberately small, and
no pool contains a slur.

**Cost, measured on this machine (code path only, no network):**

| Step | Cost |
| --- | --- |
| `BurstGuard.observe` (distinct users) | 1.57 µs |
| `BurstGuard.observe` (one hot user) | 0.31 µs |
| `composeInterrupt` | 9.61 µs |
| **interrupt path total** | **~11 µs** |

For scale: one generation is seconds. The interrupt calls no model, no RAG, no
memory, no agent core, no KYNTHARA, and no AEGIS classification.

**Delivery** is a direct `channel.send` with `allowedMentions: {parse: []}`, not
awaited, so it cannot delay the handler and never joins the generation queue. A
failed send is logged and dropped; it can never take the answer down with it.

Memory under sustained abuse: 200 000 messages from 5 000 users across 40
channels held the table at its 2 000-entry cap with ~1 MB of heap.

---

## 3. Queue and generation integrity

The interrupt is **additive**. The flooding message still goes through the
existing path, so nothing is silently discarded to make the queue look healthy:

- the existing per-user and per-channel cooldowns still apply;
- the single-generation gate with a 2-deep queue and 30 s admission timeout is
  untouched;
- cancellation and deadline semantics are untouched;
- the interrupt never enters the queue, so an interrupt cannot delay another
  user's answer.

Test evidence: four messages produce four `generate()` calls *and* one complaint;
the complaint is delivered while every generation is still blocked on a pending
promise, proving the interrupt does not wait for a generation.

One user flooding cannot starve others indefinitely: the per-user cooldown, the
per-user dedupe entry and the 2-deep queue already bound how much of the machine
one person can hold, and the interrupt gives the channel immediate feedback
instead of silence.

---

## 4. Identity attribution — the `Mr. teacup:` defect

**Reproduced.** With `Mr. teacup` in the channel history, a mock model answering
a question from the test user with `Mr. teacup: <answer>` delivered exactly that to the
user. No user id leaked, but another participant's name was printed as a prefix on
someone else's answer — a reader could believe the wrong person said it.

**Root cause, and it is not a shared variable.** The engine already passed
`authorId`/`authorName` per request into `generate()`; there is no engine-wide
current-user field and no last-author global. The transcript is formatted as
`<speaker>: <text>`, so a small model sometimes *continues the transcript* and
emits a speaker label itself. The stripper (`TRANSCRIPT_LABEL`) only knew a fixed
list of generic words — `FemBot`, `User`, `Assistant`, … — and the transcript
actually labels people with **their display names**. So the label survived
cleaning whenever it was a real participant's name.

**Fix (structural).** The stripper now receives the participant labels of *that
conversation* — the current author plus the names present in the channel's
in-memory window, bounded to 16, computed per request — and strips any of them,
with or without the `FemBot → Name:` form. A name that is not in this
conversation is content and stays (a sentence such as `Result: everything works` is untouched).

**Verified:** two users, interleaved generations, each answer carries its own
name and neither contains the other's; the reported prefix no longer reaches
Discord.

---

## 5. Repetition — the parrot defect

**Reproduced.** `He is training` → `He is training, Tester.` and
`No wait, he is not developing` → `He is not developing, Tester.` were both delivered.

**Root cause.** `looksLikeEcho` compared the answer with the question and
required equality, or the answer to be a *substring* of the question covering at
least 70 % of it. Both reported cases make the answer **longer** than the input —
a trailing vocative and a full stop — so neither branch matched, and the copy
went out as if it were an answer.

**Fix.** Before comparison, the echo check now removes what a continuing model
attaches: a leading `Name:` label and a trailing vocative (at most two short
words right after a comma or dash, so `No wait, he is not developing` keeps its own
content). Two exceptions, both narrow and both tested:

- an explicit reproduction request — "repeat", "quote", "translate",
  "summarize" in either language — makes a copy the *requested*
  answer, so the rule does not apply;
- a greeting answered with a greeting is conversation, not parroting, and the
  exception only applies when the question was social too.

A rejected reply still goes through the existing single corrective retry
(`echo` was already in the retryable list, with the hint "add a new relevant
reaction, not a copy of the user or of your earlier joke"), so retry counts stay
bounded at 2 model calls and there is no new static fallback text.

**Verified:** the two reported pairs are now rejected; an actual answer
(`Yes, he is training - but slowly`), a disagreement, a greeting, a translation
request and a technical explanation are all still delivered unchanged.

---

## 6. Tests

`tests/burst-personality-integrity.test.js` — 27 cases:

- **Burst detection (9):** four messages trigger, three do not; one complaint per
  cooldown across nine messages; per-user, per-channel and per-guild isolation;
  four people talking do not trigger anyone; redeliveries do not inflate; the
  window rolls; sweep empties stale entries; the table stays bounded; no author
  id means no attribution; the clock is monotonic.
- **Immediate response (6):** the complaint is sent while generations are
  blocked; it costs no model call; it names the right person and uses live state;
  variants differ; a 60-sample sweep checks for threats, slurs and channel-wide
  complaints; name/markup sanitising, ru plural forms, and a display name that
  keeps its own spelling ("Mr. teacup" is never rewritten to "Mr. Teacup").
- **Request integrity (4):** two simultaneous users keep their identities;
  a foreign label never prefixes an answer; the stripper's rules; one user's
  burst state does not affect another's answer.
- **Conversational quality (5):** echo with a name is caught; real answers,
  disagreements, greetings, translations and summaries are not; a parroting model
  is not delivered; a proper answer is delivered untouched; a joke gets a
  reaction.

Full suite: **812 tests, 812 pass** (785 before this stage). `npm run check`
reports 106 modules with intact imports; `npm audit` 0.

---

## 7. Security verification

- No permission checks were touched; the interrupt can only reach a channel the
  bot already answers in.
- No cross-user state: burst entries are keyed by guild+channel+user, and the
  interrupt text is composed from that entry only.
- Bounded state, no timers, no unbounded collections (2 000 entries, 24 events
  and 24 ids per entry, 5 remembered lines per entry).
- The complaint cannot ping: the name is sanitised and `allowedMentions` is empty.
- AEGIS is untouched: the interrupt is not an answer and never bypasses the
  outbound guard; ordinary answers still pass through it unchanged.

---

## 8. Remaining limitations

1. **The interrupt does not stop the flood.** The triggered message still goes
   through the normal path; suppression is the cooldown's job, not the
   personality's. If the owner wants hard suppression after an interrupt, that is
   a separate decision with its own trade-off.
2. **Fragments are finite.** Composition varies by slot, shape and state, and
   repeats are re-rolled per conversation, but a very long-lived session can
   still see similar lines. The alternative — a model call per interrupt — is
   exactly what this feature exists to avoid.
3. **The echo rule is a heuristic.** It catches copies that differ only by a
   label, a vocative or case. A model that paraphrases the user's sentence badly
   enough to change the content words will still pass; only a model could judge
   that, and the retry hint is the cheaper nudge.
4. **The burst guard is in-memory.** A restart forgets counters; that is
   acceptable for a 10-second window and avoids a persistence dependency.
5. **Only the text path is covered.** Slash commands are bounded by their own
   per-user cooldowns, not by this guard.

## 9. What is not verified here

Real Ollama inference and a live Discord connection. The timings above measure
the code path, not a network round trip; the behaviour tests use an injected
model, not the real one.
