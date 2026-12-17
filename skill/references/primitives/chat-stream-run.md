Use when: you want direct L1 model calls (`ai.chat`, `ai.stream`, `ai.text`, `ai.embed`, `ai.run`) without the L3 `createAssistant` wrapper (`@vybebot/ai`).

The default `ai` client resolves configuration lazily from environment variables (or build a custom client with `createAI(options)`). All L1 calls normalize provider errors into `AIError` and invoke `onError` / `setAIErrorHandler`.

## L1 methods at a glance

- **`ai.text(prompt, options?)`** — Single-turn convenience wrapper over `chat`; returns `Promise<string>`.
- **`ai.chat(options)`** — Single-turn completion over `messages`. Returns `{ text, toolCalls, usage, finishReason, messages, raw }`. If `tools` are passed, `chat` returns `toolCalls` without executing them.
- **`ai.stream(options)`** — Returns an `AsyncIterable<string>` with `.text`, `.usage`, `.toolCalls`, and `.finishReason` promises.
- **`ai.embed(input, options?)`** — Returns `number[]` for a `string` input, or `number[][]` for `string[]`.
- **`ai.run(options)`** — Multi-step agent loop (default `maxSteps = 8`) that executes `tools` and returns `{ text, steps, usage, finishReason, messages, pendingApprovals }`. Generates a fresh `Idempotency-Key` per step on the VybeBot gateway.

## `AIMessage`, `ModelMessage`, and system hoisting

`messages` accepts `AIInputMessage[]`—either simplified `AIMessage` objects (`system`, `user` with text or `image` / `image_url` parts, `assistant`, `tool`) or AI SDK `ModelMessage[]` (such as `result.messages` or `memory.load()`).

Before calling the model, `chat`, `stream`, `object`, and `run` **hoist all `{ role: "system" }` entries out of `messages`**, joining them (message-supplied entries first, then `options.system`) with `"\n\n"` into the `system` parameter. This ensures providers that forbid mid-transcript system messages accept `ai.memory(..., { system })` and summary rows cleanly.

```ts
// @check
import { ai, createAI, defineTool } from "@vybebot/ai";
import type { ModelMessage } from "@vybebot/ai/core";
import { z } from "zod";

const customAI = createAI({ maxRetries: 3 });

export async function runPrimitivesDemo(
  question: string,
  history: ModelMessage[],
): Promise<{ reply: string; nextMessages: ModelMessage[]; vector: number[] }> {
  const quick = await ai.text("Reply with OK.", { model: "fast", maxTokens: 16 });

  const stream = customAI.stream({
    model: "smart",
    system: "Stream a concise draft.",
    messages: [{ role: "user", content: `${quick}: ${question}` }],
  });
  let streamedText = "";
  for await (const delta of stream) {
    streamedText += delta;
  }

  const runResult = await ai.run({
    model: "fast",
    maxSteps: 4,
    system: "Use tools when asked for server time.",
    messages: [
      { role: "system", content: "Context: UTC timestamps only." },
      ...history,
      { role: "user", content: `Draft: ${streamedText}\nQuestion: ${question}` },
    ],
    tools: {
      utc_now: defineTool({
        description: "Get the current UTC ISO timestamp.",
        schema: z.object({}),
        execute: async () => ({ iso: new Date().toISOString() }),
      }),
    },
  });

  const vector = await ai.embed(runResult.text);
  return {
    reply: runResult.text,
    nextMessages: runResult.messages,
    vector,
  };
}
```

## Pitfalls

- **Calling `ai.chat` expecting tools to execute**: `chat()` only returns `toolCalls` for inspection; use `ai.run()` when you want the tool-execution loop.
- **Ignoring `result.messages` vs `result.text`**: Storing only `result.text` loses intermediate tool calls and tool results. Append `result.messages` (`ModelMessage[]`) to `createMemory` v2 so future turns remember tool outcomes.
- **Mutating `createAI()` at module top-level without env vars**: Unlike the lazy `ai` singleton, `createAI()` validates provider config immediately when called; ensure env vars exist or pass `{ apiKey, provider }` / `{ env }`.
- **Using `ai.embed()` with Anthropic or Groq**: Those providers do not support embeddings and throw `AIConfigError` (`reason: "not_configured"`).

Go lower: [models and core](../low-level/models-and-core.md)
Go higher: [memory](../building-blocks/memory.md) and [tools and approvals](../building-blocks/tools-and-approvals.md)
