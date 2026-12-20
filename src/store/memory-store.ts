import type { AIStore, StoredMessage } from "./index.js";
import { createMemoryDocsStore } from "./memory-docs.js";
import { createMemoryUsageStore } from "./memory-usage.js";

export function memoryStore(): AIStore {
  const threads = new Map<string, StoredMessage[]>();
  const profiles = new Map<string, Record<string, unknown>>();
  const meta = new Map<string, string>();
  const docs = createMemoryDocsStore();
  const usage = createMemoryUsageStore();
  let nextId = 1;

  return {
    docs,
    usage,
    messages: {
      async load(thread, opts) {
        const list = threads.get(thread) ?? [];
        if (opts?.limit !== undefined && opts.limit >= 0) {
          return list.slice(-opts.limit).map((m) => ({ ...m }));
        }
        return list.map((m) => ({ ...m }));
      },
      async append(thread, msgs) {
        if (msgs.length === 0) return;
        const list = threads.get(thread) ?? [];
        for (const msg of msgs) {
          list.push({
            id: nextId++,
            authorId: msg.authorId,
            authorName: msg.authorName,
            message: msg.message,
            createdAt: msg.createdAt ?? Date.now(),
            isSummary: msg.isSummary ?? false,
          });
        }
        threads.set(thread, list);
      },
      async replace(thread, msgs) {
        const next: StoredMessage[] = msgs.map((msg) => ({
          id: nextId++,
          authorId: msg.authorId,
          authorName: msg.authorName,
          message: msg.message,
          createdAt: msg.createdAt ?? Date.now(),
          isSummary: msg.isSummary ?? false,
        }));
        threads.set(thread, next);
      },
      async clear(thread) {
        threads.delete(thread);
      },
    },
    profiles: {
      async get(scope, id) {
        const val = profiles.get(`${scope}:${id}`);
        return val ? { ...val } : null;
      },
      async set(scope, id, value) {
        profiles.set(`${scope}:${id}`, { ...value });
      },
    },
    meta: {
      async get(key) {
        return meta.get(key) ?? null;
      },
      async set(key, value) {
        meta.set(key, value);
      },
      async delete(key) {
        meta.delete(key);
      },
    },
  };
}
