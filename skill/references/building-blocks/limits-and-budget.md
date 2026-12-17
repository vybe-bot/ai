Use when: you want to rate-limit users with sliding-window cooldowns, enforce daily per-user/per-guild request or token quotas, or read remaining VybeBot gateway credits (`@vybebot/ai`).

## Per-user sliding-window cooldowns (`ai.cooldown`)

Every `AIClient` exposes `ai.cooldown` (or create an isolated limiter with `createCooldown(defaults)`):

- `allow(userId, { perMinute?, max?, windowMs? })` — Returns `true` and records the hit if the user is under the limit (default `10` hits per `60_000` ms), or `false` if throttled.
- `retryAfter(userId, options?)` — Returns `0` when allowed, or milliseconds until the oldest hit leaves the window.
- `reset(userId?)` — Clears one user's window or all buckets.

Note: `ai.cooldown` is in-memory per process—ideal for spam protection, not billing quotas.

## Persistent daily budgets (`budget` / `createBudget`)

`budget` (alias of `createBudget`) persists daily counters in the `ai_usage` table (`day`, `scope`, `id`, `requests`, `tokens`) keyed by UTC date (`YYYY-MM-DD`):

- `store`: Optional `AIStoreUsage` (pass `myStore.usage`, not `myStore`). If omitted, it opens `$PERSISTENT_DATA_DIR/vybebot-ai.sqlite` automatically or falls back to RAM.
- `perUserDaily`: Max requests per UTC day for `user`.
- `perGuildDaily`: Max requests per UTC day for `guild`.
- `perUserTokensDaily`: Max tokens per UTC day for `user`.

Methods:
- `check({ user?, guild? })` → `{ ok, retryAfterMs, remaining: { userRequests?, guildRequests?, userTokens? } }`. When `ok` is `false`, `retryAfterMs` is the time until next UTC midnight.
- `record({ user?, guild?, usage })` → Increments `requests` by `1` and `tokens` by `usage.totalTokens ?? (inputTokens + outputTokens)`.

## Workspace gateway credits (`ai.credits()`)

`ai.credits()` returns the latest `number` parsed from the `X-VybeBot-Credits-Remaining` response header on VybeBot AI Gateway calls, or `null` before the first gateway response (and always `null` on BYOK providers).

```ts
// @check
import { ai, budget, sqliteStore } from "@vybebot/ai";

const store = sqliteStore({ path: ":memory:" });
const limiter = budget({
  store: store.usage,
  perUserDaily: 25,
  perGuildDaily: 250,
  perUserTokensDaily: 50_000,
});

export async function handleGuardedRequest(
  userId: string,
  guildId: string,
  prompt: string,
): Promise<string> {
  if (!ai.cooldown.allow(userId, { perMinute: 5 })) {
    const waitSec = Math.ceil(ai.cooldown.retryAfter(userId, { perMinute: 5 }) / 1000);
    return `Slow down! Try again in ${waitSec}s.`;
  }

  const quota = await limiter.check({ user: userId, guild: guildId });
  if (!quota.ok) {
    const hours = Math.ceil(quota.retryAfterMs / 3_600_000);
    return `Daily AI limit reached. Resets in ~${hours}h (UTC).`;
  }

  const result = await ai.chat({
    messages: [{ role: "user", content: prompt }],
  });

  await limiter.record({
    user: userId,
    guild: guildId,
    usage: result.usage,
  });

  const remainingCredits = ai.credits();
  if (remainingCredits !== null && remainingCredits < 1) {
    console.warn("Low VybeBot AI credits:", remainingCredits);
  }

  return result.text;
}
```

## Pitfalls

- **Passing `AIStore` instead of `AIStoreUsage` to `budget({ store })`**: `budget` expects `store.usage` (`AIStoreUsage`), not the full `AIStore` returned by `sqliteStore()`.
- **Passing different options to `allow()` and `retryAfter()`**: Because `ai.cooldown` shares one sliding bucket per `userId`, pass the exact same `{ perMinute }` / `{ max, windowMs }` options to both `allow()` and `retryAfter()`.
- **Forgetting `budget.record()`**: `check()` only reads usage; counters do not increment unless you call `record({ user, guild, usage })` after the AI call completes.
- **Calling `ai.credits()` at startup**: `ai.credits()` is passive (updated from gateway response headers), so it returns `null` until at least one gateway call has finished.

Go lower: [chat, stream, and run](../primitives/chat-stream-run.md)
Go higher: [createAssistant](../assistant/create-assistant.md)
