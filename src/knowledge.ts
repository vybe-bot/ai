import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { ai } from "./client.js";
import { cosineSimilarity } from "./core.js";
import { AIConfigError, AIError, AIRequestError } from "./errors.js";
import { defineTool } from "./schema.js";
import type {
  AIStore,
  AIStoreDocs,
  StoredChunkInput,
  StoredChunkMatch,
  StoredDocument,
} from "./store/index.js";
import { createMemoryDocsStore } from "./store/memory-docs.js";
import { createSqliteDocsStore } from "./store/sqlite-docs.js";
import { sqliteStore } from "./store/sqlite.js";
import type { AIExecutableToolDefinition } from "./types.js";

const DEFAULT_CHUNK_SIZE = 800;
const DEFAULT_CHUNK_OVERLAP = 100;
const DEFAULT_MAX_BYTES = 50 * 1024 * 1024;
const RRF_K = 60;
const FTS5_OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);

export interface KnowledgeChunkOptions {
  readonly size?: number;
  readonly overlap?: number;
}

export interface KnowledgeOptions {
  readonly store?: AIStore;
  readonly namespace: string;
  readonly embeddings?: "auto" | false;
  readonly chunk?: KnowledgeChunkOptions;
  readonly maxBytes?: number;
  readonly embedFn?: (texts: readonly string[]) => Promise<number[][]>;
  readonly persistentDataDir?: string;
}

export interface KnowledgeDocumentInput {
  readonly id?: string;
  readonly title?: string;
  readonly text: string;
  readonly source?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface KnowledgeSearchOptions {
  readonly topK?: number;
  readonly filter?: Record<string, unknown>;
}

export interface KnowledgeSearchResult {
  readonly id: string;
  readonly docId: string;
  readonly title?: string;
  readonly text: string;
  readonly score: number;
  readonly metadata?: Record<string, unknown>;
}

export interface KnowledgeListOptions {
  readonly limit?: number;
  readonly offset?: number;
}

export interface KnowledgeSearchToolOptions {
  readonly name?: string;
  readonly description?: string;
}

export type KnowledgeSearchToolArgs = {
  readonly query: string;
  readonly topK?: number;
};

export interface KnowledgeSearchToolOutput {
  readonly results: KnowledgeSearchResult[];
}

export interface Knowledge {
  readonly namespace: string;
  add(doc: KnowledgeDocumentInput): Promise<string>;
  addMany(docs: readonly KnowledgeDocumentInput[]): Promise<string[]>;
  remove(id: string): Promise<boolean>;
  list(options?: KnowledgeListOptions): Promise<StoredDocument[]>;
  count(): Promise<number>;
  search(
    query: string,
    options?: KnowledgeSearchOptions,
  ): Promise<KnowledgeSearchResult[]>;
  asTool(
    options?: KnowledgeSearchToolOptions,
  ): AIExecutableToolDefinition<
    KnowledgeSearchToolArgs,
    KnowledgeSearchToolOutput
  >;
}

function sliceCharsWithOverlap(
  text: string,
  size: number,
  overlap: number,
): string[] {
  const chunks: string[] = [];
  const step = Math.max(1, size - overlap);
  let start = 0;
  while (start < text.length) {
    const end = Math.min(text.length, start + size);
    chunks.push(text.slice(start, end));
    if (end >= text.length) break;
    start += step;
  }
  return chunks;
}

function tailWordsWithin(text: string, maxChars: number): string {
  if (maxChars <= 0 || !text) return "";
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return "";
  let acc = "";
  for (let i = words.length - 1; i >= 0; i--) {
    const candidate = acc ? `${words[i]} ${acc}` : words[i];
    if (candidate.length > maxChars) {
      break;
    }
    acc = candidate;
  }
  return acc;
}

function splitIntoAtomicUnits(text: string, size: number, overlap: number): string[] {
  const units: string[] = [];
  const sentences = text
    .split(/(?<=[.!?])\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  for (const sentence of sentences) {
    if (sentence.length <= size) {
      units.push(sentence);
      continue;
    }
    const words = sentence.split(/\s+/).filter(Boolean);
    for (const word of words) {
      if (word.length <= size) {
        units.push(word);
      } else {
        units.push(...sliceCharsWithOverlap(word, size, overlap));
      }
    }
  }
  return units;
}

function splitOversizedText(
  text: string,
  size: number,
  overlap: number,
): string[] {
  const units = splitIntoAtomicUnits(text, size, overlap);
  if (units.length === 0) return [];

  const chunks: string[] = [];
  let idx = 0;
  let overlapSeed = "";

  while (idx < units.length) {
    const firstUnit = units[idx];
    let current = "";
    if (overlapSeed) {
      const combined = `${overlapSeed} ${firstUnit}`;
      if (combined.length <= size) {
        current = combined;
      } else {
        const available = size - firstUnit.length - 1;
        const trimmedSeed = available > 0 ? tailWordsWithin(overlapSeed, available) : "";
        current = trimmedSeed ? `${trimmedSeed} ${firstUnit}` : firstUnit;
      }
    } else {
      current = firstUnit;
    }
    idx++;

    while (idx < units.length) {
      const next = units[idx];
      const candidate = `${current} ${next}`;
      if (candidate.length > size) {
        break;
      }
      current = candidate;
      idx++;
    }

    chunks.push(current);
    if (idx < units.length && overlap > 0) {
      overlapSeed =
        tailWordsWithin(current, overlap) ||
        current.slice(Math.max(0, current.length - overlap));
    } else {
      overlapSeed = "";
    }
  }

  return chunks;
}

export function chunkText(
  text: string,
  opts: KnowledgeChunkOptions = {},
): string[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return [];
  }

  const size = Math.max(1, Math.floor(opts.size ?? DEFAULT_CHUNK_SIZE));
  const rawOverlap = Math.max(0, Math.floor(opts.overlap ?? DEFAULT_CHUNK_OVERLAP));
  const overlap = Math.min(rawOverlap, Math.max(0, size - 1));

  const headingSections = normalized
    .split(/(?=^#{1,6}\s+)/m)
    .map((s) => s.trim())
    .filter(Boolean);

  const pieces: Array<{ readonly text: string; readonly fromSplit: boolean }> = [];

  for (const section of headingSections) {
    if (section.length <= size) {
      pieces.push({ text: section, fromSplit: false });
      continue;
    }

    const paragraphs = section
      .split(/\n\s*\n/)
      .map((p) => p.trim())
      .filter(Boolean);

    for (const para of paragraphs) {
      if (para.length <= size) {
        pieces.push({ text: para, fromSplit: false });
      } else {
        for (const sub of splitOversizedText(para, size, overlap)) {
          pieces.push({ text: sub, fromSplit: true });
        }
      }
    }
  }

  const result: string[] = [];
  let buffer = "";

  const flush = () => {
    if (buffer) {
      result.push(buffer);
      buffer = "";
    }
  };

  for (const piece of pieces) {
    if (piece.fromSplit) {
      flush();
      result.push(piece.text);
      continue;
    }
    if (!buffer) {
      buffer = piece.text;
      continue;
    }
    const candidate = `${buffer}\n\n${piece.text}`;
    if (candidate.length <= size) {
      buffer = candidate;
    } else {
      flush();
      buffer = piece.text;
    }
  }
  flush();

  return result;
}

export function escapeFts5Query(query: string): string {
  const tokens = query.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const terms: string[] = [];
  for (const token of tokens) {
    if (FTS5_OPERATORS.has(token)) {
      continue;
    }
    terms.push(`"${token}"`);
  }
  return terms.join(" OR ");
}

function isEmbeddingUnavailableError(error: unknown): boolean {
  if (error instanceof AIConfigError) {
    return true;
  }
  if (error instanceof AIError) {
    return (
      error.reason === "model_unavailable" || error.reason === "not_configured"
    );
  }
  return false;
}

function matchesFilter(
  metadata: Record<string, unknown> | undefined,
  filter: Record<string, unknown> | undefined,
): boolean {
  if (!filter) return true;
  const entries = Object.entries(filter);
  if (entries.length === 0) return true;
  if (!metadata) return false;
  for (const [key, value] of entries) {
    if (metadata[key] !== value) {
      return false;
    }
  }
  return true;
}

function resolveDocsStore(options: KnowledgeOptions): AIStoreDocs {
  if (options.store) {
    if (options.store.docs) {
      return options.store.docs;
    }
    if ("database" in options.store && options.store.database) {
      return createSqliteDocsStore(
        (options.store as { readonly database: DatabaseSync }).database,
      );
    }
    throw new AIConfigError(
      "The provided store does not implement `docs` (AIStoreDocs).",
    );
  }

  const defaultStore = sqliteStore({
    persistentDataDir: options.persistentDataDir,
  });
  if (defaultStore.docs) {
    return defaultStore.docs;
  }
  if ("database" in defaultStore && defaultStore.database) {
    return createSqliteDocsStore(
      (defaultStore as { readonly database: DatabaseSync }).database,
    );
  }
  return createMemoryDocsStore();
}

export function createKnowledge(options: KnowledgeOptions): Knowledge {
  const namespace = options.namespace?.trim();
  if (!namespace) {
    throw new AIConfigError("createKnowledge requires a non-empty `namespace`.");
  }

  const docs = resolveDocsStore(options);
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const embedBatch =
    options.embedFn ??
    ((texts: readonly string[]) => ai.embed(texts));

  async function addDocument(doc: KnowledgeDocumentInput): Promise<string> {
    const chunks = chunkText(doc.text, options.chunk);
    const titleBytes = doc.title ? Buffer.byteLength(doc.title, "utf8") : 0;
    const metaBytes =
      doc.metadata !== undefined
        ? Buffer.byteLength(JSON.stringify(doc.metadata), "utf8")
        : 0;
    const chunkTextBytes = chunks.reduce(
      (sum, c) => sum + Buffer.byteLength(c, "utf8"),
      0,
    );

    let existingBytes = 0;
    if (doc.id !== undefined) {
      const existingDocs = await docs.listDocuments(namespace);
      const existingDoc = existingDocs.find((d) => d.id === doc.id);
      if (existingDoc) {
        existingBytes += existingDoc.title
          ? Buffer.byteLength(existingDoc.title, "utf8")
          : 0;
        existingBytes +=
          existingDoc.metadata !== undefined
            ? Buffer.byteLength(JSON.stringify(existingDoc.metadata), "utf8")
            : 0;
        const existingChunks = await docs.listChunks(namespace);
        for (const chunk of existingChunks) {
          if (chunk.docId === doc.id) {
            existingBytes += Buffer.byteLength(chunk.text, "utf8");
            if (chunk.embedding) {
              existingBytes += chunk.embedding.byteLength;
            }
          }
        }
      }
    }

    const currentBytes = await docs.namespaceBytes(namespace);
    const netCurrentBytes = Math.max(0, currentBytes - existingBytes);
    if (netCurrentBytes + chunkTextBytes + titleBytes + metaBytes > maxBytes) {
      throw new AIRequestError(
        `Knowledge namespace "${namespace}" exceeds maxBytes limit (${maxBytes}).`,
        { reason: "bad_request", code: "knowledge_size_limit" },
      );
    }

    let vectors: number[][] | null = null;
    if (
      options.embeddings !== false &&
      chunks.length > 0 &&
      !(await docs.isKeywordOnly(namespace))
    ) {
      try {
        vectors = await embedBatch(chunks);
      } catch (error) {
        if (isEmbeddingUnavailableError(error)) {
          await docs.setKeywordOnly(namespace, true);
          vectors = null;
        } else {
          throw error;
        }
      }
    }

    const embeddingBytes = vectors
      ? vectors.reduce((sum, v) => sum + (v ? v.length * 4 : 0), 0)
      : 0;
    if (
      netCurrentBytes +
        chunkTextBytes +
        embeddingBytes +
        titleBytes +
        metaBytes >
      maxBytes
    ) {
      throw new AIRequestError(
        `Knowledge namespace "${namespace}" exceeds maxBytes limit (${maxBytes}).`,
        { reason: "bad_request", code: "knowledge_size_limit" },
      );
    }

    const chunkInputs: StoredChunkInput[] = chunks.map((text, ord) => {
      const vec = vectors?.[ord];
      return {
        ord,
        text,
        embedding: vec && vec.length > 0 ? new Float32Array(vec) : null,
      };
    });

    const id = doc.id ?? randomUUID();
    await docs.upsertDocument(
      {
        namespace,
        id,
        ...(doc.title !== undefined ? { title: doc.title } : {}),
        ...(doc.source !== undefined ? { source: doc.source } : {}),
        ...(doc.metadata !== undefined ? { metadata: doc.metadata } : {}),
        createdAt: Date.now(),
      },
      chunkInputs,
    );

    return id;
  }

  async function search(
    query: string,
    searchOptions: KnowledgeSearchOptions = {},
  ): Promise<KnowledgeSearchResult[]> {
    const topK = Math.max(1, Math.floor(searchOptions.topK ?? 5));
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      return [];
    }

    const filter = searchOptions.filter;
    const hasFilter = filter !== undefined && Object.keys(filter).length > 0;
    const candidateLimit = hasFilter
      ? Math.max(topK * 20, 200)
      : Math.max(topK * 4, 20);

    let allChunks: StoredChunkMatch[] | null = hasFilter
      ? await docs.listChunks(namespace)
      : null;
    if (allChunks && allChunks.length === 0) {
      return [];
    }

    const bm25Limit = allChunks
      ? Math.max(candidateLimit, allChunks.length)
      : candidateLimit;

    const ftsQuery = escapeFts5Query(trimmedQuery);
    const bm25Raw = ftsQuery
      ? await docs.searchBM25(namespace, ftsQuery, bm25Limit)
      : [];
    const bm25Matches = hasFilter
      ? bm25Raw.filter((m) => matchesFilter(m.metadata, filter)).slice(0, candidateLimit)
      : bm25Raw;

    let vectorMatches: StoredChunkMatch[] = [];
    if (
      options.embeddings !== false &&
      !(await docs.isKeywordOnly(namespace))
    ) {
      if (!allChunks) {
        allChunks = await docs.listChunks(namespace);
      }
      const embeddedChunks = allChunks.filter(
        (chunk) =>
          chunk.embedding !== null &&
          chunk.embedding.length > 0 &&
          matchesFilter(chunk.metadata, filter),
      );

      if (embeddedChunks.length > 0) {
        let queryVec: number[] | null = null;
        try {
          const embedded = await embedBatch([trimmedQuery]);
          queryVec = embedded[0] ?? null;
        } catch (error) {
          if (isEmbeddingUnavailableError(error)) {
            await docs.setKeywordOnly(namespace, true);
            queryVec = null;
          } else {
            throw error;
          }
        }

        if (queryVec && queryVec.length > 0) {
          const scoredVectors: StoredChunkMatch[] = [];
          for (const chunk of embeddedChunks) {
            if (!chunk.embedding || chunk.embedding.length !== queryVec.length) {
              continue;
            }
            const sim = cosineSimilarity(queryVec, Array.from(chunk.embedding));
            if (Number.isFinite(sim) && sim > 0) {
              scoredVectors.push({ ...chunk, score: sim });
            }
          }
          scoredVectors.sort((a, b) => b.score - a.score);
          vectorMatches = scoredVectors.slice(0, candidateLimit);
        }
      }
    }

    if (vectorMatches.length === 0) {
      return bm25Matches.slice(0, topK).map((m) => ({
        id: String(m.id),
        docId: m.docId,
        ...(m.title !== undefined ? { title: m.title } : {}),
        text: m.text,
        score: m.score,
        ...(m.metadata !== undefined ? { metadata: m.metadata } : {}),
      }));
    }

    const fused = new Map<
      number,
      { readonly chunk: StoredChunkMatch; score: number }
    >();

    for (let i = 0; i < bm25Matches.length; i++) {
      const chunk = bm25Matches[i];
      const rrf = 1 / (RRF_K + i + 1);
      const entry = fused.get(chunk.id);
      if (entry) {
        entry.score += rrf;
      } else {
        fused.set(chunk.id, { chunk, score: rrf });
      }
    }

    for (let i = 0; i < vectorMatches.length; i++) {
      const chunk = vectorMatches[i];
      const rrf = 1 / (RRF_K + i + 1);
      const entry = fused.get(chunk.id);
      if (entry) {
        entry.score += rrf;
      } else {
        fused.set(chunk.id, { chunk, score: rrf });
      }
    }

    const ranked = [...fused.values()].sort((a, b) => b.score - a.score);
    return ranked.slice(0, topK).map(({ chunk, score }) => ({
      id: String(chunk.id),
      docId: chunk.docId,
      ...(chunk.title !== undefined ? { title: chunk.title } : {}),
      text: chunk.text,
      score,
      ...(chunk.metadata !== undefined ? { metadata: chunk.metadata } : {}),
    }));
  }

  return {
    namespace,

    add: addDocument,

    async addMany(docsList: readonly KnowledgeDocumentInput[]): Promise<string[]> {
      const ids: string[] = [];
      for (const doc of docsList) {
        ids.push(await addDocument(doc));
      }
      return ids;
    },

    remove(id: string): Promise<boolean> {
      return docs.removeDocument(namespace, id);
    },

    list(listOptions?: KnowledgeListOptions): Promise<StoredDocument[]> {
      return docs.listDocuments(namespace, listOptions);
    },

    count(): Promise<number> {
      return docs.countDocuments(namespace);
    },

    search,

    asTool(toolOptions: KnowledgeSearchToolOptions = {}) {
      const toolName = toolOptions.name?.trim() || "search_knowledge";
      const description =
        toolOptions.description ??
        `Search the "${namespace}" knowledge base (${toolName}) for relevant passages.`;

      return defineTool({
        description,
        schema: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Search query to look up in the knowledge base.",
            },
            topK: {
              type: "integer",
              minimum: 1,
              description: "Maximum number of matching chunks to return.",
            },
          },
          required: ["query"],
          additionalProperties: false,
        },
        execute: async (args) => {
          const query =
            typeof args.query === "string"
              ? args.query
              : String(args.query ?? "");
          const topK =
            typeof args.topK === "number" && Number.isFinite(args.topK)
              ? args.topK
              : undefined;
          const results = await search(
            query,
            topK !== undefined ? { topK } : {},
          );
          return { results };
        },
      }) as unknown as AIExecutableToolDefinition<
        KnowledgeSearchToolArgs,
        KnowledgeSearchToolOutput
      >;
    },
  };
}
