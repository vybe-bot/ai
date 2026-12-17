Use when: you need persistent multi-turn conversation history, shared-channel speaker attribution, background compaction, or per-user memory profiles at L2 (`@vybebot/ai`).

`createMemory` v2 separates **threads** (where messages live) from **users** (who spoke and whose profile persists across channels). Pair it with `sqliteStore()` for zero-config `node:sqlite` persistence or `memoryStore()` for tests.

## Choosing a store

- **`sqliteStore(options?)`** — Default persistent `AIStore`. Uses WAL mode, `busy_timeout = 5000`, and versioned migrations in `ai_meta`. All tables are prefixed `ai_` (`ai_messages`, `ai_profiles`, `ai_documents`, `ai_chunks`, `ai_usage`).
  - Pass `{ db }` to share an existing `DatabaseSync` instance.
  - Pass `{ path }` for a custom file (or `":memory:"`).
  - Otherwise it writes to `$PERSISTENT_DATA_DIR/vybebot-ai.sqlite`, or logs a one-time warning and falls back to RAM (`memoryStore()`) if `PERSISTENT_DATA_DIR` is unset.
- **`memoryStore()`** — In-memory `AIStore` with full `messages`, `profiles`, `docs`, `usage`, and `meta` support. Ideal for unit tests.

## `createMemory` v2 options and methods

Pass an options object (passing a string ID uses the 1.0 compatibility wrapper instead):

- `thread` (required): Channel, thread, or DM key for message history.
- `user`: Current speaker ID. Profiles are keyed by `user ?? thread`.
- `store`: `AIStore` instance (defaults to `sqliteStore({ persistentDataDir })`).
- `window`: Max non-summary messages loaded per turn (default `30`).
- `maxTokens`: Optional token cap; prunes tool calls/reasoning first via `pruneMessages`, then trims oldest turns without leaving orphaned `tool` messages.
- `compact`: `true` or `{ model?, keep?, summarize? }`. When stored non-summary rows exceed `window * 2`, background compaction summarizes older turns with the `"fast"` model into a single summary row and retains `keep` (default `window`) recent rows.
- `profile`: `true` or `{ schema? }` to enable per-user working memory.

Key methods on the returned `AIMemoryV2`:

- `load({ speakerNames? })` — Returns `ModelMessage[]`. When `thread !== user`, `speakerNames` defaults to `true` and prefixes user turns with `"<authorName>: "`.
- `append(messages, { author?: { id?, name? } })` — Persists `AIMessage` or `ModelMessage` turns (including tool calls and tool results), ignoring `system` entries.
- `lock(fn)` — Serializes concurrent turns for the same `thread` within the process.
- `profileTool()` — Returns an executable tool the model can call to merge facts into the user's profile (validated against `profile.schema` if provided).
- `profileText()` — Formats the stored profile as `"User profile:\n- key: value"` (or `""` when empty) for inclusion in `system`.
- `clear()` — Deletes all messages for `thread` (user profiles are preserved).

```ts
// @check
import { ai, createMemory, memoryStore } from "@vybebot/ai";
import { z } from "zod";

const store = memoryStore();

export async function handleChannelMessage(
  channelId: string,
  userId: string,
  displayName: string,
  text: string,
): Promise<string> {
  const mem = createMemory({
    store,
    thread: `discord:${channelId}`,
    user: userId,
    window: 30,
    maxTokens: 6000,
    compact: { model: "fast", keep: 20 },
    profile: {
      schema: z.object({
        timezone: z.string().optional(),
        preferredLanguage: z.string().optional(),
      }),
    },
  });

  return mem.lock(async () => {
    const history = await mem.load();
    const profileBlock = await mem.profileText();
    const system = ["You are a helpful channel assistant.", profileBlock]
      .filter(Boolean)
      .join("\n\n");

    const userMsg = { role: "user" as const, content: text };
    const result = await ai.run({
      system,
      messages: [...history, userMsg],
      tools: { save_user_profile: mem.profileTool() },
    });

    await mem.append([userMsg, ...result.messages], {
      author: { id: userId, name: displayName },
    });

    return result.text;
  });
}
```

## Pitfalls

- **Passing a string to `createMemory(id)`**: The string overload returns the 1.0 synchronous `AIMemory` (`with`/`save`), not `AIMemoryV2`. Always pass `{ store, thread, ... }` for v2 features (`compact`, `profileTool`, `lock`).
- **Missing `lock()` in active channels**: Two simultaneous messages in the same channel can read stale history and overwrite ordering unless wrapped in `mem.lock(...)`.
- **Expecting `speakerNames` in DMs**: When `thread === user` (e.g. both are the user ID), `speakerNames` defaults to `false`. Pass `mem.load({ speakerNames: true })` to force prefixes.
- **Unset `PERSISTENT_DATA_DIR`**: `sqliteStore()` without `path`, `db`, or `PERSISTENT_DATA_DIR` silently falls back to RAM after a single warning, losing history on restart.

Go lower: [chat, stream, and run](../primitives/chat-stream-run.md)
Go higher: [createAssistant](../assistant/create-assistant.md)
