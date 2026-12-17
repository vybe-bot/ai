Use when: you want L0 AI SDK `LanguageModel` / `EmbeddingModel` instances (`@vybebot/ai/models`), model fallback chains, or direct AI SDK v7 functions (`@vybebot/ai/core`) without importing `ai` or provider SDKs directly.

Both L1 (`ai.*`) and L3 (`createAssistant`) build on `@vybebot/ai/models`, so your env vars, gateway headers (`X-VybeBot-SDK`), and BYOK multi-provider configuration work identically at L0.

## `@vybebot/ai/models` (`vybe` & `createVybeModels`)

The default `vybe` client (or `createVybeModels(options)` for custom env/keys) exposes four methods:

- **`vybe.model(tierOrId?, { fallback?, headers? })`** — Returns an AI SDK `LanguageModel`.
  - Accepts tier aliases (`"fast"`, `"smart"`, `"vision"`) or an explicit model ID (e.g. `"anthropic/claude-sonnet-4-5"`).
  - On the VybeBot gateway, tiers map to `vybebot/fast`, `vybebot/smart`, and `vybebot/vision`. On BYOK, `"smart"` and `"vision"` resolve to the provider's configured `smartModel` / `visionModel` (or `AI_MODEL`).
  - When `AI_PROVIDERS=google,groq` is configured, tiers expand across all configured providers automatically.
  - `fallback` appends extra tiers or model IDs to try in sequence.
- **`vybe.embeddingModel(id?, { headers? })`** — Returns an AI SDK `EmbeddingModel` (throws `AIConfigError` if the provider does not support embeddings).
- **`vybe.credentials()`** — Returns `{ baseURL, apiKey, model, provider }` (`PublicAIConfig`), useful when wiring an external library that requires an OpenAI-compatible URL/key.
- **`vybe.models()`** — Lists available `VybeModelInfo[]` (`{ id, kind, supportsVision, supportsTools, contextWindow, maxOutputTokens }`). Queries gateway `GET /models` (cached 5 minutes) or returns built-in BYOK defaults.

### Fallback chain behavior

When `fallback` (or `AI_PROVIDERS`) produces multiple candidates, `vybe.model()` wraps them in a fallback `LanguageModel`:

- Retries the next candidate **only** for `model_unavailable`, `rate_limited`, or `upstream` errors.
- Does **not** fall back on `auth`, `insufficient_credits`, `spend_cap_reached`, `bad_request`, or `aborted`.
- During streaming, buffers initial metadata chunks and falls back only if an error occurs **before** any content (`text-delta`, `reasoning-delta`, `tool-call`, `file`) is emitted.

## `@vybebot/ai/core` re-exports

Import AI SDK v7 (`~7.1.5`) primitives from `@vybebot/ai/core` instead of installing `ai` directly:

- **Functions & objects**: `generateText`, `streamText`, `generateObject`, `streamObject`, `embed`, `embedMany`, `tool`, `dynamicTool`, `jsonSchema`, `Output`, `stepCountIs`, `hasToolCall`, `wrapLanguageModel`, `smoothStream`, `cosineSimilarity`, `pruneMessages`, `ToolLoopAgent`.
- **Types**: `LanguageModel`, `LanguageModelMiddleware`, `ModelMessage`, `ToolSet`.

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
  model: vybe.model("smart", { fallback: ["fast"] }) as Exclude<LanguageModel, string>,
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

- **Importing `"ai"` or `@ai-sdk/*` directly**: Mixing a separate `ai` version causes `LanguageModel` type mismatches and bypasses `@vybebot/ai` headers and error mapping. Always import from `@vybebot/ai/core`.
- **Passing `vybe.model()` directly to `wrapLanguageModel` without narrowing**: `vybe.model()` returns `LanguageModel` (which includes `string` in AI SDK v7), while `wrapLanguageModel` expects `Exclude<LanguageModel, string>`; cast with `as Exclude<LanguageModel, string>` when wrapping manually.
- **Passing explicit `Idempotency-Key` across `ToolLoopAgent` steps**: Unlike `ai.run()`, raw `ToolLoopAgent` / `generateText` with `@vybebot/ai/core` does not rotate `Idempotency-Key` per step automatically.
- **Using `vybe.embeddingModel()` with Anthropic or Groq**: Throws `AIConfigError` because those providers lack an embeddings endpoint.
- **Calling `vybe.credentials()` expecting `VYBEBOT_AI_*` before deploy**: On VybeBot hosting, env vars are injected on deploy; missing configuration throws `AIConfigError`.

Go lower: [gateway setup](../setup/gateway.md) and [BYOK setup](../setup/byok.md)
Go higher: [chat, stream, and run](../primitives/chat-stream-run.md) and [object and classify](../primitives/object-and-classify.md)
