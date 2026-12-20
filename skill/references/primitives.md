Use when: you want direct L1 model calls (`ai.chat`, `ai.stream`, `ai.text`, `ai.embed`, `ai.run`, `ai.object`, `ai.classify`) or L0 AI SDK instances (`@vybebot/ai/models`, `@vybebot/ai/core`) with fallback chains.

The default `ai` client resolves configuration lazily from environment variables (or build a custom client with `createAI(options)`). Omitting `model` defaults to `"fast"` (`vybebot/fast` on gateway, or the provider's default model on BYOK). All L1 calls normalize provider errors into `AIError` and invoke `onError` / `setAIErrorHandler`.

## L1 methods at a glance

- **`ai.text(prompt, options?)`** — Single-turn convenience wrapper over `chat`; returns `Promise<string>`.
- **`ai.chat(options)`** — Single-turn completion over `messages`. Returns `{ text, toolCalls, usage, finishReason, messages, raw }`. Does **not** execute `tools`; it returns `toolCalls` for inspection.
- **`ai.stream(options)`** — Returns an `AsyncIterable<string>` with `.text`, `.usage`, `.toolCalls`, and `.finishReason` promises.
- **`ai.embed(input, options?)`** — Returns `number[]` for a `string` input, or `number[][]` for `string[]`.
- **`ai.run(options)`** — Multi-step agent loop (default `maxSteps = 8`) that executes `tools` and returns `{ text, steps, usage, finishReason, messages, pendingApprovals }`. Generates a fresh `Idempotency-Key` per step on the VybeBot gateway.

## `AIMessage`, `ModelMessage`, and system hoisting

`messages` accepts `AIInputMessage[]`—either simplified `AIMessage` objects (`system`, `user` with text or `image` / `image_url` parts, `assistant`, `tool`) or AI SDK `ModelMessage[]` (such as `result.messages` or `memory.load()`).

Before calling the model, `chat`, `stream`, `object`, and `run` **hoist all `{ role: "system" }` entries out of `messages`**, joining them (message-supplied entries first, then `options.system`) with `"\n\n"` into the `system` parameter so providers that forbid mid-transcript system messages accept them cleanly.

## Structured extraction (`ai.object`) and classification (`ai.classify`)

Both helpers wrap AI SDK structured outputs with validation and a one-shot auto-repair retry:

- **`ai.object<T>(options)`** — Requires `schema` (Standard Schema: `zod` 3.24+/4, Valibot, ArkType, or plain JSON Schema) and `prompt` or `messages` (`messages` wins if both are passed; system entries are hoisted). Accepts `system`, `model`, `name`, `description`, `maxTokens`, `temperature`, `maxRetries`, `abortSignal`, `headers`, and `use`. Returns `{ object: T, usage }` (tokens summed across retries). If validation fails once, it appends the invalid output and error and retries once (with a fresh `Idempotency-Key`); a second failure throws `AIRequestError` (`reason: "bad_request"`, `code: "invalid_object"`). If the model stops at the token limit before finishing the object, it retries once with twice the `maxTokens` instead of asking for a repair; hitting the limit again, or with no `maxTokens` set, throws `AIRequestError` (`code: "output_truncated"`).
- **`ai.classify(text, labels, options?)`** — `labels` is a `string[]` or `Record<string, string>` (label → description). Returns `{ label, confidence?, usage }` by default, or `{ labels, confidence?, usage }` with `{ multi: true }`. Accepts `multi`, `system`, `model` (`"fast"` recommended), `maxRetries`, `abortSignal`, `headers`, and `use`.

```ts
// @check
import { ai, createAI, defineTool } from "@vybebot/ai";
import type { ModelMessage } from "@vybebot/ai/core";
import { z } from "zod";

const customAI = createAI({ maxRetries: 3 });

const TicketSchema = z.object({
  summary: z.string().min(5),
  severity: z.enum(["low", "medium", "high"]),
});

export async function runL1Pipeline(
  question: string,
  history: ModelMessage[],
): Promise<{
  reply: string;
  nextMessages: ModelMessage[];
  vector: number[];
  ticket: z.infer<typeof TicketSchema>;
  category: string;
  tags: string[];
}> {
  const stream = customAI.stream({
    model: "fast",
    system: "Stream a concise draft.",
    messages: [{ role: "user", content: question }],
  });
  let draft = "";
  for await (const delta of stream) {
    draft += delta;
  }

  const runResult = await ai.run({
    model: "fast",
    maxSteps: 4,
    system: "Use tools when asked for server time.",
    messages: [
      { role: "system", content: "Context: UTC timestamps only." },
      ...history,
      { role: "user", content: `Draft: ${draft}\nQuestion: ${question}` },
    ],
    tools: {
      utc_now: defineTool({
        description: "Get the current UTC ISO timestamp.",
        schema: z.object({}),
        execute: async () => ({ iso: new Date().toISOString() }),
      }),
    },
  });

  const [vector, extracted, category, tags] = await Promise.all([
    ai.embed(runResult.text),
    ai.object({
      schema: TicketSchema,
      name: "support_ticket",
      model: "fast",
      prompt: runResult.text,
    }),
    ai.classify(
      question,
      { bug: "Crash or broken feature", billing: "Credits or subscription" },
      { model: "fast" },
    ),
    ai.classify(question, ["urgent", "needs_logs"], { multi: true, model: "fast" }),
  ]);

  return {
    reply: runResult.text,
    nextMessages: runResult.messages,
    vector,
    ticket: extracted.object,
    category: category.label,
    tags: tags.labels,
  };
}
```

## L0 `@vybebot/ai/models` (`vybe` & `createVybeModels`)

Both L1 (`ai.*`) and L3 (`createAssistant`) build on `@vybebot/ai/models`, so gateway headers (`X-VybeBot-SDK`) and BYOK multi-provider config work identically at L0:

- **`vybe.model(tierOrId?, { fallback?, headers? })`** — Returns an AI SDK `LanguageModel`. Accepts `"fast"` (default), `"smart"`, `"vision"`, or an explicit model ID (e.g. `"anthropic/claude-sonnet-4-5"`). Expands across `AI_PROVIDERS=google,groq` automatically; `fallback` appends extra tiers or model IDs to try in sequence.
- **`vybe.embeddingModel(id?, { headers? })`** — Returns an AI SDK `EmbeddingModel` (throws `AIConfigError` if unsupported).
- **`vybe.credentials()`** — Returns `{ baseURL, apiKey, model, provider }` (`PublicAIConfig`).
- **`vybe.models()`** — Lists `VybeModelInfo[]` (`{ id, kind, supportsVision, supportsTools, contextWindow, maxOutputTokens }`) from gateway `GET /models` (cached 5 minutes) or built-in BYOK defaults.

### Fallback chain behavior

When `fallback` or `AI_PROVIDERS` yields multiple candidates, `vybe.model()` wraps them in a fallback `LanguageModel`:

- Retries the next candidate **only** on `model_unavailable`, `rate_limited`, or `upstream` errors—never on `auth`, `insufficient_credits`, `spend_cap_reached`, `bad_request`, or `aborted`.
- During streaming, buffers initial metadata chunks and falls back only if an error occurs **before** any content (`text-delta`, `reasoning-delta`, `tool-call`, `file`) is emitted.
- **60s `model_unavailable` skip**: A candidate that fails with `model_unavailable` enters a `60_000` ms cooldown and is skipped on subsequent calls (unless all candidates are cooling down, in which case all candidates are tried).
- **Rate-limited warnings**: Logs `[@vybebot/ai] fallback from <from> to <to> (<reason>)` via `console.warn` at most once per `(from -> to)` pair every 60 seconds.

## `@vybebot/ai/core` re-exports

Import AI SDK v7 (`~7.1.5`) primitives from `@vybebot/ai/core` instead of installing `ai`: `generateText`, `streamText`, `generateObject`, `streamObject`, `embed`, `embedMany`, `tool`, `dynamicTool`, `jsonSchema`, `Output`, `stepCountIs`, `hasToolCall`, `wrapLanguageModel`, `smoothStream`, `cosineSimilarity`, `pruneMessages`, `ToolLoopAgent`, plus types `LanguageModel`, `LanguageModelMiddleware`, `ModelMessage`, `ToolSet`.

```ts
// @check
import {
  generateText,
  stepCountIs,
  tool,
  ToolLoopAgent,
  wrapLanguageModel,
  type LanguageModel,
} from "@vybebot/ai/core";
import { vybe } from "@vybebot/ai/models";
import { guards } from "@vybebot/ai";
import { z } from "zod";

const resilientModel = wrapLanguageModel({
  model: vybe.model("fast", { fallback: ["smart"] }) as Exclude<LanguageModel, string>,
  middleware: guards.redactSecrets(),
});

const agent = new ToolLoopAgent({
  model: resilientModel,
  stopWhen: stepCountIs(4),
  tools: {
    ping: tool({
      description: "Check service health.",
      inputSchema: z.object({ service: z.string() }),
      execute: async ({ service }) => ({ service, healthy: true }),
    }),
  },
});

export async function runLowLevel(prompt: string): Promise<string> {
  const available = await vybe.models();
  const chatModels = available.filter((m) => m.kind === "chat").map((m) => m.id);

  const res = await generateText({
    model: resilientModel,
    system: `Available models: ${chatModels.join(", ")}`,
    prompt,
  });

  if (res.text.trim()) {
    return res.text;
  }
  const agentRes = await agent.generate({ prompt });
  return agentRes.text;
}
```

## Pitfalls

- **Calling `ai.chat` expecting tools to execute**: `chat()` only returns `toolCalls`; use `ai.run()` for the tool loop.
- **Ignoring `result.messages` vs `result.text`**: Saving only `result.text` drops intermediate tool calls and results; append `result.messages` (`ModelMessage[]`) to `createMemory`.
- **Creating `createAI()` at top-level without env vars**: Unlike the lazy `ai` singleton, `createAI()` validates provider config immediately when called.
- **Using `ai.embed()` or `vybe.embeddingModel()` with Anthropic or Groq**: Throws `AIConfigError` (`not_configured`) because those providers lack an embeddings endpoint.
- **Passing both `prompt` and `messages` to `ai.object`**: Non-empty `messages` ignores `prompt`; put all context in `messages`.
- **Tight `maxTokens` on reasoning models**: `maxTokens` counts the model's thinking as well as its answer, and VybeBot tiers can route to reasoning models. With a few hundred tokens the model can spend the whole budget thinking and return nothing (`output_truncated` from `ai.object`, an empty `text` from `ai.text`). Leave `maxTokens` unset or use at least 2000, and ask for short answers in the prompt instead.
- **Passing empty `labels` to `ai.classify` or trusting `confidence`**: Empty `labels` throws `AIRequestError` (`invalid_labels`), and `confidence` is `number | undefined`.
- **Importing `"ai"` directly or omitting `Exclude<LanguageModel, string>`**: Always import from `@vybebot/ai/core` and narrow `vybe.model(...) as Exclude<LanguageModel, string>` for `wrapLanguageModel`.
- **Expecting per-step `Idempotency-Key` rotation in `ToolLoopAgent`**: Only `ai.run()` rotates `Idempotency-Key` automatically per step.

Go lower: [setup](./setup.md) and [API reference](./api-reference.md)
Go higher: [tools and I/O](./tools-and-io.md), [safety and limits](./safety-and-limits.md), and [memory and knowledge](./memory-and-knowledge.md)
