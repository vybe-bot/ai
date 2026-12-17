Use when: Building a custom chat assistant at L3 with `createAssistant` (`@vybebot/ai/assistant`), configuring persona, memory, knowledge, tools, persisted approvals, guards, limits, and hooks.

## `createAssistant(config)` turn lifecycle

`createAssistant` orchestrates the full bot turn on top of L2 building blocks and L1 `client.run()`:

1. **Pre-flight limits**: Checks `limits.perMinute` (cooldown) and daily `limits` (`perUserDaily`, `perGuildDaily`, `perUserTokensDaily`) before acquiring locks or calling the LLM.
2. **Thread lock & `beforeReply`**: Acquires `withThreadLock(resolvedThread)` (clears any stale pending approval on `respond()`), then runs `hooks.beforeReply(ctx, input)` which can rewrite `text`, inject `system`, or `{ cancel: "..." }`.
3. **Context assembly**: Loads history from `memory`, injects `profileText()`, adds the `search_knowledge` hint (when `knowledge` is enabled), and appends locale instructions.
4. **Tool loop & guards**: Calls `client.run()` with resolved `tools`, `guards` middleware, and `maxSteps`.
5. **Approval pause or persistence**: If `needsApproval` tools pause, saves pending run state in `store.profiles` and invokes `hooks.onApproval`. Otherwise appends to `memory`, records `budget` usage, and runs `hooks.afterReply`.
6. **Outage safety**: Both `respond()` and `resume()` catch AI errors, call `hooks.onError(mappedError, ctx)`, and return `{ text: aiErrorMessage(...), error: mapped.reason }` instead of throwing.

## Configuration options (`AssistantConfig`)

| Option | Type | Purpose |
| --- | --- | --- |
| `persona` | `string \| ((ctx) => string \| Promise<string>)` | Required system prompt / character instructions |
| `model` | `"fast" \| "smart" \| "vision" \| LanguageModel \| { tier, fallback }` | Model selection (default `"fast"` / gateway default) |
| `store` / `persistentDataDir` | `AIStore` / `string` | Pass `sqliteStore()`; if omitted, uses SQLite when `PERSISTENT_DATA_DIR` is set, else `memoryStore()` |
| `memory` | `false \| AIMemoryV2 \| { scope?, window?, maxTokens?, compact?, profile? }` | `scope`: `"channel"` (default), `"user"`, or `(ctx) => string` |
| `knowledge` | `false \| Knowledge \| { namespace, embeddings?, chunk?, maxBytes? }` | Auto-registers `search_knowledge` tool |
| `tools` | `Record<...> \| ((ctx) => Record<...> \| Promise<...>)` | Static or per-turn tools |
| `guards` | `("promptInjection" \| "redactSecrets" \| "scrubSystemPrompt" \| "moderation" \| "tokenBudget" \| LanguageModelMiddleware)[]` | Guard middleware stack |
| `limits` | `{ perMinute?, perUserDaily?, perGuildDaily?, perUserTokensDaily? }` | Rate limits and daily quotas |
| `locale` | `"auto" \| string` | `"auto"` follows `input.locale`; or fixed BCP-47 tag (e.g. `"es"`) |
| `maxSteps` | `number` | Max tool-loop steps (default `8`) |
| `pendingApprovalTtlMs` | `number` | TTL for paused approvals (default `15 * 60 * 1000`, 15 minutes) |
| `hooks` | `{ beforeReply?, afterReply?, onApproval?, onError? }` | Lifecycle callbacks |

## Persisted approvals and `resume()`

When a tool with `needsApproval: true` pauses, `createAssistant` stores pending state both in memory and in `store.profiles` under scope `"assistant:pending"` keyed by `thread` (with `expiresAt = Date.now() + pendingApprovalTtlMs`). Circular or non-JSON fields inside `context` are sanitized automatically.

- **Survives restarts**: With `sqliteStore()`, a restarted bot process can call `assistant.resume({ thread, approvals })` and finish execution seamlessly.
- **Expiry & stale cleanup**: If `resume()` is called after `pendingApprovalTtlMs` elapses (or when no pending run exists), it clears the entry and returns `{ text: "This request expired, ask again.", error: "bad_request" }`. Starting a new `respond()` on the same `thread` clears any older pending approval.
- **Chained approvals**: If a resumed turn triggers another `needsApproval` tool, pending state is refreshed with a new `expiresAt` and `hooks.onApproval` fires again.
- **Adapter integration**: `discord.attach` and `telegram.attach` turn `reply.pendingApprovals` into Approve/Deny buttons and call `assistant.resume()` automatically when clicked.

## Reply shape and hooks (`AssistantReply`, `AssistantHooks`)

Both `respond()` and `resume()` resolve to `AssistantReply`:

- `text`: Final assistant text (or localized error message / `"This action requires approval before continuing."`).
- `chunks(target?)`: Splits `text` cleanly for `"discord"` (2000 chars, default) or `"telegram"` (4096 chars).
- `pendingApprovals`: Array of `{ id, toolName, args }` awaiting confirmation.
- `usage`: `{ inputTokens, outputTokens, totalTokens, cachedInputTokens? }` (zeroed on pre-flight limit/expiry replies).
- `error`: Optional `AIErrorReason` (`"rate_limited"`, `"insufficient_credits"`, `"bad_request"`, etc.) when a limit or outage occurred.

Hooks let you customize behavior without leaving L3: `beforeReply(ctx, input)` can return `{ text?, system?, cancel? }`, `afterReply(ctx, reply)` runs after normal or paused replies, `onApproval(ctx, approvals)` fires when tools pause, and `onError(err, ctx)` receives mapped errors.

## Full example & dropping down a layer

```ts
// @check
import { z } from "zod";
import { defineTool, sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";

const store = sqliteStore({ path: ":memory:" });

export const assistant = createAssistant({
  store,
  persona: (ctx) => `You are a support assistant for guild ${ctx.guildId ?? "DM"}.`,
  model: { tier: "fast" },
  memory: { scope: "channel", window: 30, compact: true, profile: true },
  knowledge: { namespace: "docs" },
  guards: ["promptInjection", "redactSecrets", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50, perGuildDaily: 500 },
  locale: "auto",
  maxSteps: 6,
  pendingApprovalTtlMs: 10 * 60 * 1000,
  tools: {
    lookupOrder: defineTool({
      description: "Look up an order status by order ID.",
      schema: z.object({ orderId: z.string() }),
      needsApproval: true,
      execute: async ({ orderId }) => ({ orderId, status: "shipped" }),
    }),
  },
  hooks: {
    beforeReply: (_ctx, input) => {
      if (input.text.trim().length === 0) return { cancel: "Please enter a question." };
    },
    onError: (err, ctx) => {
      console.warn(`Assistant error in thread=${ctx.thread}:`, err);
    },
  },
});

export async function runAndDropDown(): Promise<void> {
  await assistant.knowledge?.add({
    title: "Refund Policy",
    text: "Refunds are processed within 5 business days for unused plans.",
  });

  const reply = await assistant.respond({
    thread: "chan-1",
    user: { id: "user-1", name: "Alice" },
    text: "Check order ORD-42",
    locale: "en",
  });

  if (reply.pendingApprovals.length > 0) {
    const resumed = await assistant.resume({
      thread: "chan-1",
      approvals: reply.pendingApprovals.map((a) => ({ id: a.id, approved: true })),
    });
    console.log(resumed.chunks("discord"), resumed.usage.totalTokens);
  }

  // Drop down to L2 Memory, L2 Tools, or L0 LanguageModel
  const mem = assistant.memory("chan-1", "user-1");
  const resolvedTools = await assistant.tools({ thread: "chan-1", user: { id: "user-1" } });
  const underlyingModel = assistant.model;
  void mem;
  void resolvedTools;
  void underlyingModel;
}
```

## Pitfalls

- `assistant.knowledge` is `null` when `knowledge.namespace` is a function `(ctx) => string`; pass a static namespace or a shared `createKnowledge` instance if you need direct access.
- Omitting `store` when `PERSISTENT_DATA_DIR` is unset falls back to `memoryStore()`, losing memory, profiles, knowledge docs, usage counters, and pending approvals on restart.
- `assistant.model` returns `undefined` if `model` was passed as a raw string ID (such as `"fast"`) instead of `{ tier, fallback }` or an L0 `LanguageModel`.
- Functions or live objects inside `respond({ context })` are stripped when persisting pending approvals; reconstruct ephemeral handles (like Discord `guild` or `interaction`) on `resume()` if your tools need them.

Go lower: [Memory and Knowledge](./memory-and-knowledge.md) | [Tools and I/O](./tools-and-io.md) | [Safety and Limits](./safety-and-limits.md)
Go higher: [Adapters](./adapters.md) | [Recipes](./recipes.md) | [API Reference](./api-reference.md)
