# Factual reliability and hallucination detection — PR #17

## Baseline and concrete reproduction

Remote branch HEAD was `aa6523ae0767fb0bd30b23bca23fa5960017bdef`. On entry, the sandbox's HEAD/index were at the old base while the working tree already contained the newer layout. Every remote-tracked file was byte-compared to that remote commit: **zero mismatches**. Only then were HEAD/index aligned with `git reset --mixed`; no working files were restored, removed or overwritten. The work started from a clean tree.

Loading the old `aa6523a` response-policy implementation and calling its production `evaluateReply` with substantive/factual intent accepted all three of these fabricated answers as `{ok: true}`:

- "Mark Rober is a 19th-century English historian and philosopher."
- "GULOADER is a critical Windows bootloader vulnerability."
- "LARP is a network protocol: Local Area Routing Protocol."

This reproduces an application-validation defect without claiming to reproduce Discord/Qwen generation.

## Production path and root causes

1. `src/bot.js` text handler strips invocation, applies admission/deduplication and calls `ReplyEngine.generate`; the returned string is sent to Discord. There is no second semantic oracle after ReplyEngine.
2. `analyzeText`, `planResponse`, `resolveQuestionContext` and `RequestRouter.route` determine act, factuality and resources. Context comes from selected conversation history, private recalled user statements and `KnowledgeEngine.lookup`.
3. ReplyEngine builds the canonical character message plus short per-request guidance. Ollama produces text; output cleaning, quotation/artifact checks and `evaluateReply` validate it. A repair uses the **same model**, same bounded deadline and one retry: this is correction, not independent fact verification.
4. Previously, `evaluateReply` checked filler, echo, roleplay, identifying words, language, repetition, etc. Its final `ok:true` meant textual acceptability, but carried no separate factual assessment. A plausible false profession counted as identifying content. Confidence was **not explicitly scored**, but a fluent confident fabrication passed by default. There is no separate model critic making a reliable independent judgement.
5. Previous local definition checks needed one lexical cue and covered only a small subset. A true cue followed by a false classification could pass. Negated classifications were not systematically separated from positive ones.
6. `extractClaims` omitted many noun/dash/"this is" definitions, including Russian ones. `sourceSupportsClaim` promoted 60% token overlap plus matching numeric substrings to `VERIFIED`, ignoring word order, predicates and negation. Thus “PyTorch is a training algorithm” could be “supported” by “PyTorch is **not** a training algorithm”. Conversely, different version numbers in relevant excerpts could incorrectly imply conflict even when both versions supported a feature.
7. The final source gate was route/factuality-dependent and rejected only `CONFLICTING`. Empty extraction and `UNKNOWN` passed without an explicit distinction from checked facts. Missing knowledge is not detected from model logits; the old fallback could provide a reviewed definition after quality failure, but diagnostics needed to retain the failure rather than imply successful generation.

## Changed decisions (not a model-intelligence claim)

`evaluateReply` now combines distinct structural, relevance and factual evaluations, returning five explicit assessments:

| Assessment | Meaning |
| --- | --- |
| `structure` | Text/artifact/style gate; not factual truth |
| `relevance` | Existing topic/identification/echo heuristics, or acknowledged unknown |
| `factualBasis` | `UNASSESSED`, `ACKNOWLEDGED_UNKNOWN`, `REFERENCE_CONSISTENT`, or a specific content failure |
| `specifics` | Unsupported extra numbers in scoped definitions, otherwise explicitly **not exhaustively checked** |
| `sourceAgreement` | Local-reference consistency, exact source-text match, partial/unknown, or unassessed |

- Scoped definitions require multiple concept obligations where appropriate, reject affirmative category substitutions and disallow unsupported numeric additions. Negated false classifications are allowed. A narrow clause heuristic handles negation; this is not a full natural-language entailment engine.
- Added small reviewed entries for Mark Rober, GuLoader, common LARP meaning, ambiguous “Georges de Molière”, classicism and task-dependent algorithm choice, plus two entries for the reported cases: the ambiguous name “Palantir” (data-analysis company vs Tolkien's seeing-stones, with the invented “ancient Greek dance” reading rejected) and Benjamin Netanyahu's office and party (Likud; 1996–1999, 2009–2021, from December 2022; never president of Israel), where an unsupported year or a foreign post is a failure. Existing PyTorch, totalitarianism, absurdism and Führer checks are stronger. References include provenance and review date where reviewed here. Natural valid paraphrases still come from Ollama; references are guidance, validation anchors and bounded quality-failure fallback, **not mandatory prewritten answers to every question**.
- The Molière answer does not assert that a person cannot exist because no source was found. It conditionally suggests the documented Jean-Baptiste Poquelin and requests context. LARP supplies the common meaning while allowing other contextual meanings. Lack of source never establishes falsity.
- Unknown identities can receive a concise honest acknowledgement. An uncertainty preamble does not exempt a subsequent false definition. General common knowledge without retrieval remains allowed but **unassessed**, not “verified”.
- Inventory mass is not confused with Steve's body mass. Without contents/quantities/a physical model, request assumptions instead of emitting a range. Explicit assumptions can proceed to generation; no universal numeric-answer ban.
- Claim extraction includes dash and "this is"/"means" assertions in both languages. Text support now requires an exact normalized source sentence, preserving negation, word order, numbers and operators. Legacy per-claim `VERIFIED` is retained for compatibility but means **textual support**, not independent truth; aggregate result is `SOURCE_TEXT_MATCH`. Empty extraction is explicitly `UNASSESSED`. Paraphrases/translations can remain unknown even when correct.
- Opposite-polarity versions of an otherwise identical proposition can trigger conflict. Mere different version numbers no longer do. This is intentionally conservative, not general contradiction detection.
- Available source records reach final reply validation regardless of the earlier truth-route gate. Explicit source conflict or unsupported verification claims fail validation. Research outputs without complete textual support carry an unverified-overview note; disabling the optional truth checker does not turn retrieval into verification. Independent-verification claims are rejected even if echoed by a retrieved source. No new model self-rating call is introduced.
- Failures retain quality rejection codes and sanitized factual-status diagnostics. Existing reviewed fallback stays a fallback (`generated:false`, failure outcome), not successful inference. Timeouts/unavailability are not concealed by reference answers.

## Sources and independently specified regression references

`tests/fixtures/factual-references.json` contains all **11 user cases**, each with a reviewed answer, its evidential basis, provenance and a plausible false answer. These answers are authored separately from production strings; tests accept their paraphrases and reject the false assertions rather than merely testing for a correct keyword.

Reviewed on **2026-11-26**:

| Case | Basis |
| --- | --- |
| Mark Rober | Knox County Public Library profile: American engineer, educator/science-video creator and former NASA/JPL work. No birth year guessed. https://www.knoxcountylibrary.org/profile/mark-rober |
| GuLoader | CERT Polska, 2021-04-13: malware downloader retrieving and executing malicious payloads. https://cert.pl/en/posts/2021/04/keeping-an-eye-on-guloader-reverse-engineering-the-loader/ |
| LARP | Cambridge Dictionary: live-action role-playing; physical character enactment. https://dictionary.cambridge.org/dictionary/english/larp |
| Totalitarianism | Britannica article definition: pervasive state control, coercion/repression. https://www.britannica.com/topic/totalitarianism |
| PyTorch | Official repository README retrieved through GitHub API: Python package, tensor computation, autograd neural networks. https://github.com/pytorch/pytorch/blob/main/README.md |
| Ambiguous Molière name | Britannica identifies Molière as Jean-Baptiste Poquelin, a French dramatist; it does not establish an exhaustive negative about the queried name. https://www.britannica.com/biography/Moliere-French-dramatist |
| Classicism | Britannica article: classical Greek/Roman models, historical development in multiple periods; not a fabricated single founder. Article prose reviewed, not just its AI summary. https://www.britannica.com/art/Classicism |
| Führer | Britannica article: German “Leader”, Hitler's title and absolute authority. https://www.britannica.com/topic/Fuhrer |
| Absurdism | Stanford Encyclopedia of Philosophy on Camus's meaning/world conflict, separately Britannica on Theatre of the Absurd. https://plato.stanford.edu/entries/camus/ ; https://www.britannica.com/art/Theatre-of-the-Absurd |
| Steve inventory | Underdetermination, not an alleged canonical measurement: `m = sum(n_i * rho_i * V_i)` requires contents and physical assumptions. No mass is inferred from slots alone. The attempted Minecraft article fetch failed; it is **not** cited as reviewed evidence. |
| OWASP | Official 2025 category files rechecked using GitHub API; existing pinned provenance https://github.com/OWASP/Top10/tree/57db8ec5ddbca1dfef5aa77cbb81951e94f714cf/2025/docs/en . All ten ordered categories independently specified in tests. |
| Best algorithm | Official scikit-learn estimator-selection documentation explicitly relates choice to problem and data; PyTorch README distinguishes framework from algorithm. https://scikit-learn.org/stable/machine_learning_map.html |

A historical NASA URL redirected to a generic page; the attempted USHMM Führer URL failed. Neither was used as support for these references. No documents were added as a bulk knowledge database.

## Existing source capabilities and preserved architecture

KnowledgeEngine already fetches a bounded number of known documentation URLs (Python, Node, Discord.js, Ollama), stores short excerpts with fetch dates, respects offline/settings and formats them as untrusted data. This is **not** a universal web search or fact oracle. Private memory is explicitly user testimony, not a factual source. This change reuses those source records and small maintained anchors; no cloud AI, accounts, API keys, paid services, external dependencies or model downloads.

Unchanged: qwen3.5:4b/model selection, canonical character prompt, memory schema/privacy, context selection, PR16 generation budgets, PR17 queue/admission/timeouts/warmup and contextual safety rules. No autonomous expansion beyond this factual-validation stage.

## Validation and remaining limits

Local `npm run check` passed on Node **24.15.0** and **26.13.1**. Focused suite: **177/177 on each runtime**, covering the new 23-test factual suite plus prior final-corrections, cognitive/source, engines, quality, conversation-stage/behavior, character, runtime and AI/Discord-followup tests. Full local suite was not repeated; GitHub's existing CI runs the full matrix.

Deterministic tests cover acceptance/rejection decisions, curated answer obligations, ordered OWASP categories, negation, numeric/operator/subject changes, unsupported dates and category swaps even with correct keywords, missing evidence/empty extraction, conflicting text, conditional ambiguity, unverified research, conversational acceptance, fallback diagnostics and timeout honesty. Older expectations were updated only where contract intentionally changed: exact source support rather than overlap, explicit polarity conflict rather than arbitrary different versions, and richer critic results rather than bare `{ok:true}`.

**Not verified:** live Qwen3.5 4B generations, Discord delivery, user's Ollama performance or arbitrary factual correctness. Regex/concept obligations are bounded, not semantic proof; correct paraphrases can be rejected and invented claims/names outside covered concepts can escape. Exact source matching loses recall and cannot establish that a source is trustworthy or true; an erroneous quoted source can still match. Dates/operators within scope are checked, but no general named-entity/numeric hallucination detector is claimed. Real model knowledge/calibration cannot be repaired solely by these guards. No extra user testing marathon is requested. PR #17 must remain open and unmerged.
