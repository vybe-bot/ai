import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { budget, createBudget } from "./budget.js";
import { createMemoryUsageStore } from "./store/memory-usage.js";
import { _closeAllCachedDatabasesForTest } from "./store/sqlite-cache.js";
import { createSqliteUsageStore } from "./store/sqlite-usage.js";

const tempDirs: string[] = [];

afterEach(() => {
  _closeAllCachedDatabasesForTest();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("budget and usage stores", () => {
  it("exports budget alias for createBudget", () => {
    expect(budget).toBe(createBudget);
  });

  it("enforces perUserDaily and returns exact retryAfterMs until next UTC midnight", async () => {
    // 2026-06-15T23:50:00.000Z -> 10 minutes (600_000 ms) before UTC midnight
    let now = Date.UTC(2026, 5, 15, 23, 50, 0, 0);
    const b = createBudget({
      store: createMemoryUsageStore(),
      perUserDaily: 2,
      now: () => now,
    });

    const first = await b.check({ user: "u1" });
    expect(first).toEqual({
      ok: true,
      retryAfterMs: 0,
      remaining: { userRequests: 2 },
    });

    await b.record({ user: "u1" });
    const second = await b.check({ user: "u1" });
    expect(second).toEqual({
      ok: true,
      retryAfterMs: 0,
      remaining: { userRequests: 1 },
    });

    await b.record({ user: "u1" });
    const exhausted = await b.check({ user: "u1" });
    expect(exhausted).toEqual({
      ok: false,
      retryAfterMs: 600_000,
      remaining: { userRequests: 0 },
    });

    // Different user still has full quota
    const otherUser = await b.check({ user: "u2" });
    expect(otherUser).toEqual({
      ok: true,
      retryAfterMs: 0,
      remaining: { userRequests: 2 },
    });
  });

  it("enforces perGuildDaily across users and resets on UTC day rollover", async () => {
    let now = Date.UTC(2026, 5, 15, 23, 59, 30, 0); // 30s before midnight
    const b = createBudget({
      perUserDaily: 10,
      perGuildDaily: 2,
      now: () => now,
    });

    await b.record({ user: "u1", guild: "g1" });
    await b.record({ user: "u2", guild: "g1" });

    const blocked = await b.check({ user: "u3", guild: "g1" });
    expect(blocked).toEqual({
      ok: false,
      retryAfterMs: 30_000,
      remaining: { userRequests: 10, guildRequests: 0 },
    });

    // Advance 30s to 2026-06-16T00:00:00.000Z (next UTC day)
    now += 30_000;
    const afterRollover = await b.check({ user: "u3", guild: "g1" });
    expect(afterRollover).toEqual({
      ok: true,
      retryAfterMs: 0,
      remaining: { userRequests: 10, guildRequests: 2 },
    });
  });

  it("enforces perUserTokensDaily using totalTokens or input+output fallback", async () => {
    const now = Date.UTC(2026, 5, 15, 12, 0, 0, 0);
    const db = new DatabaseSync(":memory:");
    const store = createSqliteUsageStore(db);
    const b = createBudget({
      store,
      perUserTokensDaily: 1000,
      now: () => now,
    });

    await b.record({ user: "u1", usage: { totalTokens: 600 } });
    const mid = await b.check({ user: "u1" });
    expect(mid).toEqual({
      ok: true,
      retryAfterMs: 0,
      remaining: { userTokens: 400 },
    });

    await b.record({ user: "u1", usage: { inputTokens: 250, outputTokens: 200 } });
    const over = await b.check({ user: "u1" });
    expect(over.ok).toBe(false);
    expect(over.remaining.userTokens).toBe(0);
    expect(over.retryAfterMs).toBe(12 * 60 * 60 * 1000);
    db.close();
  });

  it("persists usage to sqlite via persistentDataDir", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vybebot-budget-"));
    tempDirs.push(dir);
    const now = Date.UTC(2026, 5, 15, 10, 0, 0, 0);

    const b1 = createBudget({
      persistentDataDir: dir,
      perUserDaily: 3,
      now: () => now,
    });
    await b1.record({ user: "u1", usage: { totalTokens: 120 } });

    const b2 = createBudget({
      persistentDataDir: dir,
      perUserDaily: 3,
      now: () => now,
    });
    const res = await b2.check({ user: "u1" });
    expect(res).toEqual({
      ok: true,
      retryAfterMs: 0,
      remaining: { userRequests: 2 },
    });
  });
});
