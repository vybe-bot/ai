---
name: vybebot-ai
description: Build AI features, chatbots, auto-replies, summaries, moderation, knowledge bases, and ticket support in Discord and Telegram bots using @vybebot/ai (VybeBot AI Gateway, OpenAI, ChatGPT, Anthropic Claude, Google Gemini, Groq).
---

# `@vybebot/ai` Skill

## Hard rules

1. Install `"@vybebot/ai": "^1.1.0"` (always use a caret `^`, never an exact pin).
2. Never import provider SDKs (`openai`, `@anthropic-ai/sdk`, `@google/genai`) or `ai` directly; import AI SDK primitives from `@vybebot/ai/core` and models from `@vybebot/ai/models`.
3. Never write `VYBEBOT_AI_*` environment variables manually in `.env` or code — the VybeBot AI connector sets them on deploy.
4. Never log prompt or response content; rely on the built-in `onError` handler or log only `reason`, `code`, and `requestId`.
5. Use `aiErrorMessage(error, { locale, audience: "member" })` for user-facing error replies and `isAIUnavailable(error)` only for outages/capacity issues.
6. Check `getProjectAiStatus` (if available) before diagnosing "AI doesn't work" as missing credits.
7. For BYOK keys pasted by users in chat, never echo them back; move them to secure env vars and instruct the user to rotate them.
8. Keep persistent bot data (`sqliteStore()`) under `$PERSISTENT_DATA_DIR` (or pass the bot's shared `DatabaseSync` via `sqliteStore({ db })`).

## Decision ladder

1. **Recipe fits (L4):** Use `@vybebot/ai/recipes` (`aiChannel`, `ticketSupport`, `serverHelper`, `moderator`, `persona`). Eject by copying the recipe into bot source when custom flows are needed.
2. **Custom behavior on a standard chat loop (L3 + L4):** Use `createAssistant` (`@vybebot/ai/assistant`) with `discord.attach` (`@vybebot/ai/discord`) or `telegram.attach` (`@vybebot/ai/telegram`).
3. **Custom multi-step / tool / RAG pipeline (L2 + L1):** Compose `sqliteStore`, `createMemory`, `createKnowledge`, `defineTool`, `guards`, `budget`, `streamToMessage` with `ai.run` / `ai.chat` / `ai.object` / `ai.classify` (`@vybebot/ai`).
4. **Raw AI SDK control or custom modalities (L0 + Core):** Use `vybe.model()` / `vybe.embeddingModel()` / `vybe.credentials()` (`@vybebot/ai/models`) with `@vybebot/ai/core`.

## Router table

| User wants | Read reference |
| --- | --- |
| Gateway connector, credits, spend caps, deploy flow | `references/setup/gateway.md` |
| BYOK keys (`AI_PROVIDER`, `AI_PROVIDERS` failover) | `references/setup/byok.md` |
| Single AI chat channel (`/ai setup` + mentions elsewhere) | `references/recipes/ai-channel.md` |
| Auto-reply in ticket channels + staff pause + Call Staff button | `references/recipes/ticket-support.md` |
| Server-aware Q&A with `/ask teach\|forget\|list` + server tools | `references/recipes/server-helper.md` |
| AI moderation with approval buttons for kick/timeout/ban | `references/recipes/moderator.md` |
| Companion/persona bot remembering user profiles | `references/recipes/persona.md` |
| Custom assistant config, hooks, limits, outage handling | `references/assistant/create-assistant.md` |
| Discord adapter (`attach`, `replyTo`, slash, approval buttons) | `references/assistant/discord-adapter.md` |
| Telegram grammY adapter (`attach`, `replyTo`, inline approvals) | `references/assistant/telegram-adapter.md` |
| Thread/user memory v2, compaction, profiles, `sqliteStore` | `references/building-blocks/memory.md` |
| Local knowledge base / RAG (`createKnowledge`, BM25, hybrid) | `references/building-blocks/knowledge.md` |
| Zod/Standard Schema tools, `needsApproval`, Discord/TG tools | `references/building-blocks/tools-and-approvals.md` |
| Guards (`promptInjection`, `redactSecrets`, `scrubSystemPrompt`, `moderation`) | `references/building-blocks/guards.md` |
| Cooldowns, daily request/token budgets, `ai.credits()` | `references/building-blocks/limits-and-budget.md` |
| Message splitting, `streamToMessage`, `typing` | `references/building-blocks/streaming-and-io.md` |
| L1 `chat`, `stream`, `text`, `embed`, `run`, `ModelMessage` | `references/primitives/chat-stream-run.md` |
| Structured `ai.object` & `ai.classify` | `references/primitives/object-and-classify.md` |
| L0 `vybe.model`, fallback chains, `@vybebot/ai/core` | `references/low-level/models-and-core.md` |
| Error reasons, locales, troubleshooting | `references/errors-and-troubleshooting.md` |
| Upgrading 1.0 bots to 1.1 | `references/migrating-from-1.0.md` |
| Complete exported TypeScript signatures | `references/api-reference.md` |

## Canonical example

```ts
// @check
import { Client, GatewayIntentBits } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { discord } from "@vybebot/ai/discord";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const assistant = createAssistant({
  persona: "Friendly, concise server helper.",
  model: { tier: "smart", fallback: ["fast"] },
  store: sqliteStore(),
  memory: { scope: "channel", window: 30, compact: true, profile: true },
  guards: ["promptInjection", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50 },
});

discord.attach(client, assistant, {
  reply: "mention",
  slash: { name: "ask" },
});
```
