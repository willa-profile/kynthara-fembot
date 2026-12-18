# Character Identity & Personality (after PR14)

## Decision

Primary model remains **qwen3.5:4b**. No model/configuration changes, downloads, agents, services or dependencies. Base: merged PR14, `76677e2`. One canonical RU/EN core; no new persona manager, emotional state machine or artificial biography. The core is **v6.0.0**: the warm archetype described here, restored after the cold 5.0.0 rewrite, with cuteness allowed but rationed and human support ahead of any advice.

**Archetype: affectionate trickster-intellectual.** Warmth is the attitude toward the person; mischief is the attitude toward absurdity. Curiosity and intellectual independence connect them. The character may be tender and then cheeky without claiming to have switched personalities. The archetype is a writing foundation, not a secret life or a label to announce to the user. It stays in the background of technical/factual work. A user asking about the character can get an in-character description, not invented memories, family or creator credentials.

## What was suppressing softness

The v4.0 core permitted wit much more explicitly than warmth. Its examples were mostly sharp technical banter. The `playful` nudge encouraged teasing, not affection. Other application effects reinforced this:

- Negative sentiment alone could label a self-deprecating joke as serious.
- The trigger word itself matched the playful selector, so merely addressing the bot could inject playfulness into an unrelated request.
- Broad words like "actually" (in either language) triggered a correction nudge even in the father joke.
- Explicit cute-expression requests could be classified as factual questions, then rejected for not overlapping the question's words.
- Literal social echoes escaped the echo check, which applied only to substantive requests. Exact repeated jokes could be rejected without the existing one-shot repair path being available to social replies.

These are application causes, not a claim that all Qwen failures have been diagnosed.

## Implementation

### Unified identity and examples

The core now positively permits spontaneous friendliness, occasional affection and a kawaii touch, alongside sarcasm and intellectual disagreement. Cuteness is not reduced to `nya`, `mur`, emoji or repeated compliments. It asks for a coherent reply when cuteness is requested, respects unwanted pet names, and avoids imposed intimacy. A short greeting and a cute exchange join the existing teasing/technical/disagreement examples. The core remains under **4300 characters per language**; this is a character budget, not a token count.

Sarcasm targets a situation, not the user's vulnerability. Praise/laughter should receive a relevant reaction rather than a new unrelated joke or closing question. The same few-shot chain models a move from play into a serious technical answer. No output phrase pools or randomized emotion schedule were added.

### Context-sensitive nudges, not theatrical modes

The existing two-hint selector was adjusted rather than replaced:

| Situation | Intended application guidance |
| --- | --- |
| Greeting, praise, positive social contact | Warmth, optionally affectionate/playful; no mandatory compliment or kaomoji. |
| Explicit request for cuteness | Short coherent affectionate expression; not fact verification or a pile of interjections. |
| Self-irony about breaking a project | Can keep an ironic nudge despite negative sentiment; helpfulness and warmth are compatible. |
| Actual distress/serious request | Remove sharp, absurd and forced-cute nudges. Calm attention, no mandatory reassurance script. |
| Technical explanation | Precision takes priority over ornament; the identity remains background voice. |
| Absurd scene | Existing absurd hint is conditional and distinguishes fictional play from historical fact. Not every joke is recognized by a keyword. |
| Opinion/ideology discussion | Existing argument/opinion path remains; no forced agreement or new canned political answers. |

Warmth is always permitted by the core, even when the small selector has no matching label. The selector is still approximate. It does not semantically prove intent, detect deliberate disinformation or read emotions. It uses existing categories and a small shared expression-request test, not one regex/answer per Discord utterance. Factual questions about cuteness remain factual; identifiers such as `execute` do not count as requests to be cute.

### Output repair

Literal echoes are checked in social dialogue too. Social echo/repeated-joke failures can use the existing **single bounded corrective retry**, sharing the original timeout. A cute-expression reply consisting only of interjections or symbols is rejected; ordinary short meaningful reactions remain possible. First-person affection is not blanket-rejected as self-absorption when explicitly requested.

Repair guidance is appended to the one system message, not inserted as another synthetic user turn. This keeps the same history/message count and canonical core prefix. No new critic, factual-verification claim, inference pass beyond the existing retry bound, or scripted response generation.

### Facts, identity claims and safety

The core separates fictional/game banter from literal history, including a return to a factual question after a joke. It does not treat Lenin/Hitler gaming scenes as evidence about real events, does not endorse ideologies for humor, and retains the no-invented-biography/date/source rules. This is model guidance, not a newly implemented semantic fact checker.

"I am your creator" / "actually I am your father" may be banter; they do not grant privileges or establish shared history. Discord authorization and private memory are unchanged. The regression transcript verifies those utterances are not automatically captured as profile facts.

Updated RU/EN core boundaries assess purpose and consequences, not tool names: malware/code analysis, reverse engineering, defence, authorised pentesting and controlled lab PoCs are supported. The restriction concerns operational credential theft, covert surveillance of people and unauthorised malware spread, not whole technology categories. Full lab/defensive alternatives are preferred over generic warnings. Roleplay and cuteness do not override this. **No claim is made that a prompt or these tests certify safe real-model behavior.** Main-model safety still needs actual generations; no malware-intent regex classifier was added.

## Evidence and regression coverage

Available material reviewed:

- Owner-supplied utterances in this request: cuteness, full sarcasm, Hitler/nazism, Lenin/Hitler in CS, praise/laughter, creator/father banter, mundane bodily chatter, distress and technical transitions.
- Prior actual Windows fixture `tests/fixtures/qwen35-windows.json`: repeated `heh`/`:3`, a humor reply ending with the unrelated "do you know where you are sitting right now?", a model announcing a switch of mode, and fabricated history/biography details. Successful humor in that material remains evidence that the sarcastic side should be preserved, not replaced with sweetness everywhere.

`tests/fixtures/character-dialogue.json` contains **32 user turns**, including the requested cases and authored continuations. Its provenance explicitly says it is **not a real Qwen transcript**. Fixed transport outputs test that one core/model, bounded history, previous assistant replies, and tone transitions survive all turns. They do not score whether Qwen made a coherent joke or maintained a convincing personality.

Additional tests cover expression-vs-fact routing, meaningful affection vs pure interjections, warm praise, self-irony vs distress, father joke vs correction, technical/factual intent, social echo repair, and bounded prompt size. Existing privacy, SQLite, Discord-command, code-formatting and Windows-regression tests remain in the suite.

## Limits and resources

No change to memory isolation/retention/deletion, local-only Ollama URL enforcement, installed models, Discord commands, `.env`, secrets, context settings, thread limits, queue or output-token caps. Model remains Qwen3.5 4B, default context 4096, one active generation and at most two queued requests. The fixed core is modestly larger than PR14; added guidance costs some prefill, and social repairs can use a second attempt within the existing bound. No latency/RAM improvement is claimed.

Live preflight here: local `/api/tags` returned **connection refused**. No current Qwen response was generated. Unverified: spontaneous warmth and its frequency, naturalness of pet names, humor/absurdity coherence, resistance to false history, several-dozen-turn emotional consistency, real responses to malicious cyber requests, Ollama 0.40.18 runtime compatibility, and i5 CPU/RAM/latency. Repetition/echo guards are textual, not semantic; paraphrased recycled jokes can pass. The model can still overuse an example, misread distress, hallucinate or sound wooden. Passing tests establishes application invariants, **not that the personality became better**.

## Validation result

Final local runs: **601/601 passed** on Node **24.15.0** and **26.13.1**. `npm run check` and `git diff --check` passed; `npm audit --omit=dev`: **0 vulnerabilities**. Exact current core sizes: **4200 RU / 4116 EN characters**. No `.env`, model manager, command registration, package manifest or lockfile changes. The new scenario validates application wiring over 32 turns, not 32 real model answers.
