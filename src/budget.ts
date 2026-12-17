import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { AIStoreUsage } from "./store/index.js";
import { createMemoryUsageStore } from "./store/memory-usage.js";
import { getCachedDatabase } from "./store/sqlite-cache.js";
import { createSqliteUsageStore } from "./store/sqlite-usage.js";
import { initSqliteStoreSchema } from "./store/sqlite.js";

export interface CreateBudgetOptions {
  readonly store?: AIStoreUsage;
  readonly perUserDaily?: number;
  readonly perGuildDaily?: number;
  readonly perUserTokensDaily?: number;
  readonly now?: () => number;
  readonly persistentDataDir?: string;
}

export interface BudgetCheckInput {
  readonly user?: string;
  readonly guild?: string;
}

export interface BudgetRemaining {
  readonly userRequests?: number;
  readonly guildRequests?: number;
  readonly userTokens?: number;
}

export interface BudgetCheckResult {
  readonly ok: boolean;
  readonly retryAfterMs: number;
  readonly remaining: BudgetRemaining;
}

export interface BudgetUsageInput {
  readonly totalTokens?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

export interface BudgetRecordInput {
  readonly user?: string;
  readonly guild?: string;
  readonly usage?: BudgetUsageInput;
}

export interface Budget {
  check(input?: BudgetCheckInput): Promise<BudgetCheckResult>;
  record(input?: BudgetRecordInput): Promise<void>;
}

function getUtcDayKey(timestampMs: number): string {
  return new Date(timestampMs).toISOString().slice(0, 10);
}

function msUntilNextUtcMidnight(timestampMs: number): number {
  const d = new Date(timestampMs);
  const nextMidnight = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() + 1,
    0,
    0,
    0,
    0,
  );
  return Math.max(0, nextMidnight - timestampMs);
}

function resolveUsageStore(options: CreateBudgetOptions): AIStoreUsage {
  if (options.store) {
    return options.store;
  }

  const dir = (
    options.persistentDataDir ?? process.env.PERSISTENT_DATA_DIR
  )?.trim();
  if (dir) {
    mkdirSync(dir, { recursive: true });
    const db = getCachedDatabase(join(dir, "vybebot-ai.sqlite"));
    initSqliteStoreSchema(db);
    return createSqliteUsageStore(db);
  }

  return createMemoryUsageStore();
}

export function createBudget(options: CreateBudgetOptions = {}): Budget {
  const store = resolveUsageStore(options);
  const now = options.now ?? (() => Date.now());
  const { perUserDaily, perGuildDaily, perUserTokensDaily } = options;

  return {
    async check(input: BudgetCheckInput = {}): Promise<BudgetCheckResult> {
      const currentMs = now();
      const day = getUtcDayKey(currentMs);

      const needUser =
        input.user !== undefined &&
        (perUserDaily !== undefined || perUserTokensDaily !== undefined);
      const needGuild =
        input.guild !== undefined && perGuildDaily !== undefined;

      const [userRecord, guildRecord] = await Promise.all([
        needUser ? store.get(day, "user", input.user!) : Promise.resolve(null),
        needGuild ? store.get(day, "guild", input.guild!) : Promise.resolve(null),
      ]);

      const remaining: {
        userRequests?: number;
        guildRequests?: number;
        userTokens?: number;
      } = {};

      if (input.user !== undefined && perUserDaily !== undefined) {
        remaining.userRequests = Math.max(
          0,
          perUserDaily - (userRecord?.requests ?? 0),
        );
      }

      if (input.guild !== undefined && perGuildDaily !== undefined) {
        remaining.guildRequests = Math.max(
          0,
          perGuildDaily - (guildRecord?.requests ?? 0),
        );
      }

      if (input.user !== undefined && perUserTokensDaily !== undefined) {
        remaining.userTokens = Math.max(
          0,
          perUserTokensDaily - (userRecord?.tokens ?? 0),
        );
      }

      const ok =
        (remaining.userRequests === undefined || remaining.userRequests > 0) &&
        (remaining.guildRequests === undefined || remaining.guildRequests > 0) &&
        (remaining.userTokens === undefined || remaining.userTokens > 0);

      return {
        ok,
        retryAfterMs: ok ? 0 : msUntilNextUtcMidnight(currentMs),
        remaining,
      };
    },

    async record(input: BudgetRecordInput = {}): Promise<void> {
      const day = getUtcDayKey(now());
      const tokens = input.usage
        ? (input.usage.totalTokens ??
          (input.usage.inputTokens ?? 0) + (input.usage.outputTokens ?? 0))
        : 0;

      const tasks: Promise<unknown>[] = [];
      if (input.user !== undefined) {
        tasks.push(
          store.increment(day, "user", input.user, {
            requests: 1,
            tokens,
          }),
        );
      }
      if (input.guild !== undefined) {
        tasks.push(
          store.increment(day, "guild", input.guild, {
            requests: 1,
            tokens,
          }),
        );
      }
      if (tasks.length > 0) {
        await Promise.all(tasks);
      }
    },
  };
}

export const budget = createBudget;
