Use when: you want input/output safety middlewares (`guards`: prompt injection, secret/PII redaction, system-prompt leak scrubbing, moderation, token capping), sliding-window cooldowns (`ai.cooldown`), daily quotas (`budget`), or remaining gateway credits (`ai.credits()`).

Every guard in `guards` is an AI SDK v4 `LanguageModelMiddleware`. They work identically in `createAI({ use })`, per-call `use` on L1 methods (`chat`, `stream`, `object`, `classify`, `run`), and `wrapLanguageModel` from `@vybebot/ai/core`.

## Built-in `guards` middlewares

- **`guards.promptInjection({ action?, deep?, classifyFn?, ai? })`**
  - Scans all `user` messages with heuristic injection rules; set `deep: true` to also run a `"fast"` classifier (`"safe" | "prompt_injection"`).
  - `action: "flag"` (default) attaches `providerMetadata.vybebot.promptInjection = { flagged: true, reasons }` on completion. `action: "block"` throws `AIRequestError` (`code: "prompt_injection"`).
- **`guards.redactSecrets()`**
  - Replaces API keys (`sk-`, `sk-proj-`, `sk-ant-`, `sk-or-`, `gsk_`, `AIza`, `xai-`, `ghp_`, `github_pat_`), `Bearer` tokens, emails, and phone numbers with `[REDACTED]` in both prompts and generated/streamed output.
- **`guards.scrubSystemPrompt({ minSpan?, action? })`**
  - Detects when model output repeats any `minSpan`-character (default `40`) span from a `system` message.
  - `action: "redact"` (default) replaces leaked spans with `[REDACTED]`; `action: "block"` throws `AIRequestError` (`code: "system_prompt_leak"`).
- **`guards.moderation({ categories?, action?, classifyFn?, ai? })`**
  - Classifies the latest `user` message against `categories` (default: `["safe", "harassment", "hate", "self_harm", "sexual", "violence"]`).
  - `action: "flag"` (default) sets `providerMetadata.vybebot.moderation`; `action: "block"` throws `AIRequestError` (`code: "moderation_flagged"`).
- **`guards.tokenBudget({ maxInputTokens?, maxOutputTokens? })`**
  - Preserves `system` messages while dropping the oldest non-system messages past `maxInputTokens` (~4 chars/token), and caps `maxOutputTokens`.
  - `maxOutputTokens` includes reasoning tokens. Keep it at 2000 or more (or leave it out) when the model may be a reasoning model; a cap of a few hundred tokens can leave no room for the answer.

## Middleware order

When both client and call specify `use`, they execute in order `[...client.use, ...call.use]`:

```ts
// @check
import { createAI, guards } from "@vybebot/ai";
import {
  generateText,
  wrapLanguageModel,
  type LanguageModel,
} from "@vybebot/ai/core";
import { vybe } from "@vybebot/ai/models";

// 1. Client-wide + per-call `use` on L1
const safeAI = createAI({
  use: [
    guards.redactSecrets(),
    guards.tokenBudget({ maxInputTokens: 4000, maxOutputTokens: 2000 }),
  ],
});

export async function guardedReply(userText: string): Promise<string> {
  const res = await safeAI.chat({
    model: "fast",
    system: "Internal policy: never share secret deployment tokens.",
    messages: [{ role: "user", content: userText }],
    use: [
      guards.promptInjection({ action: "block" }),
      guards.scrubSystemPrompt({ minSpan: 32, action: "redact" }),
    ],
  });
  return res.text;
}

// 2. Direct L0 + @vybebot/ai/core usage via wrapLanguageModel
export async function coreGuardedGenerate(prompt: string): Promise<string> {
  const model = wrapLanguageModel({
    model: vybe.model("fast") as Exclude<LanguageModel, string>,
    middleware: [
      guards.moderation({ action: "block" }),
      guards.redactSecrets(),
    ],
  });

  const { text } = await generateText({ model, prompt });
  return text;
}
```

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
    model: "fast",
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

- **Treating `action: "flag"` as throwing**: Both `promptInjection()` and `moderation()` default to `action: "flag"`, which lets the call proceed and attaches metadata under `providerMetadata.vybebot`. Pass `{ action: "block" }` when you want an `AIRequestError` thrown.
- **Short `system` prompts with `scrubSystemPrompt`**: The default `minSpan` is `40` characters; a shorter system prompt won't trigger detection unless you lower `minSpan` (beware false positives if lowered too far).
- **Double cost with `deep: true` or `moderation`**: Deep prompt injection and `moderation()` each make an extra `"fast"` classification call per request unless you provide a custom `classifyFn`.
- **Stream buffering latency**: `redactSecrets()` and `scrubSystemPrompt()` hold a small character tail while streaming so split tokens (like `Bearer ...` or leaked system spans) are scrubbed before reaching the user.
- **Passing `AIStore` instead of `AIStoreUsage` to `budget({ store })`**: `budget` expects `store.usage` (`AIStoreUsage`), not the full `AIStore` returned by `sqliteStore()`.
- **Untrusted retrieved content (`@vybebot/ai/ingest` / `createKnowledge`)**: `guards.promptInjection()` scans `role: "user"` messages only. Ingested chat arrives as tool output, so `kb.asTool()` screens retrieved chunks with `detectPromptInjection` (default `"drop"`) and wraps remaining passages in a quoted `<untrusted_knowledge>` block. Keep `discordChannels` visibility on `"auto"` so private channels never land in public namespaces, and never drop `op === "delete"` events in custom ingestion steps.
- **Passing different options to `allow()` and `retryAfter()`**: Because `ai.cooldown` shares one sliding bucket per `userId`, pass the exact same `{ perMinute }` / `{ max, windowMs }` options to both `allow()` and `retryAfter()`.
- **Forgetting `budget.record()`**: `check()` only reads usage; counters do not increment unless you call `record({ user, guild, usage })` after the AI call completes.
- **Calling `ai.credits()` at startup**: `ai.credits()` is passive (updated from gateway response headers), so it returns `null` until at least one gateway call has finished.

Go lower: [primitives](./primitives.md) and [API reference](./api-reference.md)
Go higher: [Ingestion](./ingestion.md), [createAssistant](./assistant.md), and [Discord and Telegram adapters](./adapters.md)
