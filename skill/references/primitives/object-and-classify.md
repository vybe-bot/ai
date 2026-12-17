Use when: you need validated structured JSON extraction (`ai.object`) or single/multi-label text classification (`ai.classify`) at L1 (`@vybebot/ai`).

Both helpers wrap AI SDK structured outputs with automatic schema validation and a built-in one-shot repair retry when the model emits malformed or out-of-schema JSON.

## Structured extraction (`ai.object`)

`ai.object<T>(options)` returns `{ object: T, usage }` (tokens summed across retries):

- `schema` (required): Any Standard Schema (`zod` 3.24+ / 4, Valibot, ArkType) or plain JSON Schema object. When using Zod or Standard Schema, `result.object` is statically typed.
- `prompt` or `messages`: Input to extract from (`messages` takes precedence if both are provided; `{ role: "system" }` entries are hoisted).
- `system`, `model`, `name`, `description`, `maxTokens`, `temperature`, `maxRetries`, `abortSignal`, `headers`, `use`: Standard L1 options.

**Auto repair retry:** If the first attempt fails `Output.object` parsing or Standard Schema validation, `ai.object` appends the invalid output plus the validation error message to the conversation and retries once. If the second attempt still fails, it throws `AIRequestError` (`reason: "bad_request"`, `code: "invalid_object"`).

## Text classification (`ai.classify`)

`ai.classify(text, labels, options?)` classifies `text` into constrained labels:

- `labels`: Either a `string[]` (e.g. `["support", "billing", "spam"]`) or a `Record<string, string>` mapping each label name to a short description that guides the classifier.
- Single-label (default): Returns `{ label: string, confidence?: number, usage }`.
- Multi-label (`{ multi: true }`): Returns `{ labels: string[], confidence?: number, usage }`.
- Options: `multi`, `system`, `model` (consider `"fast"` for low-latency moderation/routing), `maxRetries`, `abortSignal`, `headers`, `use`.

```ts
// @check
import { ai } from "@vybebot/ai";
import { z } from "zod";

const TicketSchema = z.object({
  summary: z.string().min(5),
  severity: z.enum(["low", "medium", "high"]),
  affectedPlatform: z.enum(["discord", "telegram", "billing", "other"]),
});

export async function triageTicket(rawMessage: string) {
  const [extracted, category, tags] = await Promise.all([
    ai.object({
      schema: TicketSchema,
      name: "support_ticket",
      description: "Structured triage summary of a user bug report.",
      model: "fast",
      prompt: rawMessage,
    }),
    ai.classify(
      rawMessage,
      {
        bug_report: "Crash, error message, or broken feature",
        billing_issue: "Payments, credits, or subscription question",
        feature_request: "Suggestion for a new capability",
      },
      { model: "fast" },
    ),
    ai.classify(rawMessage, ["urgent", "needs_logs", "duplicate"], {
      multi: true,
      model: "fast",
    }),
  ]);

  return {
    ticket: extracted.object,
    primaryCategory: category.label,
    confidence: category.confidence ?? null,
    tags: tags.labels,
  };
}
```

You can also pass a raw JSON Schema object to `ai.object` when you do not want a `zod` dependency:

```ts
// @check
import { ai } from "@vybebot/ai";

export async function extractKeywords(text: string): Promise<string[]> {
  const res = await ai.object<{ keywords: string[] }>({
    schema: {
      type: "object",
      properties: {
        keywords: { type: "array", items: { type: "string" } },
      },
      required: ["keywords"],
      additionalProperties: false,
    },
    prompt: `Extract 3-5 keywords from:\n${text}`,
  });
  return res.object.keywords;
}
```

## Pitfalls

- **Passing both `prompt` and `messages` expecting concatenation**: When `messages` is non-empty, `ai.object` ignores `prompt`. Put everything in `messages` when sending multi-turn context.
- **Using Zod features unsupported by JSON Schema on strict providers**: Provider structured-output endpoints reject some complex transforms or `z.record` variants; stick to concrete object properties, enums, primitives, and arrays.
- **Passing an empty `labels` array or object to `ai.classify`**: Throws `AIRequestError` (`code: "invalid_labels"`) immediately.
- **Treating `confidence` as guaranteed**: `confidence` is `number | undefined` (optional in the underlying schema); always guard with `??`.

Go lower: [models and core](../low-level/models-and-core.md)
Go higher: [guards](../building-blocks/guards.md) and [moderator recipe](../recipes/moderator.md)
