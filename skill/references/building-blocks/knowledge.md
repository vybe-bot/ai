Use when: you want local RAG / document search over bot guides, FAQs, or server docs using `createKnowledge` from `@vybebot/ai`.

`createKnowledge` stores documents and chunks inside your `AIStore` (`sqliteStore` with FTS5 or `memoryStore` for tests), combining BM25 keyword search with vector embeddings via Reciprocal Rank Fusion (RRF).

## Configuration (`createKnowledge`)

- `namespace` (required): Logical collection name (e.g. `"server-faq"`).
- `store`: `AIStore` with `docs` support (defaults to `sqliteStore({ persistentDataDir })`).
- `embeddings`: `"auto"` (default) or `false` to disable embeddings explicitly.
- `chunk`: `{ size?: 800, overlap?: 100 }`. `chunkText()` splits by Markdown headings (`#`–`######`), then paragraphs, then sentences/words with overlap.
- `maxBytes`: Per-namespace byte limit (default `50 * 1024 * 1024`, 50 MB). Exceeding it throws `AIRequestError` (`code: "knowledge_size_limit"`).
- `embedFn`: Optional custom `(texts: readonly string[]) => Promise<number[][]>` batch embedder (defaults to `ai.embed(texts)`).

## Document lifecycle and search

- `add({ id?, title?, text, source?, metadata? })` — Chunks, optionally embeds, and upserts the document (generates a UUID if `id` is omitted). Returns the document ID.
- `addMany(docs)` — Adds a batch sequentially and returns their IDs.
- `remove(id)` — Deletes a document and its chunks; returns `true` if found.
- `list({ limit?, offset? })` / `count()` — Lists `StoredDocument` records or returns the document count.
- `search(query, { topK = 5, filter? })` — Runs FTS5 BM25 (sanitized via `escapeFts5Query`, which quotes tokens and strips `AND`/`OR`/`NOT`/`NEAR`) plus cosine similarity over `Float32Array` embeddings when available, fusing ranks with RRF (`k = 60`). `filter` matches exact key/value pairs in `metadata`.
- `asTool({ name?, description? })` — Returns an executable tool taking `{ query, topK? }` that you can pass directly into `ai.run({ tools })`.

### Automatic keyword-only fallback

When `embeddings` is `"auto"`, if `ai.embed` fails because no embedding model is configured or available (`not_configured` or `model_unavailable` — common with providers like Anthropic or Groq), `createKnowledge` marks the namespace as keyword-only in store metadata and falls back to FTS5 BM25 cleanly without retrying embeddings on every query.

```ts
// @check
import { ai, createKnowledge, sqliteStore } from "@vybebot/ai";

const store = sqliteStore({ path: ":memory:" });

const kb = createKnowledge({
  store,
  namespace: "support-docs",
  embeddings: "auto",
  chunk: { size: 800, overlap: 100 },
  maxBytes: 10 * 1024 * 1024,
});

export async function seedAndAsk(question: string): Promise<string> {
  await kb.addMany([
    {
      id: "refund-policy",
      title: "Refund Policy",
      text: "# Refunds\n\nFull refunds are available within 14 days of purchase.",
      metadata: { category: "billing" },
    },
    {
      id: "roles-guide",
      title: "Role Assignment",
      text: "# Roles\n\nUse /verify in #welcome to claim the Member role.",
      metadata: { category: "onboarding" },
    },
  ]);

  const directHits = await kb.search("refund days", {
    topK: 3,
    filter: { category: "billing" },
  });

  const result = await ai.run({
    system: `Answer using the knowledge tool. Top match: ${directHits[0]?.text ?? "none"}`,
    messages: [{ role: "user", content: question }],
    tools: {
      search_knowledge: kb.asTool({
        name: "search_knowledge",
        description: "Search support docs and policies.",
      }),
    },
  });

  return result.text;
}
```

## Pitfalls

- **Assuming `asTool({ name })` sets the tool key**: `tools` in `ai.run()` is a record keyed by tool name (`{ search_knowledge: kb.asTool() }`); `options.name` only customizes the default tool description text.
- **Unindexed nested `filter` values**: `search(..., { filter })` performs strict equality (`===`) on top-level `metadata` fields after candidate retrieval; keep filterable attributes flat primitives.
- **Large imports hitting `maxBytes`**: Both chunk text bytes and `Float32Array` embedding bytes count toward `maxBytes`. Use `embeddings: false` or raise `maxBytes` (within your disk quota) for large text archives.
- **Custom `AIStore` without `docs`**: Passing a custom store that omits `docs` throws `AIConfigError`. Use `sqliteStore()`, `memoryStore()`, or implement `AIStoreDocs`.

Go lower: [chat, stream, and run](../primitives/chat-stream-run.md)
Go higher: [server-helper recipe](../recipes/server-helper.md)
