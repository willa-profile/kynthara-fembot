# Ollama benchmark

`scripts/benchmark.js` measures how a local Ollama model behaves on the four
prompts FemBot actually sends: Russian small talk, a Russian technical
explanation, English dialogue, and a number carried across turns.

It is a measurement tool, not a quality judge. Without `--run` it prints the
protocol and sends nothing. With `--run` it talks to one endpoint — the local
Ollama server — and prints one JSON report on stdout, with progress lines on
stderr so the report can be piped into a file.

```bash
node scripts/benchmark.js                       # protocol, no network
node scripts/benchmark.js --run                 # defaults: qwen2.5:1.5b, 4096 ctx, 3 runs
node scripts/benchmark.js --run --model qwen3.5:4b --context 8192 --runs 5 > report.json
node scripts/benchmark.js --help
```

## Why the stream parser is written here

Ollama's native `/api/chat` answers with **NDJSON** — one JSON object per line —
not with Server-Sent Events. An earlier version of this script looked for `data:`
prefixes, which never appear in an NDJSON body, so every chunk was discarded and
the script reported an empty answer with null timings while still exiting 0.

The current reader treats the stream as what it is:

| Case | Handling |
|---|---|
| Arbitrary network chunk boundaries | text is buffered and split on newlines; a partial line waits for the next chunk |
| A multi-byte character split across chunks | `TextDecoder` with `stream: true` holds the partial sequence |
| Truncated multi-byte character at the end | the final `decode()` flush raises `invalid-utf8` |
| LF and CRLF | the trailing `\r` is removed before parsing |
| Last line without a trailing newline | the buffer is parsed after the flush |
| Several content chunks | concatenated in arrival order |
| `done: true` statistics | kept: `eval_count`, `eval_duration`, `prompt_eval_count`, `load_duration`, `total_duration` |
| `{"error": "..."}` object | reported as `ollama-error` (or `model-missing` when it says so) |
| Invalid JSON | `invalid-json` with the line number and an 80-character excerpt |
| `data:` prefix (SSE framing) | `invalid-ndjson`, named explicitly |
| Empty stream | no completion object → `stream-incomplete` |
| Data after `done: true` | `stream-after-completion` |
| Long line / large response | `stream-line-too-long` (1 MiB) / `stream-too-large` (16 MiB) |
| Wrong `Content-Type` | `invalid-content-type`; only `application/x-ndjson` is accepted, MIME parameters allowed |

A run that does not end with a valid completion object is a failure. It never
becomes a measurement of zero, and it never counts as a passed run.

Redirects are not followed (`redirect: 'manual'`): a 30x answer is a
`redirect-refused` error, because following it would send the prompts somewhere
other than the configured endpoint.

## Cold start

`POST /api/generate` with an empty prompt and `keep_alive: 0` is the documented
unload. The script checks the HTTP status and the body, then asks `/api/ps`
(three attempts, 250 ms apart) whether the model really left memory:

| Status | Meaning |
|---|---|
| `confirmed-cold` | unload answered and `/api/ps` no longer lists the model |
| `unverified-cold` | unload answered but `/api/ps` could not be read |
| `unload-failed` | unload was refused/errored, or the model is still listed |

Only `confirmed-cold` sets `coldMeasurementValid: true`. A warm run is never
described as cold: the flag travels with the numbers.

## Options

| Option | Default | Accepted range |
|---|---|---|
| `--run` | off | flag; without it nothing is sent |
| `--model <name>` | `qwen2.5:1.5b` | Ollama model id |
| `--context <n>` | `4096` | 128 – 262144 (`num_ctx`) |
| `--runs <n>` | `3` | 1 – 20 warm runs per scenario |
| `--threads <n>` | `0` | 0 – 256 (`num_thread`, 0 lets Ollama decide) |
| `--predict <n>` | `220` | 1 – 8192 (`num_predict`) |
| `--seed <n>` | `20260101` | 0 – 4294967295 (`seed`) |
| `--timeout <ms>` | `120000` | 1000 – 900000 per request |
| `--hardware-label <text>` | none | up to 80 characters, copied into the report |
| `--allow-remote` | off | required when `OLLAMA_URL` is not loopback |
| `--help` | off | prints usage, exits 0 |

`--option=value` is accepted as well as `--option value`. Whole numbers only:
`abc`, `-1`, `2.5`, `1e9`, `NaN` and `Infinity` are rejected, as are missing
values, unknown options and stray arguments.

**Invalid configuration exits 2 before the first request.** A typo in a flag can
never produce half a benchmark.

## Endpoint and privacy

- The endpoint comes from `OLLAMA_URL`, default `http://127.0.0.1:11434`.
- Embedded credentials (`http://user:pass@host`), query strings and fragments are
  refused: `endpoint-credentials` and `endpoint-invalid`.
- A non-loopback endpoint needs `--allow-remote` (`endpoint-remote` otherwise).
- The report shows a loopback origin as it is and a remote endpoint as
  `remote-endpoint (host redacted)` — never a host name, LAN address or port.
- The script reads no `.env`, no token, no cloud key, and sends nothing except
  the four prompts to that one endpoint. No telemetry, no analytics, no updates.
- RAM peak and CPU load are `null` by design: Node cannot measure the Ollama
  process reliably. Measure them on the target machine and store them beside the
  report. `--hardware-label` exists so the machine is named deliberately instead
  of shipping a fingerprint baked into the source.

## Statistics

Every warm run is evaluated on its own and kept. The report gives medians, the
number of measurements behind each median, and the minimum/maximum:

- full-answer latency (ms),
- time to first token (ms),
- tokens per second, as Ollama reports it (`eval_count / eval_duration`),
- tokens per second, as measured on the wall clock (`eval_count` over the
  interval between the first token and the end).

A missing metric is missing, not zero: it does not enter the median and it is not
counted. `count` next to each median says how many measurements existed, so
`median: null, count: 0` and `median: 0, count: 3` stay distinguishable.

Per scenario the report states passed runs, failed runs, total runs and the pass
ratio, plus an explicit `reason` for every failure (`http-error`, `timeout`,
`empty-response`, `heuristic-failed`, …).

## Reproducibility

Two settings decide whether one run can be compared with the next, and both are
written into the report rather than left to the reader:

- `temperature` is fixed at `0.4` for every model and every scenario.
- `seed` defaults to `20260101` and can be changed with `--seed`. Ollama's sampler
  is seeded, so a repeated run of the same build on the same machine produces the
  same answers unless the model or the runtime changes.

Both appear in `protocol` in the JSON output and in the printed protocol. A
result quoted without them is not comparable with another run, which is why the
test suite asserts both fields.

Model identifiers are used exactly as typed: `--model qwen3.5:4b` is not silently
turned into `qwen3` or `qwen3:latest`. The only aliasing applied is that
`:latest` and the bare name are treated as the same model when the script asks
`/api/ps` whether the model really left memory, because that is how Ollama
reports them.

## Scenarios and their heuristics

| id | Prompt | Heuristic |
|---|---|---|
| `ru-casual` | Russian small talk | answer is 6 – 300 characters |
| `ru-technical` | Russian explanation of `num_ctx` | mentions context/tokens, longer than 40 characters |
| `en-dialogue` | English dialogue | mentions the situation, longer than 20 characters |
| `multi-turn-recall` | number given two turns earlier | the number appears in the answer |

`multi-turn-recall` was called `long-context` before. Four turns are not a long
context; the scenario tests whether the model still holds a value, and the name
now says so.

The checks are heuristics about the text. None of them verifies a fact, and the
report never claims that it does.

The Russian prompts are runtime test fixtures: they are what the bot is asked,
and the file is listed in `scripts/english-only-exceptions.json` with that
reason. Developer text in the script, the tests and this document stays English.

## Node runtime

The script compares `process.versions.node` with the `engines.node` range in
`package.json` and reports `runtime: { node, required, supported }`. A version
outside the range produces a warning on stderr and `supported: false` in the
report; the run itself continues, so an owner can still measure an older machine.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | the run completed and every scenario produced at least one measurement |
| 1 | Ollama failed, a stream was invalid, or a scenario produced no measurement |
| 2 | the command line or the endpoint configuration is invalid (no request sent) |

With exit code 1 the report is still printed, so the failure is visible in JSON
rather than only in a message.

## What this does not measure

- Factual correctness, personality quality or conversation quality: the checks
  are heuristics and the report says so.
- RAM peak and CPU load: `null`, deliberately.
- Anything about a model that is not installed: a missing model is
  `model-missing`, not a slow answer.
- Anything over the network beyond the configured endpoint, including redirects.

A synthetic example of the report shape lives in
[`sample-output.synthetic.json`](sample-output.synthetic.json). It is labelled
`synthetic: true` and contains invented numbers; no live measurement is claimed.
