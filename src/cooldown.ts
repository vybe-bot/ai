import type { AICooldown, AICooldownOptions } from "./types.js";

const DEFAULT_PER_MINUTE = 10;
const DEFAULT_WINDOW_MS = 60_000;

export interface CreateCooldownConfig extends AICooldownOptions {
  readonly now?: () => number;
}

export function createCooldown(defaults: CreateCooldownConfig = {}): AICooldown {
  const now = defaults.now ?? (() => Date.now());
  const buckets = new Map<string, number[]>();

  function resolveWindow(options?: AICooldownOptions): { limit: number; windowMs: number } {
    const windowMs = options?.windowMs ?? defaults.windowMs ?? DEFAULT_WINDOW_MS;
    const limit =
      options?.max ??
      options?.perMinute ??
      defaults.max ??
      defaults.perMinute ??
      DEFAULT_PER_MINUTE;
    return {
      limit: Math.max(1, Math.floor(limit)),
      windowMs: Math.max(1, Math.floor(windowMs)),
    };
  }

  function prune(userId: string, windowMs: number, current: number): number[] {
    const cutoff = current - windowMs;
    const existing = buckets.get(userId);
    if (!existing) return [];
    const kept = existing.filter((ts) => ts > cutoff);
    if (kept.length === 0) {
      buckets.delete(userId);
    } else {
      buckets.set(userId, kept);
    }
    return kept;
  }

  return {
    allow(userId, options) {
      const current = now();
      const { limit, windowMs } = resolveWindow(options);
      const timestamps = prune(userId, windowMs, current);
      if (timestamps.length >= limit) {
        return false;
      }
      timestamps.push(current);
      buckets.set(userId, timestamps);
      return true;
    },

    retryAfter(userId, options) {
      const current = now();
      const { limit, windowMs } = resolveWindow(options);
      const timestamps = prune(userId, windowMs, current);
      if (timestamps.length < limit) {
        return 0;
      }
      const oldest = timestamps[0];
      return Math.max(0, oldest + windowMs - current);
    },

    reset(userId) {
      if (userId === undefined) {
        buckets.clear();
      } else {
        buckets.delete(userId);
      }
    },
  };
}
