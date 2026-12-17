import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ModelMessage } from "ai";
import {
  createMemoryV2,
  type AIMemoryV2,
  type AIMemoryV2Options,
} from "./memory-v2.js";
import type { StoredMessage } from "./store/index.js";
import {
  _closeAllCachedDatabasesForTest,
  _getCachedDatabaseCount,
  _resetInMemoryWarningStateForTest,
  getCachedDatabase,
  warnInMemoryFallbackOnce,
} from "./store/sqlite-cache.js";
import {
  createSqliteStoreFromDb,
  type InternalSqliteStore,
} from "./store/sqlite.js";
import type { AIMemory, AIMemoryOptions, AIMessage } from "./types.js";

const DEFAULT_MAX_MESSAGES = 20;

interface SyncMemoryBacking {
  list(conversationId: string): StoredMessage[];
  append(conversationId: string, msgs: readonly StoredMessage[]): void;
  replace(conversationId: string, msgs: readonly StoredMessage[]): void;
  clear(conversationId: string): void;
  migrateIfNeeded?(conversationId: string): void;
}

const inMemoryThreads = new Map<string, StoredMessage[]>();

const inMemoryBacking: SyncMemoryBacking = {
  list(conversationId) {
    return [...(inMemoryThreads.get(conversationId) ?? [])];
  },
  append(conversationId, msgs) {
    const existing = inMemoryThreads.get(conversationId) ?? [];
    existing.push(...msgs);
    inMemoryThreads.set(conversationId, existing);
  },
  replace(conversationId, msgs) {
    inMemoryThreads.set(conversationId, [...msgs]);
  },
  clear(conversationId) {
    inMemoryThreads.delete(conversationId);
  },
};

function migrateLegacy10Conversation(
  store: InternalSqliteStore,
  legacyDbPath: string,
  conversationId: string,
): void {
  const metaKey = `migrated_1_0:${conversationId}`;
  if (store.getMetaSync(metaKey) === "1") {
    return;
  }
  if (!existsSync(legacyDbPath)) {
    store.setMetaSync(metaKey, "1");
    return;
  }

  let legacyDb: DatabaseSync | undefined;
  try {
    legacyDb = new DatabaseSync(legacyDbPath, { readOnly: true });
    const tableExists = legacyDb
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'vybebot_ai_memory'",
      )
      .get();
    if (tableExists) {
      const rows = legacyDb
        .prepare(
          "SELECT role, content, created_at FROM vybebot_ai_memory WHERE conversation_id = ? ORDER BY id ASC",
        )
        .all(conversationId) as Array<{
        role: "user" | "assistant";
        content: string;
        created_at: number;
      }>;
      if (rows.length > 0 && store.loadSync(conversationId).length === 0) {
        store.appendSync(
          conversationId,
          rows.map((r) => ({
            message: { role: r.role, content: r.content } as ModelMessage,
            createdAt: r.created_at,
          })),
        );
      }
    }
    store.setMetaSync(metaKey, "1");
  } finally {
    legacyDb?.close();
  }
}

function getSqliteBacking(dir: string): SyncMemoryBacking {
  mkdirSync(dir, { recursive: true });
  const newDbPath = join(dir, "vybebot-ai.sqlite");
  const legacyDbPath = join(dir, "vybebot-ai-memory.sqlite");
  const db = getCachedDatabase(newDbPath);
  const store = createSqliteStoreFromDb(db);

  return {
    list: (id) => store.loadSync(id),
    append: (id, msgs) => store.appendSync(id, msgs),
    replace: (id, msgs) => store.replaceSync(id, msgs),
    clear: (id) => store.clearSync(id),
    migrateIfNeeded: (id) =>
      migrateLegacy10Conversation(store, legacyDbPath, id),
  };
}

function extractTextContent(msg: ModelMessage): string {
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => {
        if (part.type === "text") return part.text;
        return JSON.stringify(part);
      })
      .join("");
  }
  return "";
}

function estimateTokens(msg: ModelMessage): number {
  const text = extractTextContent(msg);
  return Math.max(1, Math.ceil(text.length / 4));
}

function trimStoredMessages(
  rows: readonly StoredMessage[],
  options: {
    readonly maxMessages?: number;
    readonly maxTokens?: number;
    readonly reservedTokens?: number;
  },
): StoredMessage[] {
  const maxMessages = options.maxMessages ?? DEFAULT_MAX_MESSAGES;
  let trimmed = maxMessages > 0 ? rows.slice(-maxMessages) : [];

  if (options.maxTokens !== undefined && options.maxTokens > 0) {
    const budget = Math.max(0, options.maxTokens - (options.reservedTokens ?? 0));
    let total = 0;
    const kept: StoredMessage[] = [];
    for (let i = trimmed.length - 1; i >= 0; i--) {
      const row = trimmed[i];
      const cost = estimateTokens(row.message);
      if (total + cost > budget) {
        break;
      }
      kept.unshift(row);
      total += cost;
    }
    trimmed = kept;
  }

  return trimmed;
}

function toLegacyAIMessage(msg: ModelMessage): AIMessage | null {
  if (msg.role === "user") {
    return { role: "user", content: extractTextContent(msg) };
  }
  if (msg.role === "assistant") {
    return { role: "assistant", content: extractTextContent(msg) };
  }
  if (msg.role === "system") {
    return { role: "system", content: extractTextContent(msg) };
  }
  return null;
}

function createLegacyMemory(
  conversationId: string,
  options: AIMemoryOptions = {},
): AIMemory {
  const dir = options.persistentDataDir ?? process.env.PERSISTENT_DATA_DIR;
  let backing: SyncMemoryBacking;

  if (dir && dir.trim()) {
    backing = getSqliteBacking(dir.trim());
    backing.migrateIfNeeded?.(conversationId);
  } else {
    warnInMemoryFallbackOnce();
    backing = inMemoryBacking;
  }

  let pendingUserText: string | undefined;

  return {
    with(userText) {
      pendingUserText = userText;
      const history = backing.list(conversationId);
      const reservedTokens =
        (options.system ? Math.max(1, Math.ceil(options.system.length / 4)) : 0) +
        Math.max(1, Math.ceil(userText.length / 4));

      const historyLimit =
        options.maxMessages !== undefined
          ? Math.max(0, options.maxMessages - 1)
          : Math.max(0, DEFAULT_MAX_MESSAGES - 1);

      const keptHistory = trimStoredMessages(history, {
        maxMessages: historyLimit,
        maxTokens: options.maxTokens,
        reservedTokens,
      });

      const messages: AIMessage[] = [];
      if (options.system) {
        messages.push({ role: "system", content: options.system });
      }
      for (const row of keptHistory) {
        const legacy = toLegacyAIMessage(row.message);
        if (legacy) messages.push(legacy);
      }
      messages.push({ role: "user", content: userText });
      return messages;
    },

    save(result) {
      const toAdd: StoredMessage[] = [];
      if (pendingUserText !== undefined) {
        toAdd.push({
          message: { role: "user", content: pendingUserText },
          createdAt: Date.now(),
        });
        pendingUserText = undefined;
      }

      const resultMsgs =
        typeof result === "object" &&
        result !== null &&
        "messages" in result &&
        Array.isArray((result as { messages?: unknown }).messages)
          ? (result as { messages: readonly ModelMessage[] }).messages.filter(
              (msg) => msg.role !== "system",
            )
          : [];

      if (resultMsgs.length > 0) {
        for (const msg of resultMsgs) {
          toAdd.push({ message: msg, createdAt: Date.now() });
        }
      } else {
        const assistantText = typeof result === "string" ? result : result.text;
        toAdd.push({
          message: { role: "assistant", content: assistantText },
          createdAt: Date.now(),
        });
      }

      const current = [...backing.list(conversationId), ...toAdd];
      const reservedTokens = options.system
        ? Math.max(1, Math.ceil(options.system.length / 4))
        : 0;
      const trimmed = trimStoredMessages(current, {
        maxMessages: options.maxMessages,
        maxTokens: options.maxTokens,
        reservedTokens,
      });
      backing.replace(conversationId, trimmed);
    },

    clear() {
      pendingUserText = undefined;
      backing.clear(conversationId);
    },

    messages() {
      return backing
        .list(conversationId)
        .map((row) => toLegacyAIMessage(row.message))
        .filter((m): m is AIMessage => m !== null);
    },

    close() {
      // No-op: cached SQLite connections are closed automatically on process exit.
    },
  };
}

export function createMemory(
  conversationId: string,
  options?: AIMemoryOptions,
): AIMemory;
export function createMemory(options: AIMemoryV2Options): AIMemoryV2;
export function createMemory(
  idOrOptions: string | AIMemoryV2Options,
  options?: AIMemoryOptions,
): AIMemory | AIMemoryV2 {
  if (typeof idOrOptions === "string") {
    return createLegacyMemory(idOrOptions, options);
  }
  return createMemoryV2(idOrOptions);
}

export const _closeCachedMemoryDatabasesForTest = _closeAllCachedDatabasesForTest;
export const _resetInMemoryWarningForTest = _resetInMemoryWarningStateForTest;
export const _getCachedDatabaseCountForTest = _getCachedDatabaseCount;
