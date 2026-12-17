Use when: You want a custom chat assistant with persona, memory, knowledge search, tools, approval resume, guards, rate limits, hooks, and localized outage handling in ~15 lines.

## `createAssistant(config)` overview

`createAssistant` from `@vybebot/ai/assistant` orchestrates the full bot turn lifecycle on top of L2 building blocks and L1 `ai.run()`:

1. **Pre-flight limits**: Checks `limits.perMinute` (cooldown) and daily `limits` (`perUserDaily`, `perGuildDaily`, `perUserTokensDaily`) before acquiring locks or calling the LLM.
2. **Thread lock & hooks**: Acquires `withThreadLock(resolvedThread)` and runs `hooks.beforeReply(ctx, input)` (which can rewrite `text`, append `system`, or return `{ cancel }`).
3. **Context assembly**: Loads history from `memory`, injects `profileText()` (when `profile` is enabled), adds the `search_knowledge` hint (when `knowledge` is enabled), and adds locale instructions.
4. **Tool loop & guards**: Calls `client.run()` with resolved `tools`, `guards` middleware, and `maxSteps`.
5. **Approvals or persistence**: If tools with `needsApproval` pause, stores pending state and calls `hooks.onApproval` so you can call `assistant.resume({ thread, approvals })`. Otherwise appends messages to `memory`, records `budget` usage, and runs `hooks.afterReply`.
6. **Outage safety**: `respond()` and `resume()` catch AI errors, call `hooks.onError(mappedError, ctx)`, and return `{ text: aiErrorMessage(...), error: mapped.reason }` instead of crashing your bot.

## Configuration options (`AssistantConfig`)

- `persona`: `string | ((ctx: AssistantContext) => string | Promise<string>)` (required)
- `model`: `"fast" | "smart" | "vision" | LanguageModel | { tier, fallback }`
- `store` / `persistentDataDir`: Pass `sqliteStore()` for persistence; if omitted, uses `sqliteStore({ persistentDataDir })` when `PERSISTENT_DATA_DIR` is set, else `memoryStore()`.
- `memory`: `false` to disable, an existing `AIMemoryV2`, or `{ scope?: "channel" | "user" | ((ctx) => string), window?, maxTokens?, compact?, profile? }`.
- `knowledge`: `false` to disable, an existing `Knowledge`, or `{ namespace: string | ((ctx) => string), embeddings?, chunk?, maxBytes? }`. Auto-registers `search_knowledge`.
- `tools`: Object or `(ctx: AssistantContext) => Record<...>` factory.
- `guards`: Array of `"promptInjection" | "redactSecrets" | "scrubSystemPrompt" | "moderation" | "tokenBudget"` or custom `LanguageModelMiddleware`.
- `limits`: `{ perMinute?, perUserDaily?, perGuildDaily?, perUserTokensDaily? }`.
- `locale`: `"auto"` (follows `input.locale`) or a fixed BCP-47 tag (e.g. `"es"`).
- `hooks`: `{ beforeReply?, afterReply?, onApproval?, onError? }`.

## Full example & dropping down a layer

```ts
// @check
import { z } from "zod";
import { defineTool, sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";

const store = sqliteStore();

export const assistant = createAssistant({
  store,
  persona: (ctx) => `You are a support assistant for guild ${ctx.guildId ?? "DM"}.`,
  model: { tier: "smart", fallback: ["fast"] },
  memory: { scope: "channel", window: 30, compact: true, profile: true },
  knowledge: { namespace: "docs" },
  guards: ["promptInjection", "redactSecrets", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50, perGuildDaily: 500 },
  locale: "auto",
  maxSteps: 6,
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
  // Drop down to L2 Knowledge to index documents directly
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

- `assistant.knowledge` is `null` when `knowledge.namespace` is a function `(ctx) => string` (because namespaces are resolved per context); use a static string namespace or share a `createKnowledge` instance if you need `assistant.knowledge` directly.
- `assistant.resume({ thread, approvals })` reads pending run state from an in-process `Map`, so pending approvals do not survive a process restart (and throw `AIRequestError` `no_pending_approval` if missing).
- Omitting `store` when `PERSISTENT_DATA_DIR` is unset falls back to `memoryStore()`, losing memory, profiles, knowledge docs, and daily usage counters on restart.
- `assistant.model` returns `undefined` if `model` was passed as a raw string ID (e.g. `"gpt-4o-mini"`) instead of `{ tier, fallback }` or an L0 `LanguageModel`.

Go lower: [Memory (L2)](../building-blocks/memory.md) | [Knowledge (L2)](../building-blocks/knowledge.md) | [Tools and Approvals (L2)](../building-blocks/tools-and-approvals.md) | [Guards (L2)](../building-blocks/guards.md) | [Limits and Budget (L2)](../building-blocks/limits-and-budget.md)
Go higher: [Discord Adapter (L4)](./discord-adapter.md) | [Telegram Adapter (L4)](./telegram-adapter.md) | [AI Channel Recipe (L4)](../recipes/ai-channel.md)
