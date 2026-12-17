Use when: handling AI errors cleanly for Discord/Telegram members vs bot owners, inspecting `AIErrorReason` values, configuring `onError` / `setAIErrorHandler`, or diagnosing a failing bot with `getProjectAiStatus`.

Every error thrown by `@vybebot/ai` L1 calls is mapped to an `AIError` with `reason`, plus optional `status`, `code`, `requestId`, and `retryAfterMs`.

## `AIErrorReason` reference

| `reason` | Typical source | Error class | `isAIUnavailable` |
| --- | --- | --- | --- |
| `insufficient_credits` | 402 `insufficient_credits` / quota | `AIInsufficientCreditsError` | `true` |
| `spend_cap_reached` | 402 `spend_cap_reached` | `AIInsufficientCreditsError` | `true` |
| `rate_limited` | 429 `rate_limited` / `rate_limit_exceeded` | `AIRateLimitError` | `true` |
| `auth` | 401/403 `invalid_api_key` / `key_suspended` | `AIAuthError` | `true` |
| `upstream` | 5xx / `upstream_error` | `AIUpstreamError` | `true` |
| `network` | Fetch/DNS/socket failure | `AIUpstreamError` | `true` |
| `model_unavailable` | 404 / `model_not_found` / inactive alias | `AIRequestError` | `false` |
| `not_configured` | Missing connector or `AI_API_KEY` | `AIConfigError` | `false` |
| `bad_request` | 4xx, invalid prompt/schema, guard block | `AIRequestError` | `false` |
| `aborted` | `AbortSignal` / `ABORT_ERR` | `AIError` | `false` |

`isAIUnavailable(err)` returns `true` only for runtime outage/quota/auth/network conditions—never for `not_configured`, `bad_request`, `model_unavailable`, or `aborted`.

## Member vs owner messaging (`aiErrorMessage`)

Never leak billing balances, spend caps, or API key issues into public server channels:

- **Members (`audience: "member"`, default)**: Returns a short, friendly string with zero internals (e.g. `AI_UNAVAILABLE_MESSAGE`, or localized rate-limit / cancelled / bad-input text).
- **Owners (`audience: "owner"`)**: Names the exact root cause and fix (top up Billing, raise the monthly spend cap, link the AI connector and redeploy, check `AI_API_KEY`, or configure a fallback).
- **Locales**: Supports 12 languages (`en`, `es`, `pt`, `fr`, `de`, `ja`, `ar`, `id`, `vi`, `tr`, `ru`, `hi`) matched by BCP-47 prefix, so `locale: interaction.locale` works directly.

## Logging and `setAIErrorHandler` / `onError`

By default, errors log one compact `console.warn` line per `reason` every 60 seconds (`reason`, `code`, `status`, `requestId`, `model`, `sdk`), never logging prompts or responses. Override globally with `setAIErrorHandler(fn)` (for `ai`) or `createAI({ onError: fn | false })`.

```ts
// @check
import {
  ai,
  aiErrorMessage,
  isAIUnavailable,
  setAIErrorHandler,
} from "@vybebot/ai";

setAIErrorHandler((err, ctx) => {
  console.error("[bot-ai]", {
    reason: err.reason,
    code: err.code,
    status: err.status,
    requestId: err.requestId,
    model: ctx?.model,
  });
});

export async function safeReply(
  prompt: string,
  locale: string,
  isOwner: boolean,
): Promise<string> {
  try {
    return await ai.text(prompt);
  } catch (err) {
    if (isAIUnavailable(err) || isOwner) {
      return aiErrorMessage(err, {
        locale,
        audience: isOwner ? "owner" : "member",
      });
    }
    throw err;
  }
}
```

## `getProjectAiStatus` diagnostic workflow

When troubleshooting a deployed VybeBot project whose users report `"AI is unavailable"` or silent failures, call `getProjectAiStatus` before guessing:

1. Check `linked` and `deployedSinceLink`: if the AI connector was linked after the last deploy, redeploy so `VYBEBOT_AI_*` env vars are injected.
2. Check `key`, `credits`, and `activeAliases`: verify an active gateway key exists, workspace credits remain, and the requested alias is active.
3. Check `recentCalls` and `errorSummary`: if `deployedSinceLink` is `true` and `recentCalls` is empty, the bot never reached the gateway—inspect bot code and runtime logs (`not_configured`, `bad_request`, or uncaught exceptions) instead of billing.
4. Check `sdk`: confirm `@vybebot/ai` is `^1.1.0` (not pinned older or missing system hoisting / `isAIUnavailable` fixes).

## Pitfalls

- **Swallowing `not_configured` / `bad_request` silently**: If you only log when `!isAIUnavailable(err)` or rely on `createAssistant().respond()`, remember `respond()` still surfaces `reply.error`—log `reply.error` in `hooks.onError` so config bugs don't stay invisible.
- **Showing `audience: "owner"` messages to regular members**: Never send `aiErrorMessage(err, { audience: "owner" })` in public chat; restrict owner diagnostics to DMs, logs, or admin-only commands.
- **Logging `err.message` raw from custom providers**: Provider error payloads can occasionally echo request snippets; prefer logging `reason`, `code`, `status`, and `requestId`.

Go lower: [models and core](low-level/models-and-core.md) and [API reference](api-reference.md)
Go higher: [createAssistant](assistant/create-assistant.md) and [gateway setup](setup/gateway.md)
