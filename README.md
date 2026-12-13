# `@vybebot/ai`

Provider-agnostic AI client and bot helpers for Discord and Telegram bots running on [VybeBot](https://vybebot.com).

- **Zero provider lock-in**: switch between the VybeBot AI Gateway, OpenAI, Anthropic (native Messages API), Google Gemini (native API), OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, Ollama, or any custom OpenAI-compatible endpoint with environment variables only — no code changes.
- **Built for bots**: ships with a tool-calling loop, SQLite-backed conversation memory (`PERSISTENT_DATA_DIR`), Discord/Telegram-safe message splitting (preserves fenced code blocks), and per-user cooldowns.
- **Typed errors**: maps credit exhaustion, rate limits, auth failures, and upstream errors to typed error classes with `isAIUnavailable(error)` and a friendly default reply.

Requires **Node.js >= 22.13.0** (ESM with CommonJS `require()` compatibility).

## Installation

```bash
npm install @vybebot/ai
```

## Quick start (Discord bot)

```ts
import { ai, AI_UNAVAILABLE_MESSAGE, isAIUnavailable } from "@vybebot/ai";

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
      await message.reply(AI_UNAVAILABLE_MESSAGE);
      return;
    }
    throw error;
  }
});
```

## Switching providers (BYOK vs. VybeBot AI Gateway)

`@vybebot/ai` resolves configuration in this order:

1. Explicit options passed to `createAI(options)`.
2. BYOK environment variables (`AI_API_KEY`, `AI_PROVIDER`, optional `AI_MODEL` and `AI_BASE_URL`).
3. VybeBot-managed gateway environment variables (`VYBEBOT_AI_BASE_URL`, `VYBEBOT_AI_API_KEY`, optional `VYBEBOT_AI_MODEL`, defaulting to `vybebot/fast`).

If neither is configured, calls throw `AIConfigError`.

### Built-in providers

| `AI_PROVIDER` | Native / Compatible | Default model | Embeddings |
| --- | --- | --- | --- |
| `vybebot` (default) | OpenAI-compatible (Gateway) | `vybebot/fast` | Yes (`vybebot/embed`) |
| `openai` | Native OpenAI | `gpt-4o-mini` | Yes (`text-embedding-3-small`) |
| `anthropic` | Native Anthropic Messages | `claude-sonnet-4-5` | No |
| `google` (`gemini`) | Native Google Gemini | `gemini-2.5-flash` | Yes (`text-embedding-004`) |
| `openrouter` | OpenAI-compatible | `openai/gpt-4o-mini` | Yes |
| `groq` | OpenAI-compatible | `llama-3.3-70b-versatile` | No |
| `deepseek` | OpenAI-compatible | `deepseek-chat` | No |
| `mistral` | OpenAI-compatible | `mistral-small-latest` | Yes (`mistral-embed`) |
| `xai` | OpenAI-compatible | `grok-3-mini` | No |
| `together` | OpenAI-compatible | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | Yes |
| `ollama` | OpenAI-compatible (`http://localhost:11434/v1`) | `llama3.2` | Yes (`nomic-embed-text`) |
| Custom (`AI_BASE_URL`) | OpenAI-compatible | `AI_MODEL` (required) | Yes |

## API

### Core methods

- `createAI(options?)` / default `ai` instance
- `ai.chat({ messages, system?, model?, tools?, json?, maxTokens?, temperature? })` -> `{ text, toolCalls, usage, finishReason, raw }`
- `ai.stream(options)` -> async iterable of text deltas with `.text`, `.usage`, `.toolCalls`, `.finishReason` promises
- `ai.text(prompt, options?)` -> `Promise<string>`
- `ai.embed(input | input[], options?)` -> `Promise<number[] | number[][]>`
- `ai.run({ messages, tools, maxSteps = 8 })` -> `{ text, steps, usage, finishReason }`
- `getAIConfig()` -> `{ baseURL, apiKey, model, provider }`

### Bot helpers

- `ai.memory(conversationId, { maxMessages?, maxTokens?, system? })` -> `{ with(userText), save(result), clear(), messages(), close() }`. Persists to SQLite under `PERSISTENT_DATA_DIR` with an in-memory fallback when unset.
- `ai.split(text, "discord" | "telegram" | number)` -> splits long replies (Discord 2000, Telegram 4096) preferring paragraph, line, then word boundaries while closing and reopening fenced code blocks.
- `ai.cooldown.allow(userId, { perMinute? })` / `ai.cooldown.retryAfter(userId, { perMinute? })` -> in-memory sliding-window cooldown returning milliseconds until next allowed call.

### Error handling

All provider and gateway errors are mapped to typed classes with `status`, `code`, `requestId`, and `retryAfterMs`:

- `AIConfigError`
- `AIAuthError`
- `AIInsufficientCreditsError`
- `AIRateLimitError`
- `AIUpstreamError`
- `AIError` (base class)

Use `isAIUnavailable(error)` to detect credit exhaustion, rate limits, auth/key suspension, config errors, or upstream outages and reply with `AI_UNAVAILABLE_MESSAGE`.

## License

Apache-2.0
