import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AIMemory, AIMemoryOptions, AIMessage } from "./types.js";

const DEFAULT_MAX_MESSAGES = 20;

interface StoredTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

interface MemoryStore {
  list(conversationId: string): StoredTurn[];
  append(conversationId: string, turns: readonly StoredTurn[]): void;
  replace(conversationId: string, turns: readonly StoredTurn[]): void;
  clear(conversationId: string): void;
  close(): void;
}

const cachedDatabases = new Map<string, DatabaseSync>();
const cachedStores = new Map<string, MemoryStore>();
let exitHookRegistered = false;
let warnedInMemoryFallback = false;

function ensureExitHook(): void {
  if (exitHookRegistered) return;
  exitHookRegistered = true;
  process.once("exit", () => {
    for (const db of cachedDatabases.values()) {
      try {
        db.close();
      } catch {
        // Ignore errors during process exit.
      }
    }
    cachedDatabases.clear();
    cachedStores.clear();
  });
}

export function getCachedDatabase(filePath: string): DatabaseSync {
  const resolved = resolve(filePath);
  const existing = cachedDatabases.get(resolved);
  if (existing) return existing;

  ensureExitHook();
  const db = new DatabaseSync(resolved);
  cachedDatabases.set(resolved, db);
  return db;
}

export function _closeCachedMemoryDatabasesForTest(): void {
  for (const db of cachedDatabases.values()) {
    try {
      db.close();
    } catch {
      // Ignore close errors in tests.
    }
  }
  cachedDatabases.clear();
  cachedStores.clear();
}

export function _resetInMemoryWarningForTest(): void {
  warnedInMemoryFallback = false;
}

export function _getCachedDatabaseCountForTest(): number {
  return cachedDatabases.size;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

function createInMemoryStore(): MemoryStore {
  const conversations = new Map<string, StoredTurn[]>();
  return {
    list(conversationId) {
      return [...(conversations.get(conversationId) ?? [])];
    },
    append(conversationId, turns) {
      const existing = conversations.get(conversationId) ?? [];
      existing.push(...turns);
      conversations.set(conversationId, existing);
    },
    replace(conversationId, turns) {
      conversations.set(conversationId, [...turns]);
    },
    clear(conversationId) {
      conversations.delete(conversationId);
    },
    close() {
      // No-op for in-memory store.
    },
  };
}

function getSqliteStore(filePath: string): MemoryStore {
  const resolved = resolve(filePath);
  const existingStore = cachedStores.get(resolved);
  if (existingStore) return existingStore;

  const database = getCachedDatabase(resolved);
  database.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    CREATE TABLE IF NOT EXISTS vybebot_ai_memory (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS vybebot_ai_memory_conv_idx
      ON vybebot_ai_memory(conversation_id, id);
  `);

  const selectStmt = database.prepare(
    "SELECT role, content FROM vybebot_ai_memory WHERE conversation_id = ? ORDER BY id ASC",
  );
  const insertStmt = database.prepare(
    "INSERT INTO vybebot_ai_memory (conversation_id, role, content, created_at) VALUES (?, ?, ?, ?)",
  );
  const deleteStmt = database.prepare(
    "DELETE FROM vybebot_ai_memory WHERE conversation_id = ?",
  );

  const store: MemoryStore = {
    list(conversationId) {
      const rows = selectStmt.all(conversationId) as Array<{
        role: "user" | "assistant";
        content: string;
      }>;
      return rows.map((row) => ({ role: row.role, content: row.content }));
    },
    append(conversationId, turns) {
      const now = Date.now();
      database.exec("BEGIN");
      try {
        for (const turn of turns) {
          insertStmt.run(conversationId, turn.role, turn.content, now);
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    replace(conversationId, turns) {
      const now = Date.now();
      database.exec("BEGIN");
      try {
        deleteStmt.run(conversationId);
        for (const turn of turns) {
          insertStmt.run(conversationId, turn.role, turn.content, now);
        }
        database.exec("COMMIT");
      } catch (error) {
        database.exec("ROLLBACK");
        throw error;
      }
    },
    clear(conversationId) {
      deleteStmt.run(conversationId);
    },
    close() {
      // Cached connection stays open until process exit.
    },
  };

  cachedStores.set(resolved, store);
  return store;
}

function trimTurns(
  turns: readonly StoredTurn[],
  options: {
    readonly maxMessages?: number;
    readonly maxTokens?: number;
    readonly reservedTokens?: number;
  },
): StoredTurn[] {
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  let trimmed = maxMessages > 0 ? turns.slice(-maxMessages) : [];

  if (options.maxTokens !== undefined && options.maxTokens > 0) {
    const budget = Math.max(0, options.maxTokens - (options.reservedTokens ?? 0));
    let total = 0;
    const kept: StoredTurn[] = [];
    for (let i = trimmed.length - 1; i >= 0; i--) {
      const turn = trimmed[i];
      const cost = estimateTokens(turn.content);
      if (kept.length > 0 && total + cost > budget) {
        break;
      }
      if (total + cost > budget) {
        break;
      }
      kept.unshift(turn);
      total += cost;
    }
    trimmed = kept;
  }

  return trimmed;
}

const sharedInMemoryStore = createInMemoryStore();

export function warnInMemoryFallbackOnce(): void {
  if (warnedInMemoryFallback) return;
  warnedInMemoryFallback = true;
  console.warn(
    "[@vybebot/ai] PERSISTENT_DATA_DIR is unset; conversation memory is in RAM and will be lost on restart.",
  );
}

export function createMemory(
  conversationId: string,
  options: AIMemoryOptions = {},
): AIMemory {
  const dir = options.persistentDataDir ?? process.env.PERSISTENT_DATA_DIR;
  let store: MemoryStore;

  if (dir && dir.trim()) {
    mkdirSync(dir, { recursive: true });
    store = getSqliteStore(join(dir, "vybebot-ai-memory.sqlite"));
  } else {
    warnInMemoryFallbackOnce();
    store = sharedInMemoryStore;
  }

  let pendingUserText: string | undefined;

  return {
    with(userText) {
      pendingUserText = userText;
      const history = store.list(conversationId);
      const reservedTokens =
        (options.system ? estimateTokens(options.system) : 0) +
        estimateTokens(userText);

      // Reserve one slot in maxMessages for the incoming user message.
      const historyLimit =
        options.maxMessages !== undefined
          ? Math.max(0, options.maxMessages - 1)
          : Math.max(0, DEFAULT_MAX_MESSAGES - 1);

      const keptHistory = trimTurns(history, {
        maxMessages: historyLimit,
        maxTokens: options.maxTokens,
        reservedTokens,
      });

      const messages: AIMessage[] = [];
      if (options.system) {
        messages.push({ role: "system", content: options.system });
      }
      for (const turn of keptHistory) {
        messages.push({ role: turn.role, content: turn.content });
      }
      messages.push({ role: "user", content: userText });
      return messages;
    },

    save(result) {
      const assistantText = typeof result === "string" ? result : result.text;
      const toAdd: StoredTurn[] = [];
      if (pendingUserText !== undefined) {
        toAdd.push({ role: "user", content: pendingUserText });
        pendingUserText = undefined;
      }
      toAdd.push({ role: "assistant", content: assistantText });

      const current = [...store.list(conversationId), ...toAdd];
      const reservedTokens = options.system ? estimateTokens(options.system) : 0;
      const trimmed = trimTurns(current, {
        maxMessages: options.maxMessages,
        maxTokens: options.maxTokens,
        reservedTokens,
      });
      store.replace(conversationId, trimmed);
    },

    clear() {
      pendingUserText = undefined;
      store.clear(conversationId);
    },

    messages() {
      return store.list(conversationId).map((turn) => ({
        role: turn.role,
        content: turn.content,
      }));
    },

    close() {
      // No-op: cached SQLite connections are closed automatically on process exit.
    },
  };
}
