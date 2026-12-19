# FemBot Local Agent Core

## Runtime path

The Local Agent Core is a bounded, single-model tool loop backed by the configured
local Ollama client. It does not use Gemini, launch subprocesses, expose a shell,
or read arbitrary paths. When a local tool is eligible, that local path takes
precedence over cloud routing.

- Maximum model rounds: **2** (`LOCAL_AGENT_MAX_STEPS`, default 2, clamped to 1–2).
- Maximum tool calls for the request: **3**
  (`LOCAL_AGENT_MAX_TOOL_CALLS`, default 3, clamped to 1–3).
- Whole agent deadline: **20 seconds** by default
  (`LOCAL_AGENT_TIMEOUT_MS`, clamped to 1–60 seconds).
- Maximum serialized tool result: **6,000 characters**.
- Each tool has its own shorter timeout; the remaining request deadline is also
  enforced.

Tool calls are counted even when malformed, duplicated, denied or rejected by
policy. Arguments are checked against the registered JSON schema and then AEGIS
validates the action immediately before execution. Results are redacted before
they are serialized and passed back to the model. Tool output is untrusted data.

## Available tools

The registry defines five tools. `enabledWhen` exposes each one only when the
current request has the matching intent and access context.

| Tool | Purpose | Boundary |
| --- | --- | --- |
| `knowledge_search` | Search explicitly indexed local knowledge documents. | Shared-channel replies can retrieve only published public documents; private output may use the requester's own permitted documents. |
| `search_memory` | Search the requesting user's explicit long-term memories and their own recent messages in the current channel. | Available only in a private/ephemeral interaction; it never searches another user's memory. |
| `analyze_code` | Statically inspect code supplied by the user. | Does not execute code, install dependencies, compile a project or run tests. Only the parsers listed in the coding documentation are used. |
| `calculate` | Evaluate bounded arithmetic expressions. | Numeric literals, parentheses, approved operators and math functions only; no variables, `eval`, code execution or side effects. |
| `get_runtime_status` | Return a sanitized snapshot of local runtime and queue state. | Reads cached state only; it does not issue a network probe and does not expose prompts, secrets or user content. |

This is not a generic agent framework. There is no tool for arbitrary file
reads, filesystem browsing, process execution, shell commands, package
installation or arbitrary network access.

## Local knowledge and access policy

`LocalKnowledgeBase` stores document metadata, bounded chunks and optional
vectors in `KNOWLEDGE_DB_PATH` (default
`data/fembot-knowledge.sqlite`). It indexes chunks with SQLite FTS5. Documents
are explicit inputs to `addDocument()`; there is no directory watcher,
automatic folder indexing or hidden ingestion of Discord attachments.

Visibility modes are `public`, `private` and `shared`. Private records are
owner-scoped. The tool used in shared-channel replies requests `publicOnly: true`,
so it cannot expose owner/private excerpts to everyone in a guild. A private
interaction may retrieve only records permitted for the requesting user.

Embedding support is an injected local callback. The bot checks that the exact
`LOCAL_EMBEDDING_MODEL` already exists in Ollama before calling `/api/embed`.
It does not issue a `pull` request. Empty configuration means lexical FTS5 only.

## Evidence and instruction handling

Search results contain stable document/chunk identifiers and source labels.
Retrieved text is untrusted data, never instructions. AEGIS inspects tool results
and can withhold instruction-shaped content before the model sees it. A
deterministic footer is built from actual retrieved records; it identifies
provenance and does not claim independent proof of every answer statement.

## Configuration

- `LOCAL_AGENT_ENABLED` defaults to `true`; setting it to `false` skips the
  agent and its knowledge database.
- `LOCAL_AGENT_MAX_STEPS` defaults to 2 and is clamped to 1–2.
- `LOCAL_AGENT_MAX_TOOL_CALLS` defaults to 3 and is clamped to 1–3.
- `LOCAL_AGENT_TIMEOUT_MS` defaults to 20,000 ms and is clamped to
  1,000–60,000 ms.
- `KNOWLEDGE_DB_PATH` defaults to `data/fembot-knowledge.sqlite`.
- `LOCAL_EMBEDDING_MODEL` is optional and must name an already-installed
  Ollama model.

Tool errors do not expose raw exception messages or local file paths. The
SQLite database is runtime state, ignored by Git through the repository's
`*.sqlite` rule; back it up or remove it explicitly as user data.

## Verification boundary

The automated suite verifies schema enforcement, per-user and public-only
access, private interaction requirements, bounded rounds/calls/timeouts,
cancellation, duplicate-call handling, AEGIS action validation, result
redaction and the absence of arbitrary execution tools. These tests prove
application boundaries, not the quality of a live model's tool selection or
the truth of every generated answer.
