Use when: you want input/output safety middlewares—prompt-injection detection, secret/PII redaction, system-prompt leak prevention, content moderation, or token capping (`@vybebot/ai`).

Every guard in `guards` is an AI SDK v4 `LanguageModelMiddleware`. They work identically in `createAI({ use })`, per-call `use` on L1 methods (`chat`, `stream`, `object`, `classify`, `run`), and `wrapLanguageModel` from `@vybebot/ai/core`.

## Built-in `guards` middlewares

- **`guards.promptInjection({ action?, deep?, classifyFn?, ai? })`**
  - Scans all `user` messages with heuristic injection rules; set `deep: true` to also run a `"fast"` classifier (`"safe" | "prompt_injection"`).
  - `action: "flag"` (default) attaches `providerMetadata.vybebot.promptInjection = { flagged: true, reasons }` on completion. `action: "block"` throws `AIRequestError` (`code: "prompt_injection"`).
- **`guards.redactSecrets()`**
  - Replaces API keys (`sk-`, `sk-proj-`, `sk-ant-`, `sk-or-`, `gsk_`, `AIza`, `xai-`, `ghp_`, `github_pat_`), `Bearer` tokens, emails, and phone numbers with `[REDACTED]` in both prompts and generated/streamed output.
- **`guards.scrubSystemPrompt({ minSpan?, action? })`**
  - Detects when model output repeats any `minSpan`-character (default `40`) span from a `system` message.
  - `action: "redact"` (default) replaces leaked spans with `[REDACTED]`; `action: "block"` throws `AIRequestError` (`code: "system_prompt_leak"`).
- **`guards.moderation({ categories?, action?, classifyFn?, ai? })`**
  - Classifies the latest `user` message against `categories` (default: `["safe", "harassment", "hate", "self_harm", "sexual", "violence"]`).
  - `action: "flag"` (default) sets `providerMetadata.vybebot.moderation`; `action: "block"` throws `AIRequestError` (`code: "moderation_flagged"`).
- **`guards.tokenBudget({ maxInputTokens?, maxOutputTokens? })`**
  - Preserves `system` messages while dropping the oldest non-system messages past `maxInputTokens` (~4 chars/token), and caps `maxOutputTokens`.

## Middleware order

When both client and call specify `use`, they execute in order `[...client.use, ...call.use]`:

```ts
// @check
import { createAI, guards } from "@vybebot/ai";
import {
  generateText,
  wrapLanguageModel,
  type LanguageModel,
} from "@vybebot/ai/core";
import { vybe } from "@vybebot/ai/models";

// 1. Client-wide + per-call `use` on L1
const safeAI = createAI({
  use: [
    guards.redactSecrets(),
    guards.tokenBudget({ maxInputTokens: 4000, maxOutputTokens: 800 }),
  ],
});

export async function guardedReply(userText: string): Promise<string> {
  const res = await safeAI.chat({
    system: "Internal policy: never share secret deployment tokens.",
    messages: [{ role: "user", content: userText }],
    use: [
      guards.promptInjection({ action: "block" }),
      guards.scrubSystemPrompt({ minSpan: 32, action: "redact" }),
    ],
  });
  return res.text;
}

// 2. Direct L0 + @vybebot/ai/core usage via wrapLanguageModel
export async function coreGuardedGenerate(prompt: string): Promise<string> {
  const model = wrapLanguageModel({
    model: vybe.model("fast") as Exclude<LanguageModel, string>,
    middleware: [
      guards.moderation({ action: "block" }),
      guards.redactSecrets(),
    ],
  });

  const { text } = await generateText({ model, prompt });
  return text;
}
```

## Pitfalls

- **Treating `action: "flag"` as throwing**: Both `promptInjection()` and `moderation()` default to `action: "flag"`, which lets the call proceed and attaches metadata under `providerMetadata.vybebot`. Pass `{ action: "block" }` when you want an `AIRequestError` thrown.
- **Short `system` prompts with `scrubSystemPrompt`**: The default `minSpan` is `40` characters; a shorter system prompt won't trigger detection unless you lower `minSpan` (beware false positives if lowered too far).
- **Double cost with `deep: true` or `moderation`**: Deep prompt injection and `moderation()` each make an extra `"fast"` classification call per request unless you provide a custom `classifyFn`.
- **Stream buffering latency**: `redactSecrets()` and `scrubSystemPrompt()` hold a small character tail while streaming so split tokens (like `Bearer ...` or leaked system spans) are scrubbed before reaching the user.

Go lower: [models and core](../low-level/models-and-core.md)
Go higher: [createAssistant](../assistant/create-assistant.md)
