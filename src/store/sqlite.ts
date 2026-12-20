import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelMessage } from "ai";
import type { AIStore, StoredMessage } from "./index.js";
import { createSqliteDocsStore } from "./sqlite-docs.js";
import { createSqliteUsageStore } from "./sqlite-usage.js";
import { memoryStore } from "./memory-store.js";
import {
  getCachedDatabase,
  warnInMemoryFallbackOnce,
} from "./sqlite-cache.js";

export interface SqliteStoreOptions {
  readonly path?: string;
  readonly db?: DatabaseSync;
  readonly persistentDataDir?: string;
}

const MIGRATIONS: ReadonlyArray<{
  readonly version: number;
  readonly sql: string;
}> = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS ai_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread TEXT NOT NULL,
        author_id TEXT,
        author_name TEXT,
        message_json TEXT NOT NULL,
        is_summary INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ai_messages_thread_idx
        ON ai_messages(thread, id);

      CREATE TABLE IF NOT EXISTS ai_profiles (
        scope TEXT NOT NULL,
        id TEXT NOT NULL,
        json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, id)
      );
    `,
  },
];

export function initSqliteStoreSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS ai_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const getVersionStmt = db.prepare(
    "SELECT value FROM ai_meta WHERE key = 'schema_version'",
  );
  const setVersionStmt = db.prepare(
    "INSERT INTO ai_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );

  const row = getVersionStmt.get() as { value?: string } | undefined;
  let currentVersion = row?.value ? Number.parseInt(row.value, 10) || 0 : 0;

  for (const migration of MIGRATIONS) {
    if (migration.version > currentVersion) {
      db.exec("BEGIN");
      try {
        db.exec(migration.sql);
        setVersionStmt.run(String(migration.version));
        db.exec("COMMIT");
        currentVersion = migration.version;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    }
  }
}

const U8_MARKER = "__vybebot_u8";

function encodeMessageValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return {
      [U8_MARKER]: Buffer.from(
        value.buffer,
        value.byteOffset,
        value.byteLength,
      ).toString("base64"),
    };
  }
  if (Array.isArray(value)) {
    return value.map(encodeMessageValue);
  }
  if (value !== null && typeof value === "object") {
    if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
      return value;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = encodeMessageValue(v);
      }
    }
    return out;
  }
  return value;
}

function decodeMessageValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(decodeMessageValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.length === 1 &&
      keys[0] === U8_MARKER &&
      typeof record[U8_MARKER] === "string"
    ) {
      return new Uint8Array(Buffer.from(record[U8_MARKER], "base64"));
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      out[k] = decodeMessageValue(v);
    }
    return out;
  }
  return value;
}

function serializeMessage(message: ModelMessage): string {
  return JSON.stringify(encodeMessageValue(message));
}

function deserializeMessage(json: string): ModelMessage {
  return decodeMessageValue(JSON.parse(json)) as ModelMessage;
}

export interface InternalSqliteStore extends AIStore {
  readonly database: DatabaseSync;
  loadSync(thread: string, limit?: number): StoredMessage[];
  appendSync(thread: string, msgs: readonly StoredMessage[]): void;
  replaceSync(thread: string, msgs: readonly StoredMessage[]): void;
  clearSync(thread: string): void;
  getMetaSync(key: string): string | null;
  setMetaSync(key: string, value: string): void;
}

export function createSqliteStoreFromDb(db: DatabaseSync): InternalSqliteStore {
  initSqliteStoreSchema(db);

  const selectAllStmt = db.prepare(
    "SELECT id, author_id, author_name, message_json, is_summary, created_at FROM ai_messages WHERE thread = ? ORDER BY id ASC",
  );
  const selectLimitStmt = db.prepare(
    "SELECT id, author_id, author_name, message_json, is_summary, created_at FROM (SELECT id, author_id, author_name, message_json, is_summary, created_at FROM ai_messages WHERE thread = ? ORDER BY id DESC LIMIT ?) ORDER BY id ASC",
  );
  const insertStmt = db.prepare(
    "INSERT INTO ai_messages (thread, author_id, author_name, message_json, is_summary, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const deleteThreadStmt = db.prepare(
    "DELETE FROM ai_messages WHERE thread = ?",
  );

  const selectProfileStmt = db.prepare(
    "SELECT json FROM ai_profiles WHERE scope = ? AND id = ?",
  );
  const upsertProfileStmt = db.prepare(
    "INSERT INTO ai_profiles (scope, id, json, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(scope, id) DO UPDATE SET json = excluded.json, updated_at = excluded.updated_at",
  );

  const selectMetaStmt = db.prepare(
    "SELECT value FROM ai_meta WHERE key = ?",
  );
  const upsertMetaStmt = db.prepare(
    "INSERT INTO ai_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  );

  function mapRows(
    rows: Array<{
      id: number;
      author_id: string | null;
      author_name: string | null;
      message_json: string;
      is_summary: number;
      created_at: number;
    }>,
  ): StoredMessage[] {
    return rows.map((r) => ({
      id: r.id,
      ...(r.author_id !== null ? { authorId: r.author_id } : {}),
      ...(r.author_name !== null ? { authorName: r.author_name } : {}),
      message: deserializeMessage(r.message_json),
      isSummary: r.is_summary === 1,
      createdAt: r.created_at,
    }));
  }

  function loadSync(thread: string, limit?: number): StoredMessage[] {
    if (limit !== undefined && limit >= 0) {
      const rows = selectLimitStmt.all(thread, limit) as Parameters<typeof mapRows>[0];
      return mapRows(rows);
    }
    const rows = selectAllStmt.all(thread) as Parameters<typeof mapRows>[0];
    return mapRows(rows);
  }

  function appendSync(thread: string, msgs: readonly StoredMessage[]): void {
    if (msgs.length === 0) return;
    const now = Date.now();
    db.exec("BEGIN");
    try {
      for (const msg of msgs) {
        insertStmt.run(
          thread,
          msg.authorId ?? null,
          msg.authorName ?? null,
          serializeMessage(msg.message),
          msg.isSummary ? 1 : 0,
          msg.createdAt ?? now,
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function replaceSync(thread: string, msgs: readonly StoredMessage[]): void {
    const now = Date.now();
    db.exec("BEGIN");
    try {
      deleteThreadStmt.run(thread);
      for (const msg of msgs) {
        insertStmt.run(
          thread,
          msg.authorId ?? null,
          msg.authorName ?? null,
          serializeMessage(msg.message),
          msg.isSummary ? 1 : 0,
          msg.createdAt ?? now,
        );
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function clearSync(thread: string): void {
    deleteThreadStmt.run(thread);
  }

  function getMetaSync(key: string): string | null {
    const row = selectMetaStmt.get(key) as { value?: string } | undefined;
    return row?.value ?? null;
  }

  function setMetaSync(key: string, value: string): void {
    upsertMetaStmt.run(key, value);
  }

  const docs = createSqliteDocsStore(db);
  const usage = createSqliteUsageStore(db);

  return {
    database: db,
    loadSync,
    appendSync,
    replaceSync,
    clearSync,
    getMetaSync,
    setMetaSync,
    docs,
    usage,
    messages: {
      async load(thread, opts) {
        return loadSync(thread, opts?.limit);
      },
      async append(thread, msgs) {
        appendSync(thread, msgs);
      },
      async replace(thread, msgs) {
        replaceSync(thread, msgs);
      },
      async clear(thread) {
        clearSync(thread);
      },
    },
    profiles: {
      async get(scope, id) {
        const row = selectProfileStmt.get(scope, id) as
          | { json?: string }
          | undefined;
        if (!row?.json) return null;
        return JSON.parse(row.json) as Record<string, unknown>;
      },
      async set(scope, id, value) {
        upsertProfileStmt.run(scope, id, JSON.stringify(value), Date.now());
      },
    },
    meta: {
      async get(key) {
        return getMetaSync(key);
      },
      async set(key, value) {
        setMetaSync(key, value);
      },
      async delete(key) {
        db.prepare("DELETE FROM ai_meta WHERE key = ?").run(key);
      },
    },
  };
}

export function sqliteStore(options: SqliteStoreOptions = {}): AIStore {
  if (options.db) {
    return createSqliteStoreFromDb(options.db);
  }

  const explicitPath = options.path?.trim();
  if (explicitPath) {
    if (explicitPath === ":memory:") {
      return createSqliteStoreFromDb(new DatabaseSync(":memory:"));
    }
    mkdirSync(dirname(explicitPath), { recursive: true });
    const db = getCachedDatabase(explicitPath);
    return createSqliteStoreFromDb(db);
  }

  const dir = (options.persistentDataDir ?? process.env.PERSISTENT_DATA_DIR)?.trim();
  if (dir) {
    mkdirSync(dir, { recursive: true });
    const db = getCachedDatabase(join(dir, "vybebot-ai.sqlite"));
    return createSqliteStoreFromDb(db);
  }

  warnInMemoryFallbackOnce();
  return memoryStore();
}
