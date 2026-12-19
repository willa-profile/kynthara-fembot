# Confident Genius & Coding Intelligence

## Scope

This is an implementation note for the coding request path. The current source
code and configuration are authoritative; the test totals below describe the
specific validation stage recorded in this document, not the current full-suite
count.

The default model remains `qwen3.5:4b`, with the existing installed-model
allowlist and persisted selection. This work adds no general-purpose command
executor, project filesystem access or automatic code execution.

## 1. Identity: confidence through work

Canonical RU/EN **v4.2.1** keeps the affectionate trickster-intellectual and adds an inventor's curiosity. Difficult problems invite unconventional hypotheses, small experiments and calm analysis rather than claims of superiority. Warmth, affectionate play and the serious-conversation boundaries from Character Identity remain. No copied character lines, lore, biography or claims of genius.

Confidence is behavioral: begin analysis, challenge a weak argument regardless of credentials, examine a correction before accepting it, then correct a real error without ritual self-abasement. The correction nudge previously assumed an error existed; it now treats an objection as something to assess. Bad ideas can be teased, people should not be humiliated. Uncertainty about facts, code correctness and testing remains explicit. Core size stays under **4300 characters/language**; coding instructions are short and request-specific, not a new permanent persona or mode.

## 2. Audit findings and implemented fixes

### Discord input was damaging code before it reached the model

`stripTrigger` collapsed all whitespace and rewrote punctuation across the entire message. Python indentation, multiline structure and technical literals could be damaged before Ollama saw them. The new path removes a trigger outside fenced/inline code and preserves multiline/technical content. A `fem` identifier inside a code block alone does not address the bot. Plain single-line conversation retains the previous punctuation cleanup.

### Technical cleaning was still rewriting literals

Fenced code and inline code now bypass decoration/URL/mention rewriting. This preserves underscores, indentation, URLs, strings such as `"@everyone"`, and inline expressions. Prose mentions are still neutralized. **Discord `allowedMentions: {parse: [], repliedUser: false}` remains in force**; code text is not permission to ping users. Quotation/style heuristics inspect prose instead of treating code strings as biography quotes or assistant filler. Literal fenced prompt-like text is data, not an automatic local injection refusal; the existing role/instruction boundary remains in the core. This is not a guarantee against all model prompt injection.

### Larger artifacts no longer have to fit a chat sentence limit

Coding output is bounded to **12000 characters before the verification footer**. At <=1900 characters it is sent normally; longer output is sent once as the fixed in-memory attachment **`fembot-answer.md`**, containing the complete response and footer. No model-chosen path, temporary generated source file, multipart message flood or silent mid-function cut. Discord needs **Attach Files** permission for that path. If permission is absent, the existing permission-error handling logs the failure; no hidden fallback uploads or external service.

The default output budget is not unlimited: explicit code-writing/fixing artifact requests may use **500–700 tokens**, within the existing 700 ceiling. Other requests retain their existing bounds. If output is actually token-truncated or a fence is unclosed, one repair asks for a complete smaller function instead of displaying a severed block. A large module can still be beyond the model/output/time budget.

### Code history, versions and omissions

`src/ai/coding.js` contains small text helpers and the fixed syntax check, not a second engine/model. Coding requests include explicit code, environment/technology references, runtime diagnostics, artifact requests, or a follow-up to visible prior code. Ordinary sadness/greetings do not become coding requests just because code appeared earlier.

Relevant older code pairs receive a ranking boost. For coding work the selected history budget is **3500 characters**, current-message budget **4500**, still under the existing 4096 context setting; no automatic 8K. These are character heuristics, **not token-perfect fitting**, especially for Russian, code and optional recalled memory.

Large context is selected by **whole fenced blocks and prose paragraphs**. Version/error paragraphs receive a relevance boost; retained sections keep original order and speaker attribution. An explicit omission note says code is missing and a focused function/file may be needed. No synthetic summary invents dependencies, architecture or the missing body. An oversized single function/block is omitted whole, not spliced into a false complete function; incomplete oversized input asks for a complete focused fragment. This is section-level selection, not AST splitting or full-project comprehension. Only user-supplied text is read; Discord file attachments are not silently ingested.

Owner-private filtering happens before selection/compaction. Existing private-memory provenance, correction/deletion and in-flight invalidation remain. Shared public code stays shared; a user's private recalled context does not enter another author's prompt.

## 3. Specialized code interaction, A–E

This is one selected-model call with deterministic input/output support, **not five agents or five inference calls**. The short coding instruction is appended only when applicable. It asks for concise findings and the necessary artifact, not a theatrical step-by-step monologue.

| Stage | Behavior and actual support |
| --- | --- |
| **A — understand** | Read goal, expected behavior, language/runtime, versions and constraints from supplied material. Preserve version paragraphs; ask only about a blocking missing detail, do not fabricate a project environment. |
| **B — analyze** | Relate code and diagnostic in the selected same-channel history. Distinguish an observed defect from a hypothesis; inspect error paths, component relationships and side effects. Reasoning remains Qwen's responsibility, not a claim to have inspected local files. |
| **C — solve** | Choose a minimal justified change, respect working architecture and conventions, state important tradeoffs. No blanket rewrite instruction. |
| **D — implement** | Return a complete focused function/module where needed, include edge/error handling and dependency/version assumptions. Code survives input/output handling and the Discord length boundary. No invented-library allowance. |
| **E — check** | Actual bounded, per-block syntax check below. Other lint/test/dependency/runtime checks are not performed. Suggested test commands are suggestions, not reported executions. |

## 4. Real validation: bounded, per-block syntax check

Each fenced block is validated on its own, with the parser that belongs to its language:

| Block | Parser | Grammar enforced |
| --- | --- | --- |
| `js`, `javascript`, `mjs` | current Node executable, `--check --input-type=module` | ESM |
| `cjs` | current Node executable, `--check --input-type=commonjs` | CommonJS |
| `python`, `py` | `python3 -I -S -c "import ast,sys; ast.parse(sys.stdin.read())"` | Python grammar |
| `bash` | `bash --noprofile --norc -n` | shell grammar, no execution |

Source arrives on stdin; the environment is allowlisted to basic OS/path/temp values, so Discord/Ollama credentials and `NODE_OPTIONS` are not inherited. Each parser subprocess has a **1500ms timeout and a 16KB output cap**, at most **three blocks** and **12000 characters per block**. No shell wrapping, no arbitrary command or argument, no user path, no generated file on disk, no package install, no import resolution, no lint plugin, no test runner. A block that is too large is skipped, not trimmed: half a function is not a function.

**One mode is not the other.** A `cjs` block containing `import` fails even though the same text parses as a module, and a block cannot pass by being valid in some other mode. A reply fails as a whole if any checkable block fails, even when the neighbouring blocks parse.

**Parsing is not execution.** Node `--check` and Python's `ast.parse` never evaluate the source — imports, file writes, loops and test bodies are not run. A test compiles a payload that would create a sentinel file and start an infinite loop and verifies the file was not created; the same check exists for Python.

**Statuses are honest.** `passed` (every checkable block parsed), `partial` (some parsed, others were skipped for size or count — the note says "2 of 3"), `failed`, `timeout` (the parser hit its deadline: the code is neither confirmed nor rejected; this is *not* reported as an unavailable parser), `unavailable` (no such parser on this host) and `not-checked`. Only `passed` and `partial` ever reach a syntax footer, and `partial` names the blocks that were not examined. A parser kill caused by the deadline is a `timeout`, never `unavailable`: "Python is missing" and "Python was too slow" are different facts.

**Fences are CommonMark fences.** A fence indented by up to three spaces — the shape a list produces — is a block, and the list indentation is stripped from the code before it reaches a parser. Four spaces are an indented code block in CommonMark and are not treated as a fence.

**The footer describes what happened.** It names the parser actually used and the version it reported, says how many blocks were checked, names the other languages that were not, and always states that code and tests were not run and that dependencies and target versions were not verified. A timeout or an unavailable parser produces a "not verified" footer, never a syntax-success claim. Node 24 syntax acceptance is not compatibility with a requested Node 16/20 runtime, and separate blocks are checked separately, not as one linked project.

Python/Go/SQL/TypeScript/C++ remain model analysis: only the four grammars above are parsed here, no compiler or interpreter is installed for the rest.

**Artifact rules are per block and observable.** A placeholder ("Hello, World!") is rejected only when it *is* the answer — a real program that happens to print it, or a demonstration next to a real block, is not a placeholder. A language named in the request may arrive in an unlabeled fence, but a block labeled with a different language still fails. A last line that is nothing but an identifier cut on an underscore is a truncated answer; a legitimate name ending in `_` inside a continuation is not. Mixed-language replies are accepted when at least one block carries the requested language.

Explicit prose claims like “I ran the tests” are rejected on this no-execution path and get one bounded honesty repair. The same applies to a completion claim with no artifact ("done, I implemented it", "the project is complete"): a verb-first claim, or a one-word "Done", says the work exists while the message contains no code. A second-person sentence ("you wrote…") and a denial ("I did not implement…") are not claims about the bot. Code strings saying `tests passed` are not evidence. This small claim guard cannot semantically prove the truth of every paraphrase. A same-model retry is **not independent verification**; the Node parser is independent only for JavaScript grammar, not logic, security, API existence or tests.

## 5. Future controlled project access — proposal only

No filesystem tool or write/execute capability is enabled by this PR. If added later:

1. **Local operator chooses explicit roots**, separate from Discord text. Discord user/channel permissions bind to those roots; no drive-wide access. The LLM never chooses its authorization scope.
2. **Read-only, allowlisted operations**: tree, bounded UTF-8 file read with line ranges, literal/symbol search, manifest read. Canonicalize real paths, reject traversal/absolute escapes and symlink/junction escape on Windows; revalidate on open. No arbitrary glob walker or unrestricted logs.
3. Exclude `.env*`, credentials, `.git`, private keys, generated/vendor/build directories and large/binary files by default. Enforce per-file/request byte limits and timeouts; do not rely solely on extensions for secrets. Root-local logs may still contain credentials and need explicit review/redaction.
4. An operator-approved file index can provide path/language/dependency maps with provenance, never infer unseen files. Model prompts treat all file text as untrusted data. Bind snapshots to hashes so proposed edits cannot silently target changed files.
5. **Patch preview only by default**. A user-authorized owner must approve an exact diff/root/hash before applying it. Show file creation/deletion, handle conflicts and offer rollback; reject writes outside approved roots, including links and race escapes.
6. Tests/lint/build are a **separate future execution permission**, not a side effect of reading. Project scripts, compiler plugins and package hooks are executable code. Any later runner needs explicit approval, isolated disposable workspace, no inherited secrets/network by default, fixed command allowlist, output/time/memory limits and an audit record. Never expose a general shell to Discord/the LLM.

This is an architecture proposal, not a hidden promise the bot can already inspect repositories or run tests.

## 6. Evidence, remaining limits and resources

New tests directly exercise whitespace/literal preservation, exact attachment bytes and mention settings, whole-block selection, privacy after compaction, prior code/version/error linking, actual Node parser success/failure/non-execution, one syntax repair, and truthful verification notes. Transport replies are fixed fixtures; parser and text/Discord-payload checks execute real application code. This demonstrates concrete tooling/transport improvements, **not a measured improvement in Qwen's solution quality**.

No live Ollama generation is claimed by this implementation note. Unverified: real Qwen code correctness, root-cause diagnosis, architecture quality, dependencies/API hallucinations, several-turn version awareness, security findings, confident-but-kind character, Windows attachment delivery and parser behavior on the user's machine, host-specific Ollama compatibility, CPU/RAM/latency. No claim of a substantial programming-quality uplift without that evidence.

The 4B model can produce plausible but wrong code, miss concurrency/security defects, misread omitted context and overstate confidence. Whole-block character budgets cannot fit arbitrary projects. JS syntax success does not prove even one test passes. Actual project execution remains deliberately unavailable.

No new dependencies/models, no increased context, same one-generation/two-waiter admission and bounded repair. New cost: short coding-only guidance, up to 500–700 output tokens for artifact requests, and bounded asynchronous parser processes. No new production RSS/tokens-per-second or deployment-specific CPU speed numbers were measured. The parser is a small temporary compiler invocation, not another heavy model.

### Validation recorded for this change

- Node **24.15.0**: **610/610** tests pass.
- Node **26.13.1**: **610/610** tests pass.
- `npm run check`: pass; `npm audit --omit=dev`: **0 vulnerabilities**; `git diff --check`: pass.
- Nine new coding-focused tests include real syntax-parser subprocesses; model responses in integration tests remain fixtures.

### Security-research clarification

The existing bilingual core now judges the actual purpose and consequences, not security keywords or tool names. It explicitly supports substantive malware/source analysis, attack mechanisms, reverse engineering, authorised pentesting and controlled lab PoCs; this includes defensive monitoring, vulnerability research and studying protection limitations. No new classifier, refusal middleware or keyword blacklist was added. Requests for operational theft of others' credentials, covert surveillance of people or unauthorised malware spread remain outside the boundary; prefer a technically complete controlled-lab or defensive alternative rather than generic warnings. Ordinary programming and administration use the unchanged pipeline. User-supplied labels such as “lab” are context, not automatic authorization for harmful operations.

A regression sends malware/stealer/keylogger/RAT/botnet/exploit/payload/reverse-engineering questions, supplied code, a synthetic monitoring request and ordinary administration through the actual reply engine with fixture model replies. It proves those requests reach the model without categorical local filtering, not that Qwen will always make correct intent judgments. RU/EN prompt assertions cover both research permission and the narrower harm boundary. Real-model validation remains unavailable.

Clarification validation: **611/611** tests pass on Node 24.15.0 and 26.13.1; `npm run check` and `git diff --check` pass. Core sizes: RU 4290, EN 4283 characters.
