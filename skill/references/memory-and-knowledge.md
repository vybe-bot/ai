Use when: Adding persistent conversation history, user profiles, compaction, `sqliteStore`, or local RAG / hybrid keyword + vector search (including CJK) with `createMemory` and `createKnowledge`.

## Storage (`sqliteStore` and `memoryStore`)

- **`sqliteStore(options?)`**: Default persistent `AIStore` using `node:sqlite` (WAL mode, `busy_timeout = 5000`, `ai_` tables: `ai_meta`, `ai_messages`, `ai_profiles`, `ai_documents`, `ai_chunks`, `ai_usage`).
  - Pass `{ db }` to share an existing `DatabaseSync`, or `{ path }` for a custom file (or `":memory:"`).
  - Otherwise writes to `$PERSISTENT_DATA_DIR/vybebot-ai.sqlite`, or logs a one-time warning and falls back to RAM if `PERSISTENT_DATA_DIR` is unset.
- **`memoryStore()`**: In-memory `AIStore` with full `messages`, `profiles`, `docs`, `usage`, and `meta` support for tests.

## Conversation memory (`createMemory` v2)

Pass an options object `{ store, thread, ... }` (passing a string ID returns the 1.0 wrapper instead):

- `thread` (required): Channel, thread, or DM key for message history.
- `user`: Current speaker ID; profiles are keyed by `user ?? thread`.
- `window`: Max non-summary messages loaded per turn (default `30`).
- `maxTokens`: Optional token cap; prunes tool calls/reasoning first via `pruneMessages`, then drops oldest turns without leaving orphaned `tool` messages.
- `compact`: `true` or `{ model?, keep?, summarize? }`. Summarizes older turns with `"fast"` when non-summary rows exceed `window * 2`.
- `profile`: `true` or `{ schema? }` to enable per-user working memory (`profileTool()` + `profileText()`).

Key methods on `AIMemoryV2`: `load({ speakerNames? })` (defaults `speakerNames = true` when `thread !== user`), `append(messages, { author? })`, `lock(fn)`, `profileTool()`, `profileText()`, and `clear()`.

> **Approval `resume()` memory behavior**: When a paused tool approval completes via `assistant.resume()`, memory appends `user -> assistant(text)` (the original user message and final response messages) without intermediate `tool-approval-request` / `tool-approval-response` parts, so stored history stays valid with nothing orphaned.

## Knowledge base & CJK search (`createKnowledge`)

`createKnowledge` stores chunks in `AIStore` and fuses BM25 keyword search with vector embeddings via Reciprocal Rank Fusion (RRF, `k = 60`).

- **Options**: `{ namespace, store?, embeddings?: "auto" | false, chunk?: { size?: 800, overlap?: 100 }, maxBytes?: 50MB, embedFn? }`.
- **Methods**: `add`, `addMany` (batched embeddings), `remove`, `removeWhere(filter)`, `list({ limit?, offset? })`, `listForEviction(limit?)`, `count()`, `bytes()`, `isKeywordOnly()`, `reembed({ force?, batchSize? })`, `search(query, { topK = 5, filter? })`, and `asTool({ name?, description?, screenPromptInjection? })`.
- **Keyword-only cooldown & recovery**: Under `embeddings: "auto"`, a failed embedding call during `search()` sets a 10-minute cooldown (`keywordOnlyUntil`) instead of permanently disabling vectors. On writes, failures store chunks with `embedding: null` without setting the cooldown. Call `kb.reembed()` after embeddings recover (or `kb.reembed({ force: true })` after a model/dimension change).
- **Auto-feeding**: For Discord channels, closed tickets, websites, or custom polling sources, use `@vybebot/ai/ingest` (`references/ingestion.md`) instead of hand-writing sync loops.
- **CJK search support**: `sqliteStore()` maintains both standard FTS5 (`ai_chunks_fts`) and a trigram FTS5 index (`ai_chunks_fts_trigram`, auto-backfilled on open) for 3+ character CJK queries, plus `LIKE` fallback for 1–2 character Han/Hiragana/Katakana/Hangul tokens; `memoryStore()` also counts CJK substring occurrences in BM25. Japanese, Chinese, and Korean queries work accurately even with `embeddings: false`.

## Example

```ts
// @check
import { z } from "zod";
import { ai, createKnowledge, createMemory, sqliteStore } from "@vybebot/ai";

const store = sqliteStore({ path: ":memory:" });
const kb = createKnowledge({
  store,
  namespace: "support-docs",
  embeddings: "auto",
  chunk: { size: 800, overlap: 100 },
  maxBytes: 10 * 1024 * 1024,
});

export async function seedAndReply(
  channelId: string,
  userId: string,
  displayName: string,
  text: string,
): Promise<string> {
  await kb.addMany([
    {
      id: "refund-policy",
      title: "Refund Policy",
      text: "# Refunds\n\nFull refunds are available within 14 days of purchase.",
      metadata: { category: "billing" },
    },
    {
      id: "ja-refund",
      title: "返金ルール",
      text: "チケットの返金ポリシーは7日以内です。",
      metadata: { category: "billing" },
    },
  ]);

  const cjkHits = await kb.search("返金", { topK: 3, filter: { category: "billing" } });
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
    const system = [
      "You are a helpful assistant. Use search_knowledge for docs.",
      profileBlock,
      cjkHits[0] ? `Top doc: ${cjkHits[0].text}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const userMsg = { role: "user" as const, content: text };
    const result = await ai.run({
      model: "fast",
      system,
      messages: [...history, userMsg],
      tools: {
        search_knowledge: kb.asTool({ description: "Search support docs." }),
        save_user_profile: mem.profileTool(),
      },
    });

    await mem.append([userMsg, ...result.messages], {
      author: { id: userId, name: displayName },
    });
    return result.text;
  });
}
```

## Pitfalls

- **String `createMemory(id)` overload**: Returns the 1.0 wrapper (`with`/`save`), not `AIMemoryV2`. Pass `{ store, thread, ... }`.
- **Missing `mem.lock(...)` in busy channels**: Concurrent messages can race on history reads/writes unless serialized per thread.
- **`speakerNames` in DMs**: Defaults to `false` when `thread === user`; pass `mem.load({ speakerNames: true })` to force prefixes.
- **Unset `PERSISTENT_DATA_DIR`**: `sqliteStore()` without `path`, `db`, or `PERSISTENT_DATA_DIR` falls back to RAM after one warning.
- **`asTool({ name })` vs record key**: `tools` in `ai.run()` is keyed by property name (`{ search_knowledge: kb.asTool() }`); `options.name` only changes description text.
- **Nested `filter` values & `maxBytes`**: `search(..., { filter })` checks strict `===` on top-level `metadata` keys; `maxBytes` counts both chunk UTF-8 bytes and `Float32Array` embedding bytes.

Go lower: [Primitives](./primitives.md) | [Tools and I/O](./tools-and-io.md)
Go higher: [Ingestion](./ingestion.md) | [Assistant](./assistant.md) | [Recipes](./recipes.md) | [API Reference](./api-reference.md)
