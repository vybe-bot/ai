Use when: handling AI errors for Discord/Telegram members vs bot owners (`AIErrorReason`, `aiErrorMessage`, `isAIUnavailable`), logging with `setAIErrorHandler`, diagnosing failures with `getProjectAiStatus`, or upgrading a 1.0 bot to `^1.1.0`.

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
    return await ai.text(prompt, { model: "fast" });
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

## Upgrading from 1.0

Upgrading from `1.0.x` to `^1.1.0` is **non-breaking**. Every 1.0 export (`ai`, `createAI`, `ai.memory(id, opts)`, `ai.split`, `ai.cooldown`, `getAIConfig`, `AI_UNAVAILABLE_MESSAGE`) keeps its signature.

### Behavior fixes in 1.1.0

1. **System message hoisting**: `ai.chat`, `ai.stream`, `ai.object`, and `ai.run` automatically extract all `{ role: "system" }` entries from `messages` (including those produced by `ai.memory(id, { system })`), join them with `options.system` using `"\n\n"`, and pass the result as `system`.
2. **`isAIUnavailable(error)` accuracy**: Returns `false` for `not_configured`, `bad_request`, `model_unavailable`, and `aborted`, and `true` only for `insufficient_credits`, `spend_cap_reached`, `rate_limited`, `auth`, `upstream`, and `network`.
3. **Connection caching & `memory.close()`**: SQLite caches one `DatabaseSync` per resolved file path and closes on `process.once("exit")`; `memory.close()` is a safe no-op.
4. **In-memory fallback warning**: When `PERSISTENT_DATA_DIR` is unset, `@vybebot/ai` logs a one-time warning that conversation memory is in RAM and will be lost on restart.

### Automatic lazy SQLite migration

1.1 stores data in `$PERSISTENT_DATA_DIR/vybebot-ai.sqlite` (`ai_messages`, `ai_profiles`, `ai_meta`, `ai_documents`, `ai_chunks`, `ai_usage`). On the first `ai.memory(conversationId, opts)` (or `createMemory(conversationId, opts)`) call for a thread:

- If `$PERSISTENT_DATA_DIR/vybebot-ai-memory.sqlite` exists and the target thread is empty, `@vybebot/ai` copies rows for that `conversation_id` from `vybebot_ai_memory` into `ai_messages`.
- It records `migrated_1_0:<conversationId>` in `ai_meta` so migration runs once per thread, leaving `vybebot-ai-memory.sqlite` untouched on disk.

### Upgrading `ai.memory` (1.0) to `createMemory` v2

Move from `ai.memory(id)` (`with` / `save`) to `createMemory({ store, thread, user })` (`load` / `append` / `lock`) for speaker names, tool-call history, background compaction, and per-user profiles:

```ts
// @check
import { ai, aiErrorMessage, createMemory, isAIUnavailable, sqliteStore } from "@vybebot/ai";

// 1.0 pattern (still works unchanged in 1.1):
export async function legacyTurn(channelId: string, text: string): Promise<string> {
  const mem = ai.memory(channelId, { system: "Be concise.", maxMessages: 20 });
  const res = await ai.chat({ model: "fast", messages: mem.with(text) });
  mem.save(res);
  return res.text;
}

// 1.1 pattern with createMemory v2 + thread lock + error handling:
const store = sqliteStore({ path: ":memory:" });

export async function v2Turn(
  channelId: string,
  userId: string,
  userName: string,
  text: string,
): Promise<string> {
  const mem = createMemory({
    store,
    thread: channelId,
    user: userId,
    window: 30,
    compact: true,
    profile: true,
  });

  return mem.lock(async () => {
    const history = await mem.load();
    const profile = await mem.profileText();
    const userMsg = { role: "user" as const, content: text };

    try {
      const res = await ai.run({
        model: "fast",
        system: ["Be concise.", profile].filter(Boolean).join("\n\n"),
        messages: [...history, userMsg],
        tools: { save_profile: mem.profileTool() },
      });
      await mem.append([userMsg, ...res.messages], {
        author: { id: userId, name: userName },
      });
      return res.text;
    } catch (err) {
      if (isAIUnavailable(err)) {
        return aiErrorMessage(err, { audience: "member" });
      }
      throw err;
    }
  });
}
```

## Pitfalls

- **`output_truncated` or empty replies**: The model hit `maxTokens` (or `guards.tokenBudget({ maxOutputTokens })`) before it finished, usually because a reasoning model spent the budget thinking. Raise the limit to 2000 or more, or remove it.
- **Swallowing `not_configured` / `bad_request` silently**: Because `isAIUnavailable(err)` returns `false` for `AIConfigError` and `AIRequestError`, log `reply.error` in `hooks.onError` or handle non-outage errors explicitly so config bugs don't stay invisible.
- **Showing `audience: "owner"` messages to regular members**: Never send `aiErrorMessage(err, { audience: "owner" })` in public chat; restrict owner diagnostics to DMs, logs, or admin-only commands.
- **Logging `err.message` raw from custom providers**: Provider payloads can echo request snippets; prefer logging `reason`, `code`, `status`, and `requestId`.
- **Switching to `createMemory({ thread })` before 1.0 threads migrate**: Lazy migration from `vybebot-ai-memory.sqlite` runs when `ai.memory(id)` (or `createMemory(id)`) opens a thread. Read `ai.memory(id).messages()` once before switching to `createMemory({ store, thread: id })` if you need old histories immediately.
- **Pinning `"@vybebot/ai": "1.1.0"` without `^`**: Always declare `"^1.2.0"` in `package.json` so patch fixes install cleanly.
- **"Bot doesn't know X" (ingestion)**: Check `ingestor.status()` for source `phase`, `backfilled`, `pending`, `lastError`, and whether the namespace is `keywordOnly`. Verify `GatewayIntentBits.MessageContent` is enabled, the channel name/ID matches `channels`, and the visibility namespace (`public` vs `staff`) matches who asked.

Go lower: [primitives](./primitives.md) and [API reference](./api-reference.md)
Go higher: [Ingestion](./ingestion.md), [createAssistant](./assistant.md), [setup](./setup.md), and [memory and knowledge](./memory-and-knowledge.md)
