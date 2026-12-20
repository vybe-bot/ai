import type { DatabaseSync } from "node:sqlite";
import type {
  AIStoreDocs,
  StoredChunkInput,
  StoredChunkMatch,
  StoredDocument,
} from "./index.js";

const KEYWORD_ONLY_PREFIX = "kb_keyword_only:";
const DEFAULT_KEYWORD_ONLY_COOLDOWN_MS = 10 * 60 * 1000;
const CJK_REGEX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const FTS5_OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);

function parseFtsTokens(ftsQuery: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  const re = /"((?:[^"]|"")*)"|([^\s()]+)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(ftsQuery)) !== null) {
    const raw = match[1] !== undefined ? match[1].replace(/""/g, '"') : match[2];
    if (!raw || (match[1] === undefined && FTS5_OPERATORS.has(raw))) {
      continue;
    }
    if (!seen.has(raw)) {
      seen.add(raw);
      tokens.push(raw);
    }
  }
  return tokens;
}

function quoteFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

function blobToFloat32Array(
  blob: Uint8Array | Buffer | null | undefined,
): Float32Array | null {
  if (!blob || blob.byteLength === 0 || blob.byteLength % 4 !== 0) {
    return null;
  }
  const copy = new Uint8Array(blob.byteLength);
  copy.set(blob);
  return new Float32Array(copy.buffer);
}

function float32ToBlob(embedding: Float32Array | null): Uint8Array | null {
  if (!embedding || embedding.length === 0) {
    return null;
  }
  return new Uint8Array(
    embedding.buffer,
    embedding.byteOffset,
    embedding.byteLength,
  );
}

function parseMetadata(
  metadataJson: string | null,
): Record<string, unknown> | undefined {
  if (!metadataJson) return undefined;
  return JSON.parse(metadataJson) as Record<string, unknown>;
}

export function createSqliteDocsStore(db: DatabaseSync): AIStoreDocs {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS ai_documents (
      namespace TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT,
      source TEXT,
      metadata_json TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (namespace, id)
    );

    CREATE TABLE IF NOT EXISTS ai_chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      namespace TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      ord INTEGER NOT NULL,
      text TEXT NOT NULL,
      embedding BLOB NULL
    );

    CREATE INDEX IF NOT EXISTS ai_documents_evict_idx ON ai_documents(
      namespace,
      CASE WHEN json_type(metadata_json, '$.priority') IN ('integer', 'real')
           THEN json_extract(metadata_json, '$.priority')
           ELSE 0 END,
      CASE WHEN json_type(metadata_json, '$.timestamp') IN ('integer', 'real')
           THEN json_extract(metadata_json, '$.timestamp')
           ELSE created_at END
    );

    CREATE INDEX IF NOT EXISTS ai_chunks_ns_doc_idx
      ON ai_chunks(namespace, doc_id, ord);

    CREATE VIRTUAL TABLE IF NOT EXISTS ai_chunks_fts USING fts5(text);

    CREATE VIRTUAL TABLE IF NOT EXISTS ai_chunks_fts_trigram USING fts5(text, tokenize='trigram');
  `);

  const trigramCountRow = db
    .prepare("SELECT COUNT(*) AS cnt FROM ai_chunks_fts_trigram")
    .get() as { cnt?: number } | undefined;
  if (Number(trigramCountRow?.cnt ?? 0) === 0) {
    const chunkCountRow = db
      .prepare("SELECT COUNT(*) AS cnt FROM ai_chunks")
      .get() as { cnt?: number } | undefined;
    if (Number(chunkCountRow?.cnt ?? 0) > 0) {
      db.exec(
        "INSERT INTO ai_chunks_fts_trigram(rowid, text) SELECT id, text FROM ai_chunks;",
      );
    }
  }

  const deleteFtsForDocStmt = db.prepare(
    "DELETE FROM ai_chunks_fts WHERE rowid IN (SELECT id FROM ai_chunks WHERE namespace = ? AND doc_id = ?)",
  );
  const deleteTrigramFtsForDocStmt = db.prepare(
    "DELETE FROM ai_chunks_fts_trigram WHERE rowid IN (SELECT id FROM ai_chunks WHERE namespace = ? AND doc_id = ?)",
  );
  const deleteChunksForDocStmt = db.prepare(
    "DELETE FROM ai_chunks WHERE namespace = ? AND doc_id = ?",
  );
  const upsertDocStmt = db.prepare(`
    INSERT INTO ai_documents (namespace, id, title, source, metadata_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(namespace, id) DO UPDATE SET
      title = excluded.title,
      source = excluded.source,
      metadata_json = excluded.metadata_json
  `);
  const insertChunkStmt = db.prepare(
    "INSERT INTO ai_chunks (namespace, doc_id, ord, text, embedding) VALUES (?, ?, ?, ?, ?)",
  );
  const insertFtsStmt = db.prepare(
    "INSERT INTO ai_chunks_fts (rowid, text) VALUES (?, ?)",
  );
  const insertTrigramFtsStmt = db.prepare(
    "INSERT INTO ai_chunks_fts_trigram (rowid, text) VALUES (?, ?)",
  );
  const deleteDocStmt = db.prepare(
    "DELETE FROM ai_documents WHERE namespace = ? AND id = ?",
  );
  const listDocsStmt = db.prepare(`
    SELECT namespace, id, title, source, metadata_json, created_at
    FROM ai_documents
    WHERE namespace = ?
    ORDER BY created_at DESC, id ASC
    LIMIT ? OFFSET ?
  `);
  const listForEvictionStmt = db.prepare(`
    SELECT namespace, id, title, source, metadata_json, created_at
    FROM ai_documents
    WHERE namespace = ?
    ORDER BY CASE WHEN json_type(metadata_json, '$.priority') IN ('integer', 'real')
                  THEN json_extract(metadata_json, '$.priority')
                  ELSE 0 END ASC,
             CASE WHEN json_type(metadata_json, '$.timestamp') IN ('integer', 'real')
                  THEN json_extract(metadata_json, '$.timestamp')
                  ELSE created_at END ASC,
             id ASC
    LIMIT ?
  `);
  const countDocsStmt = db.prepare(
    "SELECT COUNT(*) AS cnt FROM ai_documents WHERE namespace = ?",
  );
  const docSingleBytesStmt = db.prepare(`
    SELECT COALESCE(LENGTH(CAST(title AS BLOB)), 0) + COALESCE(LENGTH(CAST(metadata_json AS BLOB)), 0) AS total
    FROM ai_documents
    WHERE namespace = ? AND id = ?
  `);
  const docChunkBytesStmt = db.prepare(`
    SELECT COALESCE(SUM(LENGTH(CAST(text AS BLOB)) + COALESCE(LENGTH(embedding), 0)), 0) AS total
    FROM ai_chunks
    WHERE namespace = ? AND doc_id = ?
  `);
  const chunkBytesStmt = db.prepare(`
    SELECT COALESCE(SUM(LENGTH(CAST(text AS BLOB)) + COALESCE(LENGTH(embedding), 0)), 0) AS total
    FROM ai_chunks
    WHERE namespace = ?
  `);
  const docBytesStmt = db.prepare(`
    SELECT COALESCE(SUM(COALESCE(LENGTH(CAST(title AS BLOB)), 0) + COALESCE(LENGTH(CAST(metadata_json AS BLOB)), 0)), 0) AS total
    FROM ai_documents
    WHERE namespace = ?
  `);
  const searchBm25Stmt = db.prepare(`
    SELECT
      ai_chunks.id AS id,
      ai_chunks.doc_id AS doc_id,
      ai_documents.title AS title,
      ai_chunks.text AS text,
      bm25(ai_chunks_fts) AS raw_score,
      ai_documents.metadata_json AS metadata_json,
      ai_chunks.embedding AS embedding
    FROM ai_chunks_fts
    JOIN ai_chunks ON ai_chunks_fts.rowid = ai_chunks.id
    JOIN ai_documents
      ON ai_documents.namespace = ai_chunks.namespace
     AND ai_documents.id = ai_chunks.doc_id
    WHERE ai_chunks.namespace = ? AND ai_chunks_fts MATCH ?
    ORDER BY bm25(ai_chunks_fts)
    LIMIT ?
  `);
  const searchTrigramBm25Stmt = db.prepare(`
    SELECT
      ai_chunks.id AS id,
      ai_chunks.doc_id AS doc_id,
      ai_documents.title AS title,
      ai_chunks.text AS text,
      bm25(ai_chunks_fts_trigram) AS raw_score,
      ai_documents.metadata_json AS metadata_json,
      ai_chunks.embedding AS embedding
    FROM ai_chunks_fts_trigram
    JOIN ai_chunks ON ai_chunks_fts_trigram.rowid = ai_chunks.id
    JOIN ai_documents
      ON ai_documents.namespace = ai_chunks.namespace
     AND ai_documents.id = ai_chunks.doc_id
    WHERE ai_chunks.namespace = ? AND ai_chunks_fts_trigram MATCH ?
    ORDER BY bm25(ai_chunks_fts_trigram)
    LIMIT ?
  `);
  const searchLikeStmt = db.prepare(`
    SELECT
      ai_chunks.id AS id,
      ai_chunks.doc_id AS doc_id,
      ai_documents.title AS title,
      ai_chunks.text AS text,
      ai_documents.metadata_json AS metadata_json,
      ai_chunks.embedding AS embedding
    FROM ai_chunks
    JOIN ai_documents
      ON ai_documents.namespace = ai_chunks.namespace
     AND ai_documents.id = ai_chunks.doc_id
    WHERE ai_chunks.namespace = ?
      AND ai_chunks.text LIKE '%' || ? || '%' ESCAPE '\\'
    ORDER BY ai_chunks.id ASC
    LIMIT ?
  `);
  const getDocStmt = db.prepare(`
    SELECT namespace, id, title, source, metadata_json, created_at
    FROM ai_documents
    WHERE namespace = ? AND id = ?
  `);
  const listChunksForDocStmt = db.prepare(`
    SELECT
      ai_chunks.id AS id,
      ai_chunks.doc_id AS doc_id,
      ai_documents.title AS title,
      ai_chunks.text AS text,
      ai_documents.metadata_json AS metadata_json,
      ai_chunks.embedding AS embedding
    FROM ai_chunks
    JOIN ai_documents
      ON ai_documents.namespace = ai_chunks.namespace
     AND ai_documents.id = ai_chunks.doc_id
    WHERE ai_chunks.namespace = ? AND ai_chunks.doc_id = ?
    ORDER BY ai_chunks.ord ASC
  `);
  const moveChunksStmt = db.prepare(
    "UPDATE ai_chunks SET namespace = ? WHERE namespace = ? AND doc_id = ?",
  );
  const listChunksStmt = db.prepare(`
    SELECT
      ai_chunks.id AS id,
      ai_chunks.doc_id AS doc_id,
      ai_documents.title AS title,
      ai_chunks.text AS text,
      ai_documents.metadata_json AS metadata_json,
      ai_chunks.embedding AS embedding
    FROM ai_chunks
    JOIN ai_documents
      ON ai_documents.namespace = ai_chunks.namespace
     AND ai_documents.id = ai_chunks.doc_id
    WHERE ai_chunks.namespace = ?
    ORDER BY ai_chunks.doc_id ASC, ai_chunks.ord ASC
  `);
  const listChunksWithoutEmbeddingStmt = db.prepare(`
    SELECT
      ai_chunks.id AS id,
      ai_chunks.doc_id AS doc_id,
      ai_documents.title AS title,
      ai_chunks.text AS text,
      ai_documents.metadata_json AS metadata_json,
      ai_chunks.embedding AS embedding
    FROM ai_chunks
    JOIN ai_documents
      ON ai_documents.namespace = ai_chunks.namespace
     AND ai_documents.id = ai_chunks.doc_id
    WHERE ai_chunks.namespace = ? AND ai_chunks.embedding IS NULL
    ORDER BY ai_chunks.id ASC
    LIMIT ?
  `);
  const updateChunkEmbeddingStmt = db.prepare(
    "UPDATE ai_chunks SET embedding = ? WHERE id = ?",
  );
  const getMetaStmt = db.prepare("SELECT value FROM ai_meta WHERE key = ?");
  const setMetaStmt = db.prepare(
    "INSERT INTO ai_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );

  return {
    async upsertDocument(
      doc: StoredDocument,
      chunks: readonly StoredChunkInput[],
    ): Promise<void> {
      const metadataJson =
        doc.metadata !== undefined ? JSON.stringify(doc.metadata) : null;
      db.exec("BEGIN");
      try {
        deleteFtsForDocStmt.run(doc.namespace, doc.id);
        deleteTrigramFtsForDocStmt.run(doc.namespace, doc.id);
        deleteChunksForDocStmt.run(doc.namespace, doc.id);
        upsertDocStmt.run(
          doc.namespace,
          doc.id,
          doc.title ?? null,
          doc.source ?? null,
          metadataJson,
          doc.createdAt,
        );
        for (const chunk of chunks) {
          const info = insertChunkStmt.run(
            doc.namespace,
            doc.id,
            chunk.ord,
            chunk.text,
            float32ToBlob(chunk.embedding),
          );
          insertFtsStmt.run(info.lastInsertRowid, chunk.text);
          insertTrigramFtsStmt.run(info.lastInsertRowid, chunk.text);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },

    async removeDocument(namespace: string, id: string): Promise<boolean> {
      db.exec("BEGIN");
      try {
        deleteFtsForDocStmt.run(namespace, id);
        deleteTrigramFtsForDocStmt.run(namespace, id);
        deleteChunksForDocStmt.run(namespace, id);
        const info = deleteDocStmt.run(namespace, id);
        db.exec("COMMIT");
        return Number(info.changes) > 0;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },

    async removeWhere(
      namespace: string,
      filter: Record<string, unknown>,
    ): Promise<string[]> {
      const entries = Object.entries(filter);
      if (entries.length === 0) return [];
      const rows = listDocsStmt.all(namespace, -1, 0) as Array<{
        id: string;
        metadata_json: string | null;
      }>;
      const matchedIds: string[] = [];
      for (const row of rows) {
        const meta = parseMetadata(row.metadata_json);
        if (!meta) continue;
        if (entries.every(([key, value]) => meta[key] === value)) {
          matchedIds.push(row.id);
        }
      }
      if (matchedIds.length === 0) return [];
      db.exec("BEGIN");
      try {
        for (const id of matchedIds) {
          deleteFtsForDocStmt.run(namespace, id);
          deleteTrigramFtsForDocStmt.run(namespace, id);
          deleteChunksForDocStmt.run(namespace, id);
          deleteDocStmt.run(namespace, id);
        }
        db.exec("COMMIT");
        return matchedIds;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },

    async moveDocument(
      fromNamespace: string,
      toNamespace: string,
      id: string,
      nextMetadata?: Record<string, unknown>,
    ): Promise<boolean> {
      if (fromNamespace === toNamespace) return false;
      const existing = getDocStmt.get(fromNamespace, id) as
        | {
            namespace: string;
            id: string;
            title: string | null;
            source: string | null;
            metadata_json: string | null;
            created_at: number;
          }
        | undefined;
      if (!existing) return false;
      const metaJson =
        nextMetadata !== undefined
          ? JSON.stringify(nextMetadata)
          : existing.metadata_json;
      db.exec("BEGIN");
      try {
        // Clear any existing target copy with the same id first to avoid orphans.
        deleteFtsForDocStmt.run(toNamespace, id);
        deleteTrigramFtsForDocStmt.run(toNamespace, id);
        deleteChunksForDocStmt.run(toNamespace, id);
        deleteDocStmt.run(toNamespace, id);
        // Move document row + chunk rows (preserving chunk IDs, FTS entries, and embedding blobs).
        upsertDocStmt.run(
          toNamespace,
          id,
          existing.title,
          existing.source,
          metaJson,
          existing.created_at,
        );
        moveChunksStmt.run(toNamespace, fromNamespace, id);
        deleteDocStmt.run(fromNamespace, id);
        db.exec("COMMIT");
        return true;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },

    async listDocuments(
      namespace: string,
      opts?: { readonly limit?: number; readonly offset?: number },
    ): Promise<StoredDocument[]> {
      const limit =
        opts?.limit !== undefined ? Math.max(0, Math.floor(opts.limit)) : -1;
      const offset =
        opts?.offset !== undefined ? Math.max(0, Math.floor(opts.offset)) : 0;
      const rows = listDocsStmt.all(namespace, limit, offset) as Array<{
        namespace: string;
        id: string;
        title: string | null;
        source: string | null;
        metadata_json: string | null;
        created_at: number;
      }>;
      return rows.map((row) => ({
        namespace: row.namespace,
        id: row.id,
        ...(row.title !== null ? { title: row.title } : {}),
        ...(row.source !== null ? { source: row.source } : {}),
        ...(row.metadata_json !== null
          ? { metadata: parseMetadata(row.metadata_json) }
          : {}),
        createdAt: row.created_at,
      }));
    },

    async listForEviction(
      namespace: string,
      limit: number,
    ): Promise<StoredDocument[]> {
      const safeLimit = Math.max(0, Math.floor(limit));
      if (safeLimit === 0) return [];
      const rows = listForEvictionStmt.all(namespace, safeLimit) as Array<{
        namespace: string;
        id: string;
        title: string | null;
        source: string | null;
        metadata_json: string | null;
        created_at: number;
      }>;
      return rows.map((row) => ({
        namespace: row.namespace,
        id: row.id,
        ...(row.title !== null ? { title: row.title } : {}),
        ...(row.source !== null ? { source: row.source } : {}),
        ...(row.metadata_json !== null
          ? { metadata: parseMetadata(row.metadata_json) }
          : {}),
        createdAt: row.created_at,
      }));
    },

    async countDocuments(namespace: string): Promise<number> {
      const row = countDocsStmt.get(namespace) as { cnt?: number } | undefined;
      return Number(row?.cnt ?? 0);
    },

    async documentBytes(namespace: string, id: string): Promise<number> {
      const docRow = docSingleBytesStmt.get(namespace, id) as
        | { total?: number }
        | undefined;
      if (!docRow) return 0;
      const chunkRow = docChunkBytesStmt.get(namespace, id) as
        | { total?: number }
        | undefined;
      return Number(docRow.total ?? 0) + Number(chunkRow?.total ?? 0);
    },

    async namespaceBytes(namespace: string): Promise<number> {
      const chunkRow = chunkBytesStmt.get(namespace) as
        | { total?: number }
        | undefined;
      const docRow = docBytesStmt.get(namespace) as
        | { total?: number }
        | undefined;
      return Number(chunkRow?.total ?? 0) + Number(docRow?.total ?? 0);
    },

    async searchBM25(
      namespace: string,
      ftsQuery: string,
      limit: number,
    ): Promise<StoredChunkMatch[]> {
      const trimmed = ftsQuery.trim();
      const safeLimit = Math.floor(limit);
      if (!trimmed || safeLimit <= 0) {
        return [];
      }

      type ChunkRow = {
        id: number;
        doc_id: string;
        title: string | null;
        text: string;
        raw_score?: number;
        metadata_json: string | null;
        embedding: Uint8Array | null;
      };

      const merged = new Map<number, StoredChunkMatch>();
      const addRow = (row: ChunkRow, score: number) => {
        const id = Number(row.id);
        const existing = merged.get(id);
        if (existing && existing.score >= score) {
          return;
        }
        const metadata = parseMetadata(row.metadata_json);
        merged.set(id, {
          id,
          docId: row.doc_id,
          ...(row.title !== null ? { title: row.title } : {}),
          text: row.text,
          score,
          ...(metadata !== undefined ? { metadata } : {}),
          embedding: blobToFloat32Array(row.embedding),
        });
      };

      const ftsRows = searchBm25Stmt.all(namespace, trimmed, safeLimit) as ChunkRow[];
      for (const row of ftsRows) {
        const raw = row.raw_score ?? 0;
        addRow(row, raw < 0 ? -raw : 1e-6);
      }

      const tokens = parseFtsTokens(trimmed);
      const trigramTokens = tokens.filter((t) => [...t].length >= 3);
      if (trigramTokens.length > 0) {
        const trigramQuery = trigramTokens.map(quoteFtsToken).join(" OR ");
        const trigramRows = searchTrigramBm25Stmt.all(
          namespace,
          trigramQuery,
          safeLimit,
        ) as ChunkRow[];
        for (const row of trigramRows) {
          const raw = row.raw_score ?? 0;
          addRow(row, raw < 0 ? -raw : 1e-6);
        }
      }

      const shortCjkTokens = tokens.filter((t) => {
        const len = [...t].length;
        return len >= 1 && len <= 2 && CJK_REGEX.test(t);
      });
      if (shortCjkTokens.length > 0) {
        const likeCounts = new Map<number, { row: ChunkRow; count: number }>();
        for (const token of shortCjkTokens) {
          const escaped = escapeLikePattern(token);
          const likeRows = searchLikeStmt.all(
            namespace,
            escaped,
            safeLimit,
          ) as ChunkRow[];
          for (const row of likeRows) {
            const id = Number(row.id);
            const prev = likeCounts.get(id);
            if (prev) {
              prev.count += 1;
            } else {
              likeCounts.set(id, { row, count: 1 });
            }
          }
        }
        for (const entry of likeCounts.values()) {
          addRow(entry.row, entry.count);
        }
      }

      return [...merged.values()]
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return a.id - b.id;
        })
        .slice(0, safeLimit);
    },

    async listChunks(namespace: string): Promise<StoredChunkMatch[]> {
      const rows = listChunksStmt.all(namespace) as Array<{
        id: number;
        doc_id: string;
        title: string | null;
        text: string;
        metadata_json: string | null;
        embedding: Uint8Array | null;
      }>;
      return rows.map((row) => {
        const metadata = parseMetadata(row.metadata_json);
        return {
          id: Number(row.id),
          docId: row.doc_id,
          ...(row.title !== null ? { title: row.title } : {}),
          text: row.text,
          score: 0,
          ...(metadata !== undefined ? { metadata } : {}),
          embedding: blobToFloat32Array(row.embedding),
        };
      });
    },

    async listChunksForDoc(
      namespace: string,
      docId: string,
    ): Promise<StoredChunkMatch[]> {
      const rows = listChunksForDocStmt.all(namespace, docId) as Array<{
        id: number;
        doc_id: string;
        title: string | null;
        text: string;
        metadata_json: string | null;
        embedding: Uint8Array | null;
      }>;
      return rows.map((row) => {
        const metadata = parseMetadata(row.metadata_json);
        return {
          id: Number(row.id),
          docId: row.doc_id,
          ...(row.title !== null ? { title: row.title } : {}),
          text: row.text,
          score: 0,
          ...(metadata !== undefined ? { metadata } : {}),
          embedding: blobToFloat32Array(row.embedding),
        };
      });
    },

    async listChunksWithoutEmbedding(
      namespace: string,
      limit: number,
    ): Promise<StoredChunkMatch[]> {
      const safeLimit = Math.max(0, Math.floor(limit));
      if (safeLimit === 0) return [];
      const rows = listChunksWithoutEmbeddingStmt.all(
        namespace,
        safeLimit,
      ) as Array<{
        id: number;
        doc_id: string;
        title: string | null;
        text: string;
        metadata_json: string | null;
        embedding: Uint8Array | null;
      }>;
      return rows.map((row) => {
        const metadata = parseMetadata(row.metadata_json);
        return {
          id: Number(row.id),
          docId: row.doc_id,
          ...(row.title !== null ? { title: row.title } : {}),
          text: row.text,
          score: 0,
          ...(metadata !== undefined ? { metadata } : {}),
          embedding: null,
        };
      });
    },

    async updateChunkEmbeddings(
      updates: readonly { readonly id: number; readonly embedding: Float32Array }[],
    ): Promise<void> {
      if (updates.length === 0) return;
      db.exec("BEGIN");
      try {
        for (const u of updates) {
          updateChunkEmbeddingStmt.run(float32ToBlob(u.embedding), u.id);
        }
        db.exec("COMMIT");
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },

    async getKeywordOnlyUntil(namespace: string): Promise<number | null> {
      const row = getMetaStmt.get(`${KEYWORD_ONLY_PREFIX}${namespace}`) as
        | { value?: string }
        | undefined;
      if (
        !row?.value ||
        row.value === "0" ||
        row.value === "false" ||
        row.value === "1" ||
        row.value === "true"
      ) {
        // Legacy 1.1 permanent flag ("1"/"true") is treated as an expired cooldown so embeddings retry.
        return null;
      }
      const parsed = Number(row.value);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    },

    async setKeywordOnlyUntil(
      namespace: string,
      untilMs: number | null,
    ): Promise<void> {
      setMetaStmt.run(
        `${KEYWORD_ONLY_PREFIX}${namespace}`,
        untilMs !== null && untilMs > 0 ? String(Math.floor(untilMs)) : "0",
      );
    },

    async isKeywordOnly(namespace: string): Promise<boolean> {
      const row = getMetaStmt.get(`${KEYWORD_ONLY_PREFIX}${namespace}`) as
        | { value?: string }
        | undefined;
      if (
        !row?.value ||
        row.value === "0" ||
        row.value === "false" ||
        row.value === "1" ||
        row.value === "true"
      ) {
        return false;
      }
      const parsed = Number(row.value);
      return Number.isFinite(parsed) && Date.now() < parsed;
    },

    async setKeywordOnly(namespace: string, value: boolean): Promise<void> {
      setMetaStmt.run(
        `${KEYWORD_ONLY_PREFIX}${namespace}`,
        value ? String(Date.now() + DEFAULT_KEYWORD_ONLY_COOLDOWN_MS) : "0",
      );
    },
  };
}
