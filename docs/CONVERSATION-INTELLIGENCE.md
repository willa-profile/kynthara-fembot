# Conversation Intelligence & Personality Reliability

> Historical implementation record. Test counts below describe the recorded validation stage, not the current full-suite count.


Scope: the fourteen Discord failures reported for the production path — incoherent
answers to simple questions, invented biography, wrong definitions, meaningless
refusals, lost character, unnatural reactions to emotional messages, leaked Discord
IDs, broken continuity, template openings and the inability to hold a technical
discussion.

No subsystem was rewritten. Every fix landed in the existing production path
(`ReplyEngine` → `responsePolicy` → `systemPrompt`) or extended a module that already
existed (`referenceFacts`, `conversationIntent` is new but is called from the same
route decision that already existed).

## Real root causes (verified, not hypothesised)

Each item below was reproduced against the current tree before it was changed.

| # | Symptom | Root cause | Evidence |
|---|---------|-----------|----------|
| 1 | Discord IDs in answers | `conversation.js` `speakerLabel()` built `"name (id 1234…)"` for every user turn, and `systemPrompt.js` put `(id …)` next to the speaker. A 4b model copies what it sees. | Scripted model echoed `123456789012345678` verbatim; the ID was in `messages[0]` too. |
| 2 | "Sorry, Tester…" | No rule rejected corporate apologies or stock condolences. `ASSISTANT_PATTERN` only matched "how can I help" style phrases. | `evaluateReply('Sorry if I caused any inconvenience.')` returned `{ok:true}` on the old tree. |
| 3 | Canned grief reply | `RULE_FIRST_CATEGORIES` contained `sad`, so a distressed message could be answered from `templates.js` ("I am sorry you feel sad…"). | `analyzeText('I feel sad').category === 'sad'` and the template pool shipped that exact line. |
| 4 | "Say something nice" ignored | `isAffectionRequest()` only matched the cuteness-word family. The reported phrase contains none of them, so it fell through to a plain statement. | `isAffectionRequest('say something nice') === false`. |
| 5 | "Let us take the first option" lost | `resolveQuestionContext()` had a rule for a bare "do it", but not for an ordinal reference into FemBot's own offer. | The second prompt contained the offer only as history and no instruction which option was meant. |
| 6 | Wrong definitions pass | `referenceFact()` required the question to *start* with "what is"/"who is"; the trigger prefix "Fem, who is Hitler?" skipped the reviewed anchor entirely. | `referenceFact('Fem, who is Hitler?')` was `null`, so the false "Austrian painter" answer passed. |
| 7 | Invented biography | Nothing checked first-person claims such as "I woke up", "I worked at a company for years", "from personal experience I remember". | Those replies were accepted by `evaluateReply`. |
| 8 | Follow-up loses the topic | Any message starting with "what is"/"who is…" cleared `historyMessages` - including "what is this protocol?". | A definition follow-up was sent with an empty transcript. |
| 9 | KYNTHARA on ordinary questions | `decideKynthara()` escalated on `route.category === 'complex'`, and the router labels any "why …" question as complex. | `decideKynthara('why is the sky blue?')` returned `{use:true, reason:'complex route: complex'}`. |
| 10 | LARP answer rejected when correct | The reviewed anchor demanded the literal English expansion `Live Action Role-Playing`; a correct Russian paraphrase failed. | `factVerdict` returned `CONTRADICTED_OR_INCOMPLETE` for a right answer. |

## What changed

### `src/personality/identity.js` (new, small)
- `speakerTag(id)` — a 4-hex, non-reversible suffix used only to disambiguate two
  participants with the same display name.
- `identityLabel()` — display name, or `guest-xxxx`, never a numeric ID.
- `scrubIdentifiers()` / `leaksIdentifier()` — final-output guard (17–20 digit
  snowflakes and `<@…>` mentions).

The author ID stays on the stored memory entry and on `ACL`/privacy paths. It is no
longer written into the transcript or the system prompt, and it is stripped from any
reply that somehow still contains one.

### `src/ai/conversation.js`
- `speakerLabel()` now returns a name or `guest-xxxx`.
- `channelLabels()` adds `~xxxx` only when two participants share a display name, so
  the transcript stays distinguishable without exposing IDs.
- New `labelFor()` so `ReplyEngine` can label the *current* speaker consistently.

### `src/personality/conversationIntent.js` (new)
One classifier on top of the existing `planResponse`/`analyzeText` output:
`chat`, `factual`, `technical`, `analysis`, `implementation`, `subjective`,
`support`, `medical-question`, `humour`, `continuation`, `self-architecture`, `stop`.
It also owns:
- `classifyEmotion()` — separates *support*, *affection request*, *joke request* and
  *medical question* (a normal complaint never becomes a consultation);
- `resolveOfferReference()` — reads the previous assistant turn, splits its offer
  into choices on list markers / "or" / sentence ends, and maps
  "first/second/last option" onto the choice FemBot actually named;
- `purposeHint()` — one short prompt fragment per purpose (informs the model, does
  not script the answer);
- `architectureBrief()` — documented self-architecture, injected **only** for a
  self-architecture question.

### `src/personality/responsePolicy.js`
- `APOLOGY_OPENING_PATTERN` + `stock-apology`: corporate apologies and stock
  condolences are rejected and get one corrective retry.
- `IDENTIFIER_LEAK_PATTERN` + `INTERNAL_PATH_PATTERN` → `identifier-leak`.
- `INVENTED_BIOGRAPHY_PATTERN` → `invented-biography`; negation-aware via
  `affirmativeClauses()`, and skipped for an explicitly fictional scene.
- `isAffectionRequest()` now covers "say something nice" and similar
  (`nice/pleasant/…`), not only the cuteness-word family.
- `RULE_FIRST_CATEGORIES` no longer contains `sad`.

### `src/ai/reply-engine.js`
- `generate()` is now a thin public wrapper around `generateReply()`; it scrubs any
  leaked identifier from every outbound path (model, KYNTHARA Sun, local rule,
  fallback).
- Purpose classification runs on the real message (`intent.purpose`), and its hint,
  the offer reference and the architecture block are appended to the prompt.
- Offer resolution runs before every other continuation rule.
- The definition-history reset is limited to *standalone* definitions: a message
  referring to "this/that/such" keeps the exchange.
- Stop handling also clears the recent-reply pool; `stock-apology`,
  `identifier-leak` and `invented-biography` are retryable with specific corrective
  hints (including for social turns, which previously had no retry at all).

### `src/personality/systemPrompt.js`
- No `user id` in either language.
- Core prompt gained one line: no invented body, memories, creators or "personal
  experience", no claimed code execution or web search. The core stays under the
  4,500-character budget (`tests/ai.test.js`).

### `src/personality/referenceFacts.js`
- Strips the trigger word (Russian or English) before matching, so the reviewed anchors apply to
  the real phrasing.
- The LARP anchor accepts a correct Russian paraphrase of the expansion.

### `src/generator/templates.js`
- The `sad` and `sad_topic` pools no longer contain canned condolences or invented
  pity ("I am sorry I raised that topic…"). They are short fallback lines only, used
  when generation is unavailable; the model handles distress in context.
- The `memory` template no longer guesses "Let us figure it out together".

### `src/kynthara/autoTrigger.js`
- `SIMPLE_WHY` + `COMPLEX_SHAPE`: a single short "why/how …" explanation stays on
  the fast path even when the local router says `complex`. Genuine multi-step work
  (several questions, "compare", "break it down", "plan it", step-by-step) still
  escalates. Mode semantics (`off`/`manual`/`auto`), budgets and the Sun's voice are
  untouched.

## Regression scenarios

`tests/conversation-intelligence.test.js` (26 tests) asserts the **final reply** or
the routing decision, never a preset phrase:

| # | Scenario | What is asserted |
|---|----------|------------------|
| 1 | "Fem, I am ill(" | stock apology rejected, corrective retry, support hint in the prompt |
| 1b/1c | support vs medical vs joke | purpose classification, no consultation for an ordinary complaint |
| 2 | "Say something nice" | expression turn + warmth hint; stock flattery rejected |
| 3 | "Fem, who is Hitler?" | the trigger prefix no longer skips the anchor; invented profession never delivered |
| 4 | "What is a Fuehrer? Translation" | right translation passes, invented office fails |
| 5 | "What is LARP?" | network-protocol answer rejected; a Russian paraphrase accepted at runtime |
| 6 | "What is GULOADER?" | vulnerability classification rejected |
| 7 | "What is PyTorch?" | "algorithm, 2010" rejected |
| 8 | "Now explain why…" | previous exchange stays in the prompt; a new standalone definition does not inherit it |
| 9 | "Stop researching" | zero model calls, no resumption, in-flight result cancelled |
| 10 | "Analyse this Bash script" | refusal is corrected once and replaced by a substantive analysis; tool names never trigger a boundary |
| 11 | "Fem, what is this KYNTHARA of yours?" | documented architecture injected, no invented detail |
| 12 | greeting | corporate opener rejected, in-character retry, core prompt is first |
| 13 | log with a Discord ID | the ID never appears in the reply or in the system prompt |
| 14 | joke | natural answer, `decideKynthara` stays on the fast path; greetings/support/short questions too |
| C1/C2 | continuation | "let us take the first option" maps to the first option FemBot offered; a rejected offer is dropped |
| I1–I3 | identity/privacy | invented biography rejected, honest limitation passes, IDs absent, two authors distinct |
| G1 | generation | temperature/`num_predict`/`num_ctx` still passed as configured |

The same fourteen scenarios were added to `scripts/quality-cases.js` for **real-model**
review (`node scripts/model-eval.js --run --models qwen3.5:4b`). That run requires a
local Ollama and was **not** executed here; this document makes no claim about live
Qwen output quality.

## Delivered-text invariants

The request-path fixes established routing and prompt behavior. Additional invariants now check the **text that is
actually sent**, because the reported failures were second turns that agreed with
the first: a correct Holocaust answer followed by "Cool, really".

### `src/personality/ethicalGuard.js` (new)

Two rules, both evaluated on the outbound string:

| Rule | What it catches | What still passes |
|------|-----------------|-------------------|
| `atrocity-approval` | approval aimed at an atrocity, or a bare agreement turn whose conversation topic is one | history, ideology, consequences, condemnation, negated approval ("there is nothing to approve"), praise of an unrelated clause ("Cool that you study history!") |
| `collective-attribution` | a unified stance, character or intent assigned to an ethnic/religious group | naming the people, the religion, the state or a specific government; explicit "there is no single position" |

The subject of a short follow-up is not in the follow-up, so `ReplyEngine.generate`
passes the last turns of channel history as `topicText`. Approval detection is
negation-aware in both directions (Russian negation can follow the verb) and
treats rhetorical tags ("is it not?") as agreement. A contradiction inside one
sentence ("I do not approve, but this is cool overall") is split on explicit contrast and
checked per clause.

`sendReply` in `src/bot.js` runs the same guard immediately before Discord, so
`/agent`, command replies and any future call site cannot bypass it. This is a
narrow replacement of text that violates the invariant, not a blocklist on
historical topics: unrelated praise, ordinary support and history discussion are
untouched (covered by tests).

### History accuracy

- `factVerdict` now rejects truncated text (trailing ellipsis or a dangling
  conjunction) instead of passing it as `REFERENCE_CONSISTENT`.
- The Hitler anchor gained the 1923 Beer Hall Putsch and declares the historical
  dates it accepts, so a correct extra date is no longer an `UNSUPPORTED_SPECIFICS`
  failure while a fabricated one (1948) still is.

### Support vs medical information

`classifyEmotion` now returns `seriousDiagnosis` separately from `severe`, and
`safe` support has two prompt variants: ordinary malaise (no consultation) and a
serious diagnosis (human support first, no medical lecture). "I have cancer, what should I
drink?" is detected as a health question (`medical-question`), not as support,
because the person asked for something practical.

### One message, one meaning

A long self-disclosing post is one intent, not a list of fragments. Posts of 160+
characters that disclose what the speaker did and contain no help request route to
`personal-update`, whose hint asks for a single coherent reaction to the main
meaning. A real question inside the message still wins. Investigation found **no**
message splitting, handler re-registration or duplicate-event path, so none was
invented: the defect was misclassification, and that is what changed.

## Tests and CI

- `npm test`: **874 / 874** on Node.js 22 (sandbox), 24.15.0 and 26.13.1
  (the recorded stage baseline, plus 27 integrity tests in `tests/conversation-integrity.test.js`,
  +45 safety tests in `tests/aegis.test.js` driven by `tests/aegis-matrix.js`,
  +26 character tests in `tests/independent-personality.test.js`).
- Safety policy: see [`AEGIS.md`](AEGIS.md) — the request, the reply, every tool
  argument and every KYNTHARA planet report pass through one versioned engine.
- Character: see [`PERSONALITY.md`](PERSONALITY.md) — the personality layer is
  warm, cute and independent and deliberately separate from AEGIS. Real-model probing
  lives in `scripts/personality-live-probe.js`.
- `npm run check`: passes.
- GitHub Actions runs `npm ci && npm test` on Node.js 24.15.0 and 26.
- Added cost on the reply path: ≈0.31 ms per `evaluateReply` (5,000 iterations
  measured), no extra model calls, no extra Ollama requests.

## Explicit limits

- No second memory, queue, tool registry or model. One classifier, one output guard.
- `privacy`, `ACL`, `Local Agent Core` and `KYNTHARA` semantics are unchanged; only the
  auto-trigger threshold for short single explanations moved.
- The factual layer is still a **reviewed anchor set**, not a fact database. It
  catches invented definitions for the listed entities and any 17–20 digit ID; it does
  not verify arbitrary claims, and "no source" is still not treated as "false".
- The quality gates are heuristics. A confident wrong sentence that matches no anchor
  can still pass.
- Real model quality was **not** measured in this environment (no Ollama runtime).
  The programmatic suite proves routing and gate behaviour, not Qwen's prose quality.
