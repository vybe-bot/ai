# `@vybebot/ai`

Provider-agnostic AI SDK, assistant runtime, and Discord/Telegram bot helpers for Node.js (**>= 22.13.0**, ESM + CommonJS `require()` compatible).

- **Five clean layers**: start with ready-made Discord recipes (L4) or `createAssistant` (L3), compose independent memory/knowledge/guards/budget building blocks (L2), use simple primitives (`chat`, `stream`, `object`, `classify`, `run`) (L1), or drop down to `vybe.model()` + `@vybebot/ai/core` (L0).
- **Zero provider lock-in**: switch between the VybeBot AI Gateway, OpenAI, Anthropic, Google Gemini, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, Ollama, or custom endpoints via environment variables (`AI_PROVIDER`, `AI_PROVIDERS=google,groq`, `AI_API_KEY`).
- **Built-in SQLite persistence**: uses Node's native `node:sqlite` (WAL mode, zero native addons) under `$PERSISTENT_DATA_DIR/vybebot-ai.sqlite`, or shares your existing `DatabaseSync` via `sqliteStore({ db })`.

## Installation

```bash
npm install @vybebot/ai
```

Optional peer dependencies (only install what you use): `zod` (`>=3.24` or `4.x`), `discord.js` (`^14`), `grammy` (`^1`).

## Choose your level

| Layer | Who it's for | What it gives | Import |
| --- | --- | --- | --- |
| **L4 Recipes & Adapters** | Fast bot features | `aiChannel`, `ticketSupport`, `serverHelper`, `moderator`, `persona`, plus `discord.attach` & `telegram.attach` | `@vybebot/ai/recipes`, `@vybebot/ai/discord`, `@vybebot/ai/telegram` |
| **L3 Assistant** | Custom chat loop in ~10 lines | `createAssistant`: persona, memory, knowledge, guards, limits, approval resume, localized outage replies | `@vybebot/ai/assistant` |
| **L2 Building Blocks** | Custom pipelines | `sqliteStore`, `memoryStore`, `createMemory`, `createKnowledge`, `defineTool`, `guards.*`, `budget`, `discordTools`, `telegramTools`, `streamToMessage`, `typing` | `@vybebot/ai` |
| **L1 Primitives** | Direct LLM calls | `ai.chat`, `ai.stream`, `ai.text`, `ai.object`, `ai.classify`, `ai.embed`, `ai.run` (with `needsApproval` & `use` middleware) | `@vybebot/ai` |
| **L0 Models & Core** | Raw AI SDK or third-party libs | `vybe.model(tier, { fallback })`, `vybe.embeddingModel()`, `vybe.credentials()`, `vybe.models()`, pinned `ai` v7 exports | `@vybebot/ai/models`, `@vybebot/ai/core` |

Every higher layer exposes its underlying parts (`assistant.model`, `assistant.memory()`, `assistant.knowledge`, `assistant.tools()`) so you can drop down a layer without rewriting.

## Quick start (L4 + L3 Assistant)

```ts
import { Client, GatewayIntentBits } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { discord } from "@vybebot/ai/discord";

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});

const assistant = createAssistant({
  persona: "You are a helpful Discord assistant.",
  model: { tier: "smart", fallback: ["fast"] },
  store: sqliteStore(),
  memory: { scope: "channel", window: 30, compact: true, profile: true },
  guards: ["promptInjection", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50 },
});

discord.attach(client, assistant, { reply: "mention", slash: { name: "ask" } });
```

## Quick start (L1 Primitives — 1.0 compatible)

```ts
import { ai, aiErrorMessage, isAIUnavailable } from "@vybebot/ai";

const tools = {
  getServerTime: {
    description: "Return the current UTC time.",
    parameters: { type: "object", properties: {} },
    execute: () => ({ utc: new Date().toISOString() }),
  },
};

client.on("messageCreate", async (message) => {
  if (message.author.bot || !message.mentions.has(client.user!)) return;

  if (!ai.cooldown.allow(message.author.id, { perMinute: 6 })) {
    const seconds = Math.ceil(ai.cooldown.retryAfter(message.author.id, { perMinute: 6 }) / 1000);
    await message.reply(`Please wait ${seconds}s before asking again.`);
    return;
  }

  const memory = ai.memory(`discord:${message.channelId}`, {
    system: "You are a helpful Discord assistant.",
    maxMessages: 20,
  });

  try {
    const result = await ai.run({
      messages: memory.with(message.content),
      tools,
      maxSteps: 8,
    });
    memory.save(result);

    for (const chunk of ai.split(result.text, "discord")) {
      await message.reply(chunk);
    }
  } catch (error) {
    if (isAIUnavailable(error)) {
      await message.reply(aiErrorMessage(error, { locale: message.guild?.preferredLocale }));
      return;
    }
    throw error;
  }
});
```

## Custom `AIStore` adapter example (Postgres)

Implement the minimal `AIStore` interface (`messages` and `profiles`) to back `createMemory` and `createAssistant` with Postgres or any database:

```ts
import type { AIStore } from "@vybebot/ai";

export function postgresStore(pool: { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> }): AIStore {
  return {
    messages: {
      async load(thread, opts) {
        const limit = opts?.limit ?? 100;
        const { rows } = await pool.query(
          "SELECT id, author_id, author_name, message_json, is_summary, created_at FROM (SELECT * FROM ai_messages WHERE thread = $1 ORDER BY id DESC LIMIT $2) t ORDER BY id ASC",
          [thread, limit],
        );
        return rows.map((r) => ({ id: r.id, authorId: r.author_id, authorName: r.author_name, message: r.message_json, isSummary: r.is_summary, createdAt: r.created_at }));
      },
      async append(thread, msgs) {
        for (const m of msgs) {
          await pool.query(
            "INSERT INTO ai_messages (thread, author_id, author_name, message_json, is_summary, created_at) VALUES ($1, $2, $3, $4, $5, $6)",
            [thread, m.authorId ?? null, m.authorName ?? null, JSON.stringify(m.message), Boolean(m.isSummary), m.createdAt ?? Date.now()],
          );
        }
      },
      async replace(thread, msgs) {
        await pool.query("DELETE FROM ai_messages WHERE thread = $1", [thread]);
        await this.append(thread, msgs);
      },
      async clear(thread) {
        await pool.query("DELETE FROM ai_messages WHERE thread = $1", [thread]);
      },
    },
    profiles: {
      async get(scope, id) {
        const { rows } = await pool.query("SELECT data FROM ai_profiles WHERE scope = $1 AND id = $2", [scope, id]);
        return rows[0]?.data ?? null;
      },
      async set(scope, id, value) {
        await pool.query(
          "INSERT INTO ai_profiles (scope, id, data) VALUES ($1, $2, $3) ON CONFLICT (scope, id) DO UPDATE SET data = $3",
          [scope, id, JSON.stringify(value)],
        );
      },
    },
  };
}
```

## Switching providers (BYOK vs. VybeBot AI Gateway)

`@vybebot/ai` resolves configuration in this order:

1. Explicit options passed to `createAI(options)` / `createVybeModels(options)`.
2. BYOK environment variables: single provider (`AI_PROVIDER`, `AI_API_KEY`, optional `AI_MODEL` and `AI_BASE_URL`) or ordered failover chain (`AI_PROVIDERS=google,groq` with `AI_API_KEY_GOOGLE`, `AI_API_KEY_GROQ`).
3. VybeBot AI Gateway environment variables (`VYBEBOT_AI_BASE_URL`, `VYBEBOT_AI_API_KEY`, optional `VYBEBOT_AI_MODEL`, defaulting to `vybebot/fast`).

### Built-in providers

| `AI_PROVIDER` | Native / Compatible | Default (`fast`) | Smart | Embeddings |
| --- | --- | --- | --- | --- |
| `vybebot` | Gateway (OpenAI-compatible) | `vybebot/fast` | `vybebot/smart` | `vybebot/embed` |
| `openai` | Native OpenAI | `gpt-4o-mini` | `gpt-4o` | `text-embedding-3-small` |
| `anthropic` | Native Anthropic | `claude-sonnet-4-5` | `claude-opus-4-1` | — |
| `google` (`gemini`) | Native Google Gemini | `gemini-2.5-flash` | `gemini-2.5-pro` | `text-embedding-004` |
| `openrouter` | OpenAI-compatible | `openai/gpt-4o-mini` | `openai/gpt-4o` | `openai/text-embedding-3-small` |
| `groq` | OpenAI-compatible | `llama-3.3-70b-versatile` | `llama-3.3-70b-versatile` | — |
| `deepseek` | OpenAI-compatible | `deepseek-chat` | `deepseek-reasoner` | — |
| `mistral` | OpenAI-compatible | `mistral-small-latest` | `mistral-large-latest` | `mistral-embed` |
| `xai` | OpenAI-compatible | `grok-3-mini` | `grok-3` | — |
| `together` | OpenAI-compatible | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | Yes |
| `ollama` | OpenAI-compatible (`localhost:11434`) | `llama3.2` | `llama3.2` | `nomic-embed-text` |
| Custom (`AI_BASE_URL`) | OpenAI-compatible | `AI_MODEL` (required) | `AI_MODEL` | `AI_MODEL` |

## Error handling & localization

Every `AIError` carries a `reason` (`insufficient_credits`, `spend_cap_reached`, `rate_limited`, `auth`, `model_unavailable`, `not_configured`, `bad_request`, `upstream`, `network`, `aborted`).

- `isAIUnavailable(error)` returns `true` only for outages, rate limits, auth, or credit exhaustion — never for `not_configured`, `bad_request`, `model_unavailable`, or `aborted`.
- `aiErrorMessage(error, { locale?, audience? })` returns friendly localized member copy (12 locales: `en`, `es`, `pt`, `fr`, `de`, `ja`, `ar`, `id`, `vi`, `tr`, `ru`, `hi`) or actionable owner diagnostics (`audience: "owner"`).
- A rate-limited default `onError` logs `reason`, `code`, `status`, `requestId`, and `model` once per reason per 60s without ever logging prompt or response content.

## Agent Skill

This package ships its AI coding-agent skill inside `skill/` (`SKILL.md` + `references/`), versioned alongside the TypeScript API.

## License

Apache-2.0
