import type { AIStoreUsage, UsageRecord } from "./index.js";

export function createMemoryUsageStore(): AIStoreUsage {
  const records = new Map<string, UsageRecord>();

  function makeKey(day: string, scope: string, id: string): string {
    return `${day}\0${scope}\0${id}`;
  }

  return {
    async get(day, scope, id) {
      const record = records.get(makeKey(day, scope, id));
      return record ? { ...record } : null;
    },

    async increment(day, scope, id, delta) {
      const key = makeKey(day, scope, id);
      const existing = records.get(key);
      const next: UsageRecord = {
        day,
        scope,
        id,
        requests: (existing?.requests ?? 0) + (delta.requests ?? 0),
        tokens: (existing?.tokens ?? 0) + (delta.tokens ?? 0),
      };
      records.set(key, next);
      return { ...next };
    },
  };
}
