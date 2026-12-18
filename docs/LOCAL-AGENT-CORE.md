# FemBot Local Agent Core

## Runtime path

- Ollama remains local; the configured conversation model still defaults to `qwen3.5:4b`.
- `OllamaClient.chat()` forwards Ollama-native JSON Schema tool definitions and retains returned `tool_calls` in detail mode. `OllamaClient.embed()` is used only when an operator explicitly configures an already-installed embedding model.
- `AgentOrchestrator` is a single-model bounded loop: a deadline, 1–5 maximum model rounds, at most four tool calls in a round, and finite per-tool deadlines/results. No parallel agent or model judge is started.
- Current integration registers only `knowledge_search`. It is read-only and type/schema checked. There is no generic shell, process, file, or open-web tool.
- The reply engine invokes the loop only for factual/technical/current/complex routes and only if a public document is indexed. Otherwise the existing reply pipeline and quality checks remain unchanged.

## Local knowledge and access policy

`LocalKnowledgeBase` stores document metadata, bounded chunks, and optional vectors in `KNOWLEDGE_DB_PATH` (default `data/fembot-knowledge.sqlite`). It indexes chunks with SQLite FTS5. Documents are explicit inputs to `addDocument()`; there is no directory watcher, attachment ingestion, crawler, or automatic indexing.

Visibility modes are `public`, `private`, and `shared`. Direct `search({ userId })` enforces owner IDs for private rows; shared rows require owner-level access, and `removeDocument()` requires the document owner or an explicit owner authorization. The Discord tool deliberately requests `publicOnly: true`: guild replies are visible to channel members, so owner/private excerpts are never surfaced through that shared output. This keeps the UI's actual disclosure boundary stricter than the DB's direct-access API.

Embedding support is an injected callback rather than an implicit model download or dependency. In the bot, the callback verifies the exact `LOCAL_EMBEDDING_MODEL` exists in Ollama's installed model list before calling `/api/embed`. No `pull` request is issued. Empty configuration means lexical FTS5 only. Embeddings are local and stored in the same database.

## Evidence and instruction handling

Search returns excerpt text with stable document/chunk identifiers and source labels. Tool results are marked and treated as untrusted data. A deterministic source footer is assembled from actual retrieved records, not invented by the model. It identifies retrieval provenance and explicitly does not claim independent verification of each answer claim. Existing `ReplyEngine` response validation and source checks still run on the final model text.

## Operational boundaries

- `LOCAL_AGENT_ENABLED` defaults to true; set false to skip opening the agent knowledge DB and register no agent.
- `LOCAL_AGENT_MAX_STEPS` defaults to 3 and is clamped to 1–5.
- `LOCAL_AGENT_TIMEOUT_MS` defaults to 20,000 and is clamped to 1,000–60,000.
- Tool schema validation rejects extra properties, invalid types, and oversize results. Tool errors do not expose exception messages or local file paths.
- No third-party package or cloud text-generation API was introduced. No model download is automatic.
- The SQLite knowledge DB is covered by the repository's `*.sqlite` ignore rule. Back it up or remove it explicitly as a user data file.
