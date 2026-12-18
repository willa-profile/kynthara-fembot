'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const MAX_DOCUMENT_CHARS = 200_000;
const MAX_CHUNK_CHARS = 1000;
const DEFAULT_DB_PATH = path.resolve(process.cwd(), 'data', 'fembot-knowledge.sqlite');

function splitAtBoundary(value, maxChars) {
  let cut = Math.min(maxChars, value.length);
  if (cut < value.length) {
    const newline = value.lastIndexOf('\n', cut);
    const whitespace = value.lastIndexOf(' ', cut);
    const boundary = Math.max(newline, whitespace);
    if (boundary > Math.floor(maxChars * 0.55)) cut = boundary;
  }
  const part = value.slice(0, cut).trimEnd();
  const rest = value.slice(cut).trimStart();
  return { part: part || value.slice(0, maxChars), rest };
}

function documentBlocks(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
  const blocks = [];
  let section = 'Document';
  let buffer = [];
  let startLine = 1;
  const flush = (endLine) => {
    if (buffer.length) blocks.push({ text: buffer.join('\n'), section, startLine, endLine });
    buffer = [];
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      flush(i);
      section = heading[2].replace(/\s+/g, ' ').trim().slice(0, 160) || 'Section';
      buffer = [line.trim()];
      startLine = i + 1;
    } else if (!line.trim()) {
      flush(i);
      startLine = i + 2;
    } else {
      if (!buffer.length) startLine = i + 1;
      buffer.push(line);
    }
  }
  flush(lines.length);
  return blocks;
}

function splitDocumentChunks(text, maxChars = MAX_CHUNK_CHARS) {
  const chunks = [];
  let current = null;
  const flush = () => { if (current?.text) chunks.push(current); current = null; };
  for (const block of documentBlocks(text)) {
    let remaining = block.text;
    let line = block.startLine;
    while (remaining.length > maxChars) {
      const { part, rest } = splitAtBoundary(remaining, maxChars);
      flush();
      const lineCount = Math.max(1, part.split('\n').length);
      chunks.push({ text: part, section: block.section, startLine: line, endLine: line + lineCount - 1 });
      line += (remaining.slice(0, remaining.length - rest.length).match(/\n/g) ?? []).length;
      remaining = rest;
    }
    if (!remaining) continue;
    const lineCount = Math.max(1, remaining.split('\n').length);
    if (current && current.section === block.section && current.text.length + remaining.length + 2 <= maxChars) {
      current.text += `\n\n${remaining}`;
      current.endLine = line + lineCount - 1;
    } else {
      flush();
      current = { text: remaining, section: block.section, startLine: line, endLine: line + lineCount - 1 };
    }
  }
  flush();
  return chunks;
}

function splitChunks(text, maxChars = MAX_CHUNK_CHARS) {
  return splitDocumentChunks(text, maxChars).map((chunk) => chunk.text);
}

function cosineSimilarity(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length === 0 || left.length !== right.length) return 0;
  let dot = 0, leftNorm = 0, rightNorm = 0;
  for (let i = 0; i < left.length; i += 1) {
    const a = Number(left[i]), b = Number(right[i]);
    if (!Number.isFinite(a) || !Number.isFinite(b)) return 0;
    dot += a * b; leftNorm += a * a; rightNorm += b * b;
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

function visibleTo(row, { userId = '', isOwner = false, publicOnly = false } = {}) {
  if (publicOnly) return row.visibility === 'public';
  if (row.visibility === 'public') return true;
  if (!userId) return false;
  if (row.owner_id === String(userId)) return true;
  return row.visibility === 'shared' && isOwner;
}

function contentHash(text) {
  const canonical = String(text ?? '').replace(/\r\n?/g, '\n').trim();
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * One line of internal diagnostics for a failed search stage.
 *
 * Kept short and control-character free, and never built from the query: a
 * message that quotes a search term would carry one user's data into another
 * user's log line once it left this call.
 */
function diagnosticText(error, query = '') {
  const raw = String(error?.message ?? error)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  // A provider that echoes its input would put the caller's search terms in the
  // log line. The message is replaced rather than scrubbed: a partially masked
  // diagnostic is worse than none, and the code still says what failed.
  const terms = String(query ?? '').toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  if (terms.length > 0) {
    const lowered = raw.toLowerCase();
    if (terms.some((term) => lowered.includes(term))) return `[message withheld: it repeated the query; ${error?.name ?? 'Error'}]`;
  }
  return raw;
}

class LocalKnowledgeBase {
  constructor({ dbPath = DEFAULT_DB_PATH, embed = null, now = Date.now } = {}) {
    const { DatabaseSync } = require('node:sqlite');
    this.dbPath = path.resolve(dbPath);
    this.embed = typeof embed === 'function' ? embed : null;
    this.now = typeof now === 'function' ? now : Date.now;
    fs.mkdirSync(path.dirname(this.dbPath), { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_documents (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', owner_id TEXT NOT NULL DEFAULT '',
        visibility TEXT NOT NULL CHECK (visibility IN ('private','shared','public')),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS knowledge_chunks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL REFERENCES knowledge_documents(id) ON DELETE CASCADE,
        ordinal INTEGER NOT NULL, content TEXT NOT NULL, embedding TEXT, UNIQUE(document_id, ordinal)
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(content, document_id UNINDEXED, chunk_id UNINDEXED, tokenize='unicode61');
      CREATE INDEX IF NOT EXISTS knowledge_documents_owner ON knowledge_documents(owner_id, visibility);
    `);
    this.migrateSchema();
    // Every search filters on status='indexed'. Without an index that is a full
    // table scan on each query, before visibility is even evaluated. Created
    // after the migration because `status` is itself a migrated column.
    this.db.exec("CREATE INDEX IF NOT EXISTS knowledge_documents_status ON knowledge_documents(status)");
  }

  migrateSchema() {
    const addColumn = (table, name, declaration) => {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all();
      if (!columns.some((column) => column.name === name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);
    };
    addColumn('knowledge_documents', 'content_hash', "TEXT NOT NULL DEFAULT ''");
    addColumn('knowledge_documents', 'file_type', "TEXT NOT NULL DEFAULT 'txt'");
    addColumn('knowledge_documents', 'media_type', "TEXT NOT NULL DEFAULT 'text/plain'");
    addColumn('knowledge_documents', 'size_bytes', 'INTEGER NOT NULL DEFAULT 0');
    addColumn('knowledge_documents', 'status', "TEXT NOT NULL DEFAULT 'indexed'");
    addColumn('knowledge_chunks', 'section', "TEXT NOT NULL DEFAULT 'Document'");
    addColumn('knowledge_chunks', 'start_line', 'INTEGER NOT NULL DEFAULT 1');
    addColumn('knowledge_chunks', 'end_line', 'INTEGER NOT NULL DEFAULT 1');
    this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS knowledge_documents_owner_hash ON knowledge_documents(owner_id, content_hash) WHERE content_hash <> '';");
  }

  async addDocument({ id, title, text, source = '', ownerId = '', visibility = 'private', fileType = '', mediaType = 'text/plain', signal = null } = {}) {
    const content = String(text ?? '').replace(/\r\n?/g, '\n').trim();
    const cleanTitle = String(title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!content || content.length > MAX_DOCUMENT_CHARS) throw new TypeError(`Document text must be 1-${MAX_DOCUMENT_CHARS} characters`);
    if (!cleanTitle) throw new TypeError('Document title is required');
    if (!['private', 'shared', 'public'].includes(visibility)) throw new TypeError('Invalid document visibility');
    if (visibility !== 'public' && !String(ownerId)) throw new TypeError('Private/shared documents require an owner ID');
    const docId = String(id ?? crypto.randomUUID()).slice(0, 100);
    if (!/^[\p{L}\p{N}_.:-]{1,100}$/u.test(docId)) throw new TypeError('Document ID may contain only letters, numbers, dot, underscore, colon, and hyphen');
    const cleanSource = String(source).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160);
    const cleanFileType = String(fileType || path.extname(cleanTitle).slice(1) || 'txt').toLowerCase().replace(/[^a-z0-9+#-]/g, '').slice(0, 24) || 'txt';
    const cleanMediaType = String(mediaType || 'text/plain').toLowerCase().replace(/[^a-z0-9.+/-]/g, '').slice(0, 80) || 'text/plain';
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    const hash = contentHash(content);
    const existing = this.db.prepare('SELECT id,title FROM knowledge_documents WHERE owner_id=? AND content_hash=? AND id<>? LIMIT 1').get(String(ownerId), hash, docId);
    if (existing) return { id: existing.id, title: existing.title, chunks: 0, visibility, duplicate: true };

    const chunks = splitDocumentChunks(content);
    const embeddings = [];
    if (this.embed) {
      for (let index = 0; index < chunks.length; index += 32) {
        if (signal?.aborted) throw Object.assign(new Error('Document indexing cancelled'), { code: 'KNOWLEDGE_CANCELLED' });
        const group = chunks.slice(index, index + 32);
        const batch = await this.embed(group.map((chunk) => chunk.text), { signal });
        if (!Array.isArray(batch) || batch.length !== group.length || batch.some((vector) => !Array.isArray(vector))) {
          throw new TypeError('Embedding callback must return one vector per input chunk');
        }
        embeddings.push(...batch);
      }
    } else embeddings.push(...chunks.map(() => null));

    const now = this.now();
    let duplicate = null;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      duplicate = this.db.prepare('SELECT id,title FROM knowledge_documents WHERE owner_id=? AND content_hash=? AND id<>? LIMIT 1').get(String(ownerId), hash, docId) ?? null;
      if (!duplicate) {
        this.db.prepare(`INSERT INTO knowledge_documents
          (id,title,source,owner_id,visibility,created_at,updated_at,content_hash,file_type,media_type,size_bytes,status)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,'indexed')
          ON CONFLICT(id) DO UPDATE SET title=excluded.title,source=excluded.source,owner_id=excluded.owner_id,
            visibility=excluded.visibility,updated_at=excluded.updated_at,content_hash=excluded.content_hash,
            file_type=excluded.file_type,media_type=excluded.media_type,size_bytes=excluded.size_bytes,status='indexed'`)
          .run(docId, cleanTitle, cleanSource, String(ownerId), visibility, now, now, hash, cleanFileType, cleanMediaType, sizeBytes);
        this.db.prepare('DELETE FROM knowledge_fts WHERE document_id=?').run(docId);
        this.db.prepare('DELETE FROM knowledge_chunks WHERE document_id=?').run(docId);
        const addChunk = this.db.prepare('INSERT INTO knowledge_chunks (document_id,ordinal,content,embedding,section,start_line,end_line) VALUES (?,?,?,?,?,?,?)');
        const addFts = this.db.prepare('INSERT INTO knowledge_fts (content,document_id,chunk_id) VALUES (?,?,?)');
        chunks.forEach((chunk, ordinal) => {
          const vector = Array.isArray(embeddings[ordinal]) ? JSON.stringify(embeddings[ordinal]) : null;
          const result = addChunk.run(docId, ordinal, chunk.text, vector, chunk.section, chunk.startLine, chunk.endLine);
          addFts.run(chunk.text, docId, String(result.lastInsertRowid));
        });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (duplicate) return { id: duplicate.id, title: duplicate.title, chunks: 0, visibility, duplicate: true, lexical: true, semantic: Boolean(this.embed) };
    // `indexed` describes the lexical index, which is always written. Whether the
    // semantic index exists too is a separate fact and is reported separately:
    // an announcement that covers only part of the pipeline is a false claim.
    return { id: docId, title: cleanTitle, chunks: chunks.length, visibility, duplicate: false, status: 'indexed', lexical: true, semantic: Boolean(this.embed) };
  }

  /**
   * How many indexed documents one owner holds. Used to keep a single user from
   * growing the database without limit; duplicates never reach this count
   * because addDocument returns the existing document instead of inserting one.
   */
  countDocuments({ ownerId = '' } = {}) {
    if (!String(ownerId)) return 0;
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM knowledge_documents WHERE owner_id=?').get(String(ownerId))?.n) || 0;
  }

  /** Total rows, for quota decisions that must consider the whole database. */
  totalDocuments() {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM knowledge_documents').get()?.n) || 0;
  }

  /**
   * Ownership metadata only - no title, no text, no visibility.
   *
   * Used by the command layer to make its own authorization decision before it
   * asks for a change, so a caller cannot reach a write without having been
   * checked twice. Returns null when the document does not exist, which is the
   * same answer the command gives for "exists but is not yours".
   */
  documentOwnership(id) {
    const docId = String(id ?? '').trim();
    if (!docId) return null;
    const row = this.db.prepare('SELECT id, owner_id FROM knowledge_documents WHERE id=?').get(docId);
    if (!row) return null;
    return { id: row.id, ownerId: String(row.owner_id ?? '') };
  }

  hasDocuments({ userId = '', isOwner = false, publicOnly = false } = {}) {
    return this.db.prepare('SELECT id,title,source,owner_id,visibility FROM knowledge_documents WHERE status=?').all('indexed')
      .some((row) => visibleTo(row, { userId, isOwner, publicOnly }));
  }

  listDocuments({ userId = '', isOwner = false } = {}) {
    const docs = this.db.prepare(`SELECT d.id,d.title,d.source,d.owner_id,d.visibility,d.created_at,d.updated_at,d.file_type,d.media_type,d.size_bytes,d.status,
      (SELECT COUNT(*) FROM knowledge_chunks c WHERE c.document_id=d.id) AS chunk_count
      FROM knowledge_documents d ORDER BY d.updated_at DESC LIMIT 500`).all();
    return docs.filter((row) => visibleTo(row, { userId, isOwner })).map((row) => ({
      id: row.id, title: row.title, source: row.source, ownerId: row.owner_id, visibility: row.visibility,
      createdAt: row.created_at, updatedAt: row.updated_at, fileType: row.file_type,
      mediaType: row.media_type, sizeBytes: row.size_bytes, status: row.status, chunks: row.chunk_count,
    }));
  }

  /**
   * Search with a typed result instead of shared mutable state.
   *
   * The old contract was `search()` returning an array and leaving the failure in
   * `this.lastSearchError` for the caller to read afterwards. That field belongs
   * to the service, not to the call: with two users searching at once, the second
   * search cleared it before the first read it, and a semantic-index failure in
   * one conversation could be reported to a different person asking a different
   * question. Nothing about user A's request may be observable by user B, and a
   * field on the service is observable by everyone.
   *
   * The result:
   *   { ok, results, stages: { lexical, semantic, embedding },
   *     error: null | { code, stages, message } }
   *
   * `error.code` is what the command layer reasons about. `error.message` is
   * internal diagnostics for the log, kept out of the user's reply - and it never
   * contains the query or any retrieved text, because a search term is the
   * caller's data and may belong to somebody else.
   */
  async searchDetailed({ query, userId = '', isOwner = false, publicOnly = false, limit = 5, signal = null } = {}) {
    const stages = { lexical: false, semantic: false, embedding: Boolean(this.embed) };
    const problems = [];
    const terms = String(query ?? '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
    if (!terms.length) return { ok: true, results: [], stages, error: null, empty: 'no-terms' };

    const size = Math.max(1, Math.min(10, Number(limit) || 5));
    const allowed = this.db.prepare("SELECT id,title,source,owner_id,visibility FROM knowledge_documents WHERE status='indexed'").all()
      .filter((row) => visibleTo(row, { userId, isOwner, publicOnly }));
    if (!allowed.length) return { ok: true, results: [], stages, error: null, empty: 'not-visible' };

    const byId = new Map(allowed.map((doc) => [doc.id, doc]));
    const allowedIds = allowed.map((doc) => doc.id);
    const placeholders = allowedIds.map(() => '?').join(',');
    const match = [...new Set(terms)].slice(0, 12).map((term) => `"${term.replace(/"/g, '""')}"*`).join(' OR ');

    let lexical = [];
    try {
      lexical = this.db.prepare(`SELECT c.id AS chunk_id,c.document_id,c.ordinal,c.content,c.section,c.start_line,c.end_line
        FROM knowledge_fts f JOIN knowledge_chunks c ON c.id=CAST(f.chunk_id AS INTEGER)
        WHERE knowledge_fts MATCH ? AND c.document_id IN (${placeholders}) ORDER BY bm25(knowledge_fts) LIMIT ?`)
        .all(match, ...allowedIds, Math.min(100, size * 20));
      stages.lexical = true;
    } catch (error) {
      lexical = [];
      problems.push({ stage: 'lexical', code: 'KNOWLEDGE_SEARCH_LEXICAL_FAILED', message: diagnosticText(error, query) });
    }

    const lexicalRanks = new Map(lexical.map((row, index) => [row.chunk_id, index + 1]));
    let semantic = [];
    if (this.embed) {
      try {
        const vector = await this.embed(String(query).slice(0, 2000), { signal });
        if (Array.isArray(vector)) {
          const rows = this.db.prepare(`SELECT id,document_id,ordinal,content,section,start_line,end_line,embedding FROM knowledge_chunks
            WHERE embedding IS NOT NULL AND document_id IN (${placeholders}) ORDER BY id DESC LIMIT 2000`).all(...allowedIds);
          semantic = rows.map((row) => ({ row, similarity: cosineSimilarity(vector, JSON.parse(row.embedding)) }))
            .filter((item) => item.similarity >= 0.35)
            .sort((a, b) => b.similarity - a.similarity)
            .slice(0, Math.min(100, size * 20));
          stages.semantic = true;
        }
      } catch (error) {
        semantic = [];
        problems.push({ stage: 'semantic', code: 'KNOWLEDGE_SEARCH_SEMANTIC_FAILED', message: diagnosticText(error, query) });
      }
    }

    const semanticRanks = new Map(semantic.map((item, index) => [item.row.id, { rank: index + 1, score: item.similarity }]));
    const candidates = new Map();
    for (const row of lexical) candidates.set(row.chunk_id, row);
    for (const item of semantic) candidates.set(item.row.id, item.row);
    const results = [...candidates.values()].map((row) => {
      const document = byId.get(row.document_id);
      if (!document) return null;
      const lexicalRank = lexicalRanks.get(row.chunk_id ?? row.id) ?? null;
      const semanticHit = semanticRanks.get(row.chunk_id ?? row.id) ?? null;
      const score = (lexicalRank ? 1 / (60 + lexicalRank) : 0) + (semanticHit ? 1 / (60 + semanticHit.rank) : 0);
      return {
        documentId: document.id, title: document.title, source: document.source || null,
        chunkId: row.chunk_id ?? row.id, chunk: row.ordinal, section: row.section || 'Document',
        startLine: row.start_line, endLine: row.end_line, text: row.content,
        score, lexicalRank, semanticScore: semanticHit?.score ?? null,
      };
    }).filter((item) => item && item.score > 0).sort((a, b) => b.score - a.score).slice(0, size);

    const error = problems.length
      ? {
        code: problems[0].code,
        stages: problems.map((problem) => problem.stage),
        message: problems.map((problem) => `${problem.stage}: ${problem.message}`).join('; ').slice(0, 400),
      }
      : null;
    return { ok: problems.length === 0, results, stages, error };
  }

  /** Array-returning facade kept for callers that only want the hits. */
  async search(options = {}) {
    const detailed = await this.searchDetailed(options);
    return detailed.results;
  }

  getDocument(id, { userId = '', isOwner = false } = {}) {
    const row = this.db.prepare('SELECT id,title,source,owner_id,visibility,created_at,updated_at,file_type,media_type,size_bytes,status FROM knowledge_documents WHERE id=?').get(String(id));
    if (!row || !visibleTo(row, { userId, isOwner })) return null;
    return { id: row.id, title: row.title, source: row.source, ownerId: row.owner_id, visibility: row.visibility, createdAt: row.created_at, updatedAt: row.updated_at, fileType: row.file_type, mediaType: row.media_type, sizeBytes: row.size_bytes, status: row.status };
  }

  /**
   * Changes a document's visibility, with ownership checked inside the same
   * transaction that performs the change.
   *
   * Three things the old version did not do:
   *
   *   1. It read the owner with one statement and wrote with another, so the row
   *      could be deleted or handed to another owner in between; the write now
   *      carries `AND owner_id = ?` and only commits when exactly one row moved.
   *   2. It treated "owner is the empty string" as ownership, because '' === ''
   *      for a caller without an id. Owner metadata that is missing now fails
   *      closed - a document nobody can prove they own cannot be published.
   *   3. It returned a bare boolean, so the command could not tell "not yours"
   *      from "not found" from "publishing is not allowed for you". Callers get a
   *      code; the boolean survives as a facade.
   */
  setVisibilityResult(id, visibility, { userId = '', isOwner = false, canPublish = false } = {}) {
    if (!['private', 'shared', 'public'].includes(visibility)) throw new TypeError('Invalid document visibility');
    const docId = String(id ?? '').trim();
    if (!docId) return { ok: false, code: 'NOT_FOUND' };

    let outcome = { ok: false, code: 'NOT_FOUND' };
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare('SELECT owner_id, visibility FROM knowledge_documents WHERE id=?').get(docId);
      if (!row) {
        outcome = { ok: false, code: 'NOT_FOUND' };
      } else {
        const ownerId = String(row.owner_id ?? '').trim();
        const callerId = String(userId ?? '').trim();
        const owns = Boolean(callerId) && callerId === ownerId;
        if (!ownerId) {
          outcome = { ok: false, code: 'OWNERSHIP_UNKNOWN' };
        } else if (!owns && !isOwner) {
          outcome = { ok: false, code: 'NOT_OWNER' };
        } else if (visibility === 'public' && !canPublish) {
          outcome = { ok: false, code: 'PUBLISH_FORBIDDEN' };
        } else {
          const updated = this.db.prepare('UPDATE knowledge_documents SET visibility=?, updated_at=? WHERE id=? AND owner_id=?')
            .run(visibility, this.now(), docId, ownerId);
          outcome = Number(updated?.changes) === 1
            ? { ok: true, code: 'OK', previousVisibility: row.visibility, ownerId }
            : { ok: false, code: 'CONFLICT' };
        }
      }
      this.db.exec(outcome.ok ? 'COMMIT' : 'ROLLBACK');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
      throw error;
    }
    return outcome;
  }

  setVisibility(id, visibility, options = {}) {
    return this.setVisibilityResult(id, visibility, options).ok;
  }

  /**
   * Deletes a document, its chunks and its FTS rows - and proves it.
   *
   * The ownership check moved inside the transaction for the same reason as
   * `setVisibilityResult`, and a document with no owner id is refused rather than
   * matching a caller who also has no id.
   */
  removeDocument(id, { userId = '', isOwner = false } = {}) {
    const docId = String(id ?? '').trim();
    if (!docId) return false;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const document = this.db.prepare('SELECT owner_id FROM knowledge_documents WHERE id=?').get(docId);
      const ownerId = String(document?.owner_id ?? '').trim();
      const callerId = String(userId ?? '').trim();
      const allowed = Boolean(document) && Boolean(ownerId) && (callerId === ownerId || isOwner);
      if (!allowed) {
        this.db.exec('ROLLBACK');
        return false;
      }
      this.db.prepare('DELETE FROM knowledge_fts WHERE document_id=?').run(docId);
      this.db.prepare('DELETE FROM knowledge_documents WHERE id=?').run(docId);
      // Prove the cascade before committing: chunks and their embeddings must be
      // gone, or the caller would report a complete deletion that is not complete.
      const leftoverChunks = this.db.prepare('SELECT COUNT(*) AS n FROM knowledge_chunks WHERE document_id=?').get(docId)?.n ?? 0;
      const leftoverFts = this.db.prepare('SELECT COUNT(*) AS n FROM knowledge_fts WHERE document_id=?').get(docId)?.n ?? 0;
      const leftoverDoc = this.db.prepare('SELECT COUNT(*) AS n FROM knowledge_documents WHERE id=?').get(docId)?.n ?? 0;
      if (leftoverChunks || leftoverFts || leftoverDoc) {
        throw Object.assign(new Error('Document removal was incomplete; nothing was deleted'), {
          code: 'KNOWLEDGE_DELETE_INCOMPLETE',
          leftovers: { chunks: leftoverChunks, fts: leftoverFts, document: leftoverDoc },
        });
      }
      this.db.exec('COMMIT');
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch { /* the transaction is already gone */ }
      throw error;
    }
    return true;
  }

  close() { this.db?.close(); this.db = null; }
}

module.exports = { DEFAULT_DB_PATH, LocalKnowledgeBase, MAX_CHUNK_CHARS, MAX_DOCUMENT_CHARS, contentHash, cosineSimilarity, documentBlocks, splitChunks, splitDocumentChunks, visibleTo };
