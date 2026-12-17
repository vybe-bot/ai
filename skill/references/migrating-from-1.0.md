Use when: upgrading an existing `@vybebot/ai` 1.0 bot to `^1.1.0`, checking behavior fixes (system hoisting and `isAIUnavailable`), understanding automatic SQLite migration, or moving from `ai.memory(id)` to `createMemory` v2.

Upgrading from `1.0.x` to `^1.1.0` is **non-breaking**. Every 1.0 export (`ai`, `createAI`, `ai.memory(id, opts)`, `ai.split`, `ai.cooldown`, `getAIConfig`, `AI_UNAVAILABLE_MESSAGE`) keeps its signature.

## Behavior fixes in 1.1.0

1. **System message hoisting**: `ai.chat`, `ai.stream`, `ai.object`, and `ai.run` automatically extract all `{ role: "system" }` entries from `messages` (including those produced by `ai.memory(id, { system })`), join them with `options.system` using `"\n\n"`, and pass the result as `system`.
2. **`isAIUnavailable(error)` accuracy**: Previously, config and local prompt errors could be treated as AI outages. In 1.1, `isAIUnavailable` returns `false` for `not_configured`, `bad_request`, `model_unavailable`, and `aborted`, and `true` only for `insufficient_credits`, `spend_cap_reached`, `rate_limited`, `auth`, `upstream`, and `network`.
3. **Connection caching & `memory.close()`**: SQLite now caches one `DatabaseSync` per resolved file path and closes on `process.once("exit")`. Calling `memory.close()` is a safe no-op.
4. **In-memory fallback warning**: When `PERSISTENT_DATA_DIR` is unset, `@vybebot/ai` logs a one-time warning that conversation memory is in RAM and will be lost on restart.

## Automatic lazy SQLite migration

1.1 stores data in `$PERSISTENT_DATA_DIR/vybebot-ai.sqlite` (`ai_messages`, `ai_profiles`, `ai_meta`, `ai_documents`, `ai_chunks`, `ai_usage`).

When you continue using `ai.memory(conversationId, opts)` (or `createMemory(conversationId, opts)`), on the first call for each `conversationId`:

- If `$PERSISTENT_DATA_DIR/vybebot-ai-memory.sqlite` exists, `@vybebot/ai` copies rows for that `conversation_id` from `vybebot_ai_memory` into `ai_messages` (when the target thread is empty).
- It marks `migrated_1_0:<conversationId>` in `ai_meta` so migration runs once per thread, leaving `vybebot-ai-memory.sqlite` untouched on disk.

## Upgrading `ai.memory` (1.0) to `createMemory` v2

Move from `ai.memory(id)` (`with` / `save`) to `createMemory({ store, thread, user })` (`load` / `append` / `lock`) when you want shared-channel speaker names, full tool-call history, background compaction, or per-user profiles:

```ts
// @check
import { ai, aiErrorMessage, createMemory, isAIUnavailable, sqliteStore } from "@vybebot/ai";

// 1.0 pattern (still works unchanged in 1.1):
export async function legacyTurn(channelId: string, text: string): Promise<string> {
  const mem = ai.memory(channelId, { system: "Be concise.", maxMessages: 20 });
  const res = await ai.chat({ messages: mem.with(text) });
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

- **Switching to `createMemory({ thread })` before 1.0 threads migrate**: Lazy migration from `vybebot-ai-memory.sqlite` runs when `ai.memory(id)` (or `createMemory(id)`) opens a thread. If you need old 1.0 histories under v2 immediately, read `ai.memory(id).messages()` once before switching to `createMemory({ store, thread: id })`.
- **Catching `isAIUnavailable(err)` and expecting config errors to be hidden**: In 1.1, `AIConfigError` (`not_configured`) and `AIRequestError` (`bad_request`, `model_unavailable`) make `isAIUnavailable(err)` return `false`—handle or log them explicitly.
- **Pinning `"@vybebot/ai": "1.1.0"` without `^`**: Always declare `"^1.1.0"` in `package.json` so patch fixes install cleanly.

Go lower: [chat, stream, and run](primitives/chat-stream-run.md) and [memory](building-blocks/memory.md)
Go higher: [createAssistant](assistant/create-assistant.md) and [Discord adapter](assistant/discord-adapter.md)
