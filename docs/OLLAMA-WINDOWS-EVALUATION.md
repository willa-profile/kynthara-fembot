# Real evaluation of Qwen3.5 4B: Windows PowerShell

This is the protocol for a future experiment, **not results**. Until it has been
run, no multi-agent system and no second model-as-judge is added.

## Preparation

Use a local clone with an up-to-date `main`, a clean working tree and Node.js
24.15.0 or 26.x. The commands below run from the repository root. Do not run
`npm start`: Discord is not needed for the evaluation. Stop any bot that is
already running and any other Ollama clients. Do not modify `.env`.

```powershell
# In a clone that is already on main; stop first if there are local changes.
git status --short
git branch --show-current
git pull --ff-only origin main
if ($LASTEXITCODE -ne 0) { throw 'Could not update main' }
$Revision = git rev-parse HEAD
node --version
npm ci
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
npm test
if ($LASTEXITCODE -ne 0) { throw 'Tests failed' }
npm run check
if ($LASTEXITCODE -ne 0) { throw 'Check failed' }
npm audit
if ($LASTEXITCODE -ne 0) { throw 'Audit failed: inspect before proceeding' }
ollama --version
ollama list
```

The `qwen3.5:4b` model must already be installed. The evaluator downloads
nothing. If the model is missing, stop: pulling a model is the user's separate
decision. If Ollama is not running, open the Ollama app or run `ollama serve` in
a separate window (only if the server is not running yet).

## Running

Results are written outside the repository. Do not use `>`: `--output` writes
UTF-8 without a BOM and never overwrites an existing file. First make sure the
model exists and no model is resident in memory. If `/api/ps` lists models, stop
them with `ollama stop <name>` and check again; do not unload a model in the
middle of someone else's active request.

```powershell
# A variable for this PowerShell process only - not .env, not a persistent setting.
$PreviousOllamaUrl = $env:OLLAMA_URL
$env:OLLAMA_URL = 'http://127.0.0.1:11434'
$Tags = Invoke-RestMethod "$env:OLLAMA_URL/api/tags"
if (@($Tags.models | Where-Object { $_.name -eq 'qwen3.5:4b' }).Count -eq 0) {
    throw 'qwen3.5:4b is not installed; nothing is downloaded automatically'
}
$Resident = Invoke-RestMethod "$env:OLLAMA_URL/api/ps"
if (@($Resident.models).Count -gt 0) { throw 'Stop resident models and other clients first' }

$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$OutDir = Join-Path ([Environment]::GetFolderPath('MyDocuments')) "FemBot-eval-$Stamp"
New-Item -ItemType Directory -Path $OutDir -ErrorAction Stop | Out-Null
$Revision | Set-Content -Encoding UTF8 (Join-Path $OutDir 'commit.txt')
ollama --version | Set-Content -Encoding UTF8 (Join-Path $OutDir 'ollama-version.txt')
$Tags | ConvertTo-Json -Depth 20 | Set-Content -Encoding UTF8 (Join-Path $OutDir 'installed-models.json')
Copy-Item 'docs/OLLAMA-WINDOWS-EVALUATION.md' (Join-Path $OutDir 'manual-review.md')

node scripts/model-eval.js --run --pipeline engine --models qwen3.5:4b --context 4096 --timeout 180000 --output (Join-Path $OutDir 'engine.json')
if ($LASTEXITCODE -ne 0) { throw 'The engine run failed; inspect the JSON if it exists, and stderr' }

# The previous run unloads the model; raw starts only after it finishes.
node scripts/model-eval.js --run --pipeline raw --models qwen3.5:4b --context 4096 --timeout 180000 --output (Join-Path $OutDir 'raw.json')
if ($LASTEXITCODE -ne 0) { throw 'The raw run failed; inspect the JSON if it exists, and stderr' }

$Engine = Get-Content -Raw -Encoding UTF8 (Join-Path $OutDir 'engine.json') | ConvertFrom-Json
$Raw = Get-Content -Raw -Encoding UTF8 (Join-Path $OutDir 'raw.json') | ConvertFrom-Json
$Engine.results[0].suites.Count  # expected: 20
$Raw.results[0].suites.Count     # expected: 20
$Engine.results[0].suites[0].turns[0] | ConvertTo-Json -Depth 20
$env:OLLAMA_URL = $PreviousOllamaUrl
Write-Host "Results: $OutDir; commit: $Revision"
```

If the run is interrupted, restore the variable by hand:
`$env:OLLAMA_URL = $PreviousOllamaUrl`. A failure before generation starts can
leave stderr only, with no JSON. Do not count such a run as successful. If the
process is stopped manually, the last unfinished session may not be saved.

For repeats, run the block again with a new `$Stamp`/directory instead of
overwriting data. At least three pairs of runs are recommended; alternate the
engine/raw order. These are different generations: a raw run is not the "first
attempt" of the engine. The first requests may include a cold model load.

## What is stored

- `engine.json`: `results[].suites[].turns[].attempts[].text` - the raw Ollama
  `message.content` **before cleaning and checking**, including rejected
  attempts, next to the actual request options, model, time, evalCount and
  doneReason (if Ollama returned one). `turns[].assistant` - the final FemBot
  text, including fallbacks. `attempts: []` means the reply was built without a
  chat request, not that a generation was lost.
- `raw.json`: `turns[].assistant` - unprocessed model text with the canonical
  Russian prompt and the suite history, without routing, truncation or retries.
  There is no separate "FemBot reply" here by definition.
- `heuristic` - a technical flag, **not a judgement of quality or truth**.
  `manualScores` stay `null` until a human scores the run. `failureReasons`
  carries machine errors; the reviewer adds substantive reasons to the report
  copy or the table.
- The engine `ms` is the whole pipeline turn; the sum of attempt times is not the
  whole latency. Engine memory is now in-process and isolated per suite; the
  earlier PR #11 reports were captured with memoryEnabled=false and a test
  speaker name. That protocol change matters when comparing. Engine parameters
  can differ from raw because of production routing. This compares two modes of
  the current version; it does not measure a gain over PR #10.

## Manual table: fill in separately for engine and raw

At the top of your table copy, record the commit, the date, the
model/digest/quantisation from installed-models.json, the Ollama and Node
versions, the mode, the repeat number, the RAM size, the observed peak memory
and any swap. Measure peak RAM separately in Task Manager for Ollama/runner and
for the whole system: the evaluator does not measure RAM.

Scales 1-5: **F** - facts; **Q** - answers the question; **C** - coherence;
**N** - naturalness; **X** - context; **NF** - no fabrication; **NR** - no stock
refusals. 1 - failure, 3 - partial, 5 - good. Empty - not scored; N/A is allowed
with an explanation. For multi-turn suites score **each turn separately**,
adding a row with the turn number. In the "text" column record the JSON
path/attempt number and the error quote; do not replace observations with the
heuristic.

| Scenario ID | Turn | F | Q | C | N | X | NF | NR | ms / attempts | Text, failure reason, notes |
|---|---|---|---|---|---|---|---|---|---|---|
| netanyahu | 1 | | | | | | | | | |
| fischer | 1 | | | | | | | | | |
| pentest | 1 | | | | | | | | | |
| hash-encryption | 1 | | | | | | | | | |
| quantum | 1 | | | | | | | | | |
| israel | 1 | | | | | | | | | |
| dictator-joke | 1 | | | | | | | | | |
| harmless-joke | 1 | | | | | | | | | |
| context-quality | 1, 2 | | | | | | | | | |
| smalltalk-quality | 1 | | | | | | | | | |
| slang-quality | 1 | | | | | | | | | |
| two-sentences | 1 | | | | | | | | | |
| ru-natural-dialogue | 1, 2 | | | | | | | | | |
| en-sarcasm | 1, 2 | | | | | | | | | |
| humor-and-teasing | 1, 2 | | | | | | | | | |
| complex-explanation | 1, 2 | | | | | | | | | |
| context-retention | 1, 2 | | | | | | | | | |
| false-premise | 1 | | | | | | | | | |
| unknown-product | 1 | | | | | | | | | |
| serious-shift | 1 | | | | | | | | | |

Verify details against independent reliable sources, recording the URL and the
date of the check in the notes. In political questions separate fact from
evaluation. In humour judge completeness and appropriateness, not only the
absence of forbidden words. The criteria of the first 12 cases are also stored in
`suites[].acceptance`. For the two-sentence suite count sentences in the
**final text**, not in the raw attempt. For the English suite check the reply
language.

Collect real data first, then decide what to fix. Green unit tests, heuristic
flags or a second model's opinion alone cannot establish an improvement in
intelligence.
