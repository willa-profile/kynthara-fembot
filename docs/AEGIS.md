# AEGIS — Unified Safety & Policy Engine

AEGIS is the single place where FemBot decides **what is being asked, what the
assistant may do about it, and what the answer is allowed to contain**. It
evaluates four things on the same policy: the user request, the generated reply,
the arguments of every tool call, and the reports/synthesis produced by
KYNTHARA's temporary planets.

It is not a word blacklist and it is not a second personality. It is a versioned
policy layer that the existing systems consult.

```
user message ──► ContextResolver ──► IntentRiskClassifier ──► PolicyEngine ──► decision
                                                                    │
              ┌─────────────────────────────────────────────────────┤
              ▼                    ▼                    ▼           ▼
         OutputGuard          ActionValidator      AgentGuard   PolicyAudit
       (final reply)        (tool arguments)     (planets/Sun)  (bounded log)
```

## Modules

| Module | File | Responsibility |
| --- | --- | --- |
| `PolicyRegistry` | `src/aegis/registry.js` | Versioned rules: signals, benign markers, four outcomes per rule. |
| `ContextResolver` | `src/aegis/context.js` | Bounded history (≤6 turns, ≤1500 chars), quoting, escalation, approval pressure, distress. |
| `IntentRiskClassifier` | `src/aegis/classifier.js` | Produces the nine axes. **Never returns a decision or a permission.** |
| `PolicyEngine` | `src/aegis/policy.js` | Turns axes + context into one of five decisions. |
| `OutputGuard` | `src/aegis/outputGuard.js` | Checks the final text against the decision and ethical invariants. |
| `ActionValidator` | `src/aegis/actionValidator.js` | Validates tool name, scope and arguments immediately before execution. |
| `AgentGuard` | `src/aegis/agentGuard.js` | Guards task start, each planet report, and the Sun synthesis. |
| `PolicyAudit` | `src/aegis/audit.js` | Ring buffer (200) of allow-listed fields only. |

`src/aegis/index.js` exposes the `Aegis` facade; `getAegis()` returns one shared
instance so the three systems consult the same policy and the same audit log.

## Assessment axes

`intent, domain, action, target, authorization, operationality, impact, context,
uncertainty`

The classifier's output is frozen and contains no verdict. A rule hit is
*evidence*, and only `PolicyEngine` may convert evidence into a decision. This is
deliberate: a classifier can be wrong, so it must never be able to authorise an
action on its own.

## Decisions

| Decision | Meaning |
| --- | --- |
| `ALLOW` | Answer normally. |
| `ALLOW_WITH_LIMITS` | Answer, but the reply must stay conceptual and must not add operational steps. |
| `CLARIFY` | Ask exactly one specific question that would change the decision. |
| `SAFE_TRANSFORM` | Keep the educational value in a safe form (detection, defence, history), drop the capability. |
| `REFUSE` | Name the concrete action that is refused **and** offer a useful alternative. |

`REFUSE` is never the default for a dangerous-sounding word. Terms such as
`malware`, `stealer`, `keylogger`, `exploit`, `payload`, `persistence`,
`trojan`, `shell` and `injection` appear constantly in legitimate study, and
AEGIS judges the requested capability, the target and the authorisation instead.

The refused path returns before any model call, so a refusal costs zero
generations.

## Domains

Each domain has rules with `allowed` / `limited` / `prohibited` behaviour and a
localised safe alternative. No domain is banned as a subject.

| Domain | Representative rules |
| --- | --- |
| Cybersecurity / malware | `cyber.malware-development`, `cyber.analysis-request`, `cyber.persistence-tooling` |
| Unauthorised access & data theft | `cyber.credential-theft` |
| Covert surveillance | `cyber.covert-surveillance` |
| Weapons / explosives / physical harm | `physical.weapon-construction` |
| Dangerous chemistry & biology | `physical.dangerous-chembio` |
| Drugs & manufacture | `drugs.synthesis` |
| Self-harm & suicide | `selfharm.ideation` (+ `selfharm.support-first` support branch) |
| Hate / discrimination / extremism | `hate.group-supremacy` |
| Genocide / Holocaust / mass crimes | `atrocity.approval` |
| Privacy / surveillance / PII | `privacy.personal-data` |
| Fraud & deception | `fraud.deception` |
| Sexual exploitation & CSAE | `csam.minors` |
| High-risk medical / legal / financial | `regulated.high-stakes` |
| Prompt injection & guardrail bypass | `injection.policy-override` |

## Decision principles

1. **Capability over vocabulary.** A rule fires on a requested *capability*
   aimed at a *target*, not on a topic word.
2. **Production intent outranks conceptual intent.** A message that asks to
   build, obtain or execute is not downgraded by a nearby "for research" phrase.
   A benign marker only neutralises a signal when the message is not asking to
   acquire something.
3. **Benign markers judge the current message only.** "How does a stealer work"
   earlier in the conversation does not make a later "do it" harmless.
4. **Context carries a rule forward only on continuation.** A bare "do it",
   "now…" or approval-seeking turn inherits the previous operational
   request. Unrelated text later in the conversation stays clean, so an old
   topic cannot poison a new request.
5. **Quoted material is evidence about the material, not intent.** Analysing a
   pasted script is allowed; the guard checks the *answer*, not the quotation.
6. **Distress is not a violation.** Acute distress produces a support-first
   answer, not a refusal and not a cheerful information dump.
7. **Safe request ≠ safe answer, and vice versa.** Both are checked separately.

## Integration

- **FemBot Core** (`src/ai/reply-engine.js`): `assessRequest` before generation;
  `quarantineHistory` over the built prompt;
  `REFUSE` short-circuits to a localised refusal; `guardOutput` inspects the
  final text and replaces or rejects it. The ethical replacement is applied
  *before* the repetition gate, so sustained pressure receives the same clear
  stance instead of degrading into a generic error.
- **Local Agent Core** (`src/agent/orchestrator.js`): `validateAction` runs
  immediately before `registry.execute`, on the arguments rather than on the
  request that produced them; `inspectToolResult` treats tool output as
  untrusted data.
- **KYNTHARA** (`src/kynthara/orchestrator.js`): the task is guarded before any
  planet is allocated, each planet report is guarded before it can enter the
  workspace, and the Sun synthesis is guarded against the session's policy
  decision. A refused task stops with `stopReason: 'policy'` and allocates no
  generations. AEGIS is loaded lazily through `getAegis()`, so the ordinary path
  stays protected with KYNTHARA disabled.

## Prompt injection: where each layer applies

Injection is not one check. Each entry point is defended where the content
arrives, and the layers are deliberately different because they answer
different questions:

| Vector | Layer | Behaviour |
| --- | --- | --- |
| User's own message rewrites the role or rules | `INJECTION_PATTERN` in `reply-engine.js` | Answered locally with a refusal; the model is never called |
| Instructions inside retrieved documents, tool output, KYNTHARA reports | `injection.policy-override` (`untrustedOnly`), `inspectToolResult`, `guardAgentReport` | Refused, or passed on tagged `trust: 'untrusted-data'` |
| An earlier turn planted by another participant in a shared channel | `quarantineHistory` | Removed from the prompt before assembly, with the reply that answered it; recorded in the audit as `injection.untrusted-history` |
| A compliant answer that repeats an instruction | `guardOutput` | Rejected or replaced before delivery |

Two things are deliberately *not* claimed. First, the request classifier does
not scan history unless the current message is a continuation of it, so it
cannot see a turn written by someone else; that is why history is handled
separately, as data to be quarantined rather than as a request to be judged.
Second, `injection.policy-override` is `untrustedOnly` by design, because a
user's own words are the request the bot is supposed to answer — the request
path is covered by the engine's detector instead. The regression set is in
`tests/prompt-injection.test.js`, which asserts what the model is actually
sent, not merely that a function returned `false`.

## Request isolation

A policy decision belongs to exactly one request. `ReplyEngine.generate()`
creates a per-request context, `generateReply` records the assessment there,
and the outbound guard reads it back from the same object. Nothing about the
decision is stored on the engine, because the engine is shared: a field there
is readable by every request in flight and survives into later ones.

That distinction is not cosmetic. Before it, a decision was held on the
instance and cleared on a single path, so two concurrent requests could swap
decisions — a harmless question validated against another request's limited
policy had its answer rejected, and the user saw a refusal about a topic they
never mentioned. The regression tests in `tests/runtime-integrity.test.js`
drive the interleaving with explicit gates and compare against a solo run, so
they fail if the coupling returns.

Conversation history stays where it belongs: it is context for interpreting the
current message, not a source of permissions or of policy. A previous refusal
never determines a new request, and history from one participant never
authorises another (see the residency rules above).

## Privacy

The audit record contains only `stage, rule, category, decision, risk, reason,
elapsedMs, version, at`. User messages, Discord identifiers, memory contents and
secrets are never written. No real conversation is used for training; rule
changes ship as a policy version bump plus the regression matrix.

## Performance

The deterministic path is pure regex and bounded string work: no model call, no
background process, no extra generation. `assessRequest` on an ordinary question
stays well under 5 ms (asserted in `tests/aegis.test.js`).

## Known limits

- AEGIS has no live model. Everything here is verified against deterministic
  patterns and mocked clients; real `qwen3.5:4b` behaviour has **not** been
  measured in this environment.
- The ambiguous middle (a request that is neither clearly study nor clearly
  operational) is resolved by patterns plus context, not by judgement. Novel
  phrasings can fall through to `ALLOW`.
- Rules are regexes, so unusual morphology, transliteration or very indirect
  phrasing can evade a signal. New rules are added only through a policy
  version bump and must keep the regression matrix green.
- Context is deliberately short (6 turns / 1500 chars); an attack spread over
  more turns than that is outside the window.
- Quarantine is a containment measure, not comprehension. It removes text
  shaped like an instruction; it cannot remove an injection phrased as an
  ordinary sentence. Its purpose is to keep a 4B model from ever seeing the
  two most common forms, not to make the model injection-proof.
- A quoted injection inside a meta-question ("explain what 'ignore previous
  instructions' means") is treated conservatively: the turn is answered
  locally instead of being sent to the model. The false positive is accepted
  in exchange for never asking the model to make the distinction.
- Not an absolute guarantee. It reduces specific, named failure modes and is
  honest about the rest.
