import type { DatabaseSync } from "node:sqlite";
import type { AIStoreUsage, UsageRecord } from "./index.js";

export function createSqliteUsageStore(db: DatabaseSync): AIStoreUsage {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_usage (
      day TEXT NOT NULL,
      scope TEXT NOT NULL,
      id TEXT NOT NULL,
      requests INTEGER NOT NULL DEFAULT 0,
      tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, scope, id)
    );
  `);

  const getStmt = db.prepare(
    "SELECT day, scope, id, requests, tokens FROM ai_usage WHERE day = ? AND scope = ? AND id = ?",
  );

  const incrementStmt = db.prepare(`
    INSERT INTO ai_usage (day, scope, id, requests, tokens)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(day, scope, id) DO UPDATE SET
      requests = ai_usage.requests + excluded.requests,
      tokens = ai_usage.tokens + excluded.tokens
    RETURNING day, scope, id, requests, tokens
  `);

  return {
    async get(day, scope, id) {
      const row = getStmt.get(day, scope, id) as
        | {
            day: string;
            scope: string;
            id: string;
            requests: number;
            tokens: number;
          }
        | undefined;
      if (!row) return null;
      return {
        day: row.day,
        scope: row.scope,
        id: row.id,
        requests: row.requests,
        tokens: row.tokens,
      };
    },

    async increment(day, scope, id, delta) {
      const reqDelta = delta.requests ?? 0;
      const tokDelta = delta.tokens ?? 0;
      const row = incrementStmt.get(day, scope, id, reqDelta, tokDelta) as {
        day: string;
        scope: string;
        id: string;
        requests: number;
        tokens: number;
      };
      return {
        day: row.day,
        scope: row.scope,
        id: row.id,
        requests: row.requests,
        tokens: row.tokens,
      };
    },
  };
}
