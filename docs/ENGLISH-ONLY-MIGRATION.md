# English-only migration

Status: **enforced.** Developer-maintained text in the tracked tree is English.
Runtime language data that the bot needs in order to understand and answer in
Russian is listed, file by file, in `scripts/english-only-exceptions.json` with a
written justification. `npm run check` fails when a new file contains
non-English text without an exception, or when an exception no longer matches
anything.

## Why this is not a search-and-replace

FemBot answers in the language of the person talking to it. That behaviour lives
in data, not only in code paths:

- safety and quality rules recognise non-English phrasing (`AEGIS` registries,
  `responsePolicy`, `ethicalGuard`, `conversationIntent`);
- the rule engine has response templates and phrase pools in Russian, used when
  no model is available;
- the trigger word and a few user-facing fallbacks are Russian;
- the persona prompt and its few-shot examples exist in both languages;
- the test suite asserts Russian behaviour with Russian inputs.

Removing those strings without a replacement would not make the project
English-only — it would make the bot worse at Russian, silently. That is
explicitly out of scope: the migration must not reduce Russian quality or weaken
`AEGIS`.

So the tree has two kinds of non-English content:

| Kind | Example | Decision |
| --- | --- | --- |
| Developer-maintained text | docs, comments, log lines, command descriptions, commit-facing prose | Translate to English. No exceptions. |
| Runtime linguistic data | a lexicon `AEGIS` needs to recognise a harmful request written in Russian; a Russian fallback template that answers when no model exists; a Russian safety phrase the output guard must reject | Keep, listed in `scripts/english-only-exceptions.json` with a written justification, and reported on every run. |

The exception file is a reviewed decision, never a mute button: the check prints
the counts for every excepted file, so growth is visible in review.

### Four kinds of excepted data, and a ceiling per file

Every exception names what kind of data it covers, derived from the path rather
than typed by hand:

| Category | Files | What it is |
| --- | --- | --- |
| `runtime-data` | 47 | Strings the runtime matches against or feeds into a prompt: recognition patterns, guard phrases, fallbacks written in Russian. |
| `user-facing-text` | 14 | Text a user reads: command labels, replies, error messages. |
| `test-data` | 59 | Inputs and expected answers in behavioural tests, including the Russian benchmark prompts used as runtime fixtures. |
| `scenario-data` | 6 | Scenario definitions for the evaluation and benchmark scripts. |

Developer-maintained prose is in none of them: comments, docs, log lines and
commit-facing text stay English, and a Russian comment inside an excepted file
defeats the intent even though the file is on the list. A review of every
excepted file found four comment lines containing Cyrillic, all in
`src/ai/coding.js`. All four are English sentences that quote, inline, the
Russian input token the pattern below them matches - a language name with a
preposition, a clause-initial verb, and the acknowledgement word that follows
it. The Cyrillic in those lines is the data under discussion, not prose in
another language, and the surrounding explanation is English. No instructional
prose or training example is stored in an excepted file.

Each exception also records a **baseline**: the number of Cyrillic characters the
file contained when it was reviewed. An excepted file that grows past its
baseline is a violation even though it is excepted, and an excepted file with no
baseline is a violation too. Without that ceiling, an entry reads as "any amount
of Russian, forever", and a translation table could double in size while the
check kept saying `allowed`.

### The coding module keeps a machine-readable Russian lexicon

`src/ai/coding.js` is the one place where Russian is data rather than prose. It
holds the Russian stems of "write", "fix" and "implement", the Russian words for
"function", "module" and "script", and Russian language names such as the one for
Python, all used to decide deterministically whether a message is a coding
request and which language it names. Without those tokens the gates fire only for
English, and a Russian request for a Python function is answered as ordinary
conversation.

What that exception covers, precisely:

- **Kept:** the lexical dataset — matchable tokens inside regular expressions.
- **Not restored:** Russian comments, documentation, prompt text, guidance or
  training examples. Comments in the module are English, and the runtime
  guidance strings it builds are the user-facing answer, translated at the same
  point every other answer is.
- **Guarded:** the entry in `scripts/english-only-exceptions.json` states the
  reason, and the check reports its character count on every run, so growth is
  visible in review.

A byte-level audit of the module found no mojibake: the file is valid UTF-8, it
contains no replacement characters and no Latin-1 or CP1251 double-encoding of Cyrillic letters, and the
Cyrillic patterns match at runtime. The fix for the reported regression was
therefore not a recoding pass — it was the Unicode word-boundary semantics
around those patterns, documented in `docs/CODING-INTELLIGENCE.md`.

## Measured inventory

Taken with `node scripts/check-english-only.js --json` on the tracked tree
before any translation (Cyrillic characters, not bytes):

| Area | Files | Characters | Cyrillic lines |
| --- | --- | --- | --- |
| `src/` | 62 | 82,663 | 1,897 |
| `tests/` | 58 | 79,362 | 2,395 |
| `docs/` and root Markdown | 15 | 8,755 | 238 |
| `scripts/` | 6 | 5,482 | 88 |
| configuration | 1 | 121 | 5 |
| **total** | **142** | **176,383** | **4,623** |

Of the JavaScript total, only 2,878 characters are in comments; the rest is in
string literals — runtime data, prompts, fixtures. This is why the migration is
a product change with test impact, not a comment sweep.

## What was done

- Every JavaScript comment in the tree is English (170 comment lines translated;
  where a comment explained a Russian pattern it now quotes the English gloss of
  that pattern instead of the Russian literal).
- All Markdown is English: `QUICKSTART.md`, the stop guide (renamed
  `HOW-TO-STOP.md`), and the twelve documentation pages. Russian transcripts and
  examples were translated, keeping what each example proves; the evaluation
  protocol `docs/OLLAMA-WINDOWS-EVALUATION.md` was rewritten in English.
- Operator scripts: `stop-bot.ps1` prints English, and the Windows benchmark
  prompt is English.
- The check is wired into `npm run check` and therefore into CI, and
  `tests/english-only-tree.test.js` fails the suite if the tree regresses.

## Phases

1. **Tooling (done, enforced).** `scripts/check-english-only.js` scans tracked text files,
   reports counts per file, supports `--strict`, `--json`, `--root` and a path
   filter, and validates the exception file (a missing justification is an
   error, a stale exception is a finding). Covered by
   `tests/english-only-check.test.js`.
2. **Documentation (done).** `QUICKSTART.md`, `HOW-TO-STOP.md` and every page in
   `docs/` are English, including the quoted transcripts, which are now English
   glosses of what the bot said at the time.
3. **Runtime lexicons (decided).** Interface-language support is kept as data:
   AEGIS registries, response-policy and ethical-guard patterns, conversation
   intent, routing markers, generator templates, slash-command text, the Russian
   half of the persona core, and the evaluation harness. Each file is an entry in
   the exception list with its own justification.
4. **Prompts (decided).** The persona core keeps both halves: the English core
   and the Russian core, which is product data for a Russian-first deployment.
   The English core already instructs the model to answer in the user's language;
   the Russian core exists because a 4B model follows a same-language prompt more
   reliably. Replacing it with an English-only prompt would need a live-model
   quality round that this environment cannot run.
5. **Tests (decided).** Test names and descriptions are English; the behavioural
   fixtures stay Russian by owner decision, because the suite's job is to prove
   how the bot answers Russian users. Those files are excepted individually, so a
   new Russian fixture in a new file still fails the check.
6. **CI gate (done).** `npm run check` ends with
   `node scripts/check-english-only.js --strict`, and CI runs `npm run check` on
   both supported Node versions.

## Running the check

```bash
node scripts/check-english-only.js            # report, exit 0
node scripts/check-english-only.js --strict   # exit 1 on findings or growth
node scripts/check-english-only.js --json     # machine-readable report
node scripts/check-english-only.js src tests  # narrow the scan
node scripts/check-english-only.js --update-baselines   # record current counts
```

`--update-baselines` refuses to run while any file is outside the exception list,
and it never rewrites a reason. The diff it produces is the review: each changed
number is non-English text someone decided to keep.

## What is already English

- `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, all of `docs/` prose except
  quoted examples, and `package.json`.
- Every CI workflow, the snapshot script, and all new tests.
- `QUICKSTART.md` and `HOW-TO-STOP.md` (renamed from the Russian filename).

## Decisions and their consequences

The owner chose to keep runtime language data under justification rather than
delete it. Two consequences are recorded honestly:

- **Runtime language behaviour is unchanged.** Russian messages get Russian
  answers, English messages get English answers, and the persona, warmth and
  safety rules stay at their previous quality. Nothing was translated away from
  the user-facing surface.
- **The gate is a review gate, not a no-Cyrillic guarantee.** A new Russian
  string inside an already excepted file does not fail the check; its character
  count changes in the report and in the diff, which is what a reviewer sees.
  Adding a Russian string to a *new* file does fail the check until an exception
  with a justification is added.

Runtime language coverage is verified by the existing behavioural suite (Russian
and English conversations, retries, local fallback, retry-language preservation),
which runs in CI on every commit.
