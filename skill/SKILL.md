---
name: vybebot-ai
description: Build AI features, chatbots, auto-replies, summaries, moderation, knowledge bases, and ticket support in Discord and Telegram bots using @vybebot/ai (VybeBot AI Gateway, OpenAI, ChatGPT, Anthropic Claude, Google Gemini, Groq).
---

# `@vybebot/ai` Skill

## Hard rules

1. Install `"@vybebot/ai": "^1.2.0"` (always use a caret `^`, never an exact pin).
2. Never import provider SDKs (`openai`, `@anthropic-ai/sdk`, `@google/genai`) or `ai` directly; import AI SDK primitives from `@vybebot/ai/core` and models from `@vybebot/ai/models`.
3. Never write `VYBEBOT_AI_*` environment variables manually in `.env` or code — the VybeBot AI connector sets them on deploy.
4. Never log prompt or response content; rely on the built-in `onError` handler or log only `reason`, `code`, and `requestId`.
5. Use `aiErrorMessage(error, { locale, audience: "member" })` for user-facing error replies and `isAIUnavailable(error)` only for outages/capacity issues.
6. Check `getProjectAiStatus` (if available) before diagnosing "AI doesn't work" as missing credits.
7. For BYOK keys pasted by users in chat, never echo them back; move them to secure env vars and instruct the user to rotate them.
8. Keep persistent bot data (`sqliteStore()`) under `$PERSISTENT_DATA_DIR` (or pass the bot's shared `DatabaseSync` via `sqliteStore({ db })`).
9. For a knowledge base the server builds by itself, use `@vybebot/ai/ingest`; never hand-write backfill, sync, or delete handling.
10. Leave `maxTokens` (and `guards.tokenBudget({ maxOutputTokens })`) unset, or give it at least 2000. VybeBot tiers can route to reasoning models, and the thinking counts against the limit: a cap of a few hundred tokens often ends with no answer at all (`ai.object` then throws `AIRequestError` with `code: "output_truncated"`). Limit reply length in the prompt, not with a small `maxTokens`.
10. Keep `discordChannels` visibility on `"auto"` unless the user asks otherwise.

## Decision ladder

1. **Recipe fits (L4):** Use `@vybebot/ai/recipes` (`aiChannel`, `ticketSupport`, `serverHelper`, `moderator`, `persona`). Eject by copying the recipe into bot source when custom flows are needed.
2. **Custom behavior on a standard chat loop (L3 + L4):** Use `createAssistant` (`@vybebot/ai/assistant`) with `discord.attach` (`@vybebot/ai/discord`) or `telegram.attach` (`@vybebot/ai/telegram`).
3. **Bot should learn from server content, tickets, or websites:** Use `createIngestor` (`@vybebot/ai/ingest`) with built-in sources (`discordChannels`, `tickets`, `webPage`), or write a custom `IngestSource` for other data.
4. **Custom multi-step / tool / RAG pipeline (L2 + L1):** Compose `sqliteStore`, `createMemory`, `createKnowledge`, `defineTool`, `guards`, `budget`, `streamToMessage` with `ai.run` / `ai.chat` / `ai.object` / `ai.classify` (`@vybebot/ai`).
5. **Raw AI SDK control or custom modalities (L0 + Core):** Use `vybe.model()` / `vybe.embeddingModel()` / `vybe.credentials()` (`@vybebot/ai/models`) with `@vybebot/ai/core`.

## Router table

| User wants | Read reference |
| --- | --- |
| Gateway connector, credits, spend caps, BYOK (`AI_PROVIDER`, `AI_PROVIDERS`) | `references/setup.md` |
| Ready-made bot features (`aiChannel`, `ticketSupport`, `serverHelper`, `moderator`, `persona`) | `references/recipes.md` |
| Custom assistant config, hooks, limits, approval persistence & outage handling | `references/assistant.md` |
| Discord & Telegram adapters (`attach`, `replyTo`, slash, safe approval buttons) | `references/adapters.md` |
| Auto-learning knowledge base, sync channels, learn from tickets or a website | `references/ingestion.md` |
| Thread/user memory v2, compaction, profiles, `sqliteStore`, RAG / `createKnowledge` | `references/memory-and-knowledge.md` |
| Zod/Standard Schema tools, `needsApproval`, Discord/TG tools, `streamToMessage`, `typing` | `references/tools-and-io.md` |
| Guards (`promptInjection`, `redactSecrets`, `scrubSystemPrompt`, `moderation`), `cooldown`, `budget` | `references/safety-and-limits.md` |
| L1 `chat`/`stream`/`run`/`object`/`classify`, L0 `vybe.model`, fallback, `@vybebot/ai/core` | `references/primitives.md` |
| Error reasons, locales, `getProjectAiStatus`, upgrading 1.0 bots to 1.1 | `references/troubleshooting.md` |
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
  model: "fast",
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
