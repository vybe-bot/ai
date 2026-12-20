import type {
  AIStoreDocs,
  StoredChunkInput,
  StoredChunkMatch,
  StoredDocument,
} from "./index.js";

interface MemoryChunkRecord {
  readonly id: number;
  readonly docId: string;
  readonly ord: number;
  readonly text: string;
  readonly embedding: Float32Array | null;
}

const FTS_OPERATORS = new Set(["AND", "OR", "NOT", "NEAR"]);
const CJK_REGEX = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const DEFAULT_KEYWORD_ONLY_COOLDOWN_MS = 10 * 60 * 1000;

function docPriority(doc: StoredDocument): number {
  const raw = doc.metadata?.priority;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

function docTimestamp(doc: StoredDocument): number {
  const raw = doc.metadata?.timestamp;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : doc.createdAt;
}

function countSubstringOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = haystack.indexOf(needle, pos)) !== -1) {
    count++;
    pos += needle.length;
  }
  return count;
}

function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).filter(
    (t) => t.length > 0,
  );
}

function parseQueryTerms(ftsQuery: string): string[] {
  const rawTokens = ftsQuery.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const terms: string[] = [];
  for (const token of rawTokens) {
    if (FTS_OPERATORS.has(token)) continue;
    const lower = token.toLowerCase();
    if (lower.length > 0 && !terms.includes(lower)) {
      terms.push(lower);
    }
  }
  return terms;
}

function cloneMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  return metadata !== undefined ? { ...metadata } : undefined;
}

function cloneEmbedding(embedding: Float32Array | null): Float32Array | null {
  return embedding ? new Float32Array(embedding) : null;
}

export function createMemoryDocsStore(): AIStoreDocs {
  const docsByNamespace = new Map<string, Map<string, StoredDocument>>();
  const chunksByNamespace = new Map<string, MemoryChunkRecord[]>();
  const keywordOnlyUntilByNamespace = new Map<string, number>();
  let nextChunkId = 1;

  function getNamespaceDocs(namespace: string): Map<string, StoredDocument> {
    let map = docsByNamespace.get(namespace);
    if (!map) {
      map = new Map<string, StoredDocument>();
      docsByNamespace.set(namespace, map);
    }
    return map;
  }

  function getNamespaceChunks(namespace: string): MemoryChunkRecord[] {
    let list = chunksByNamespace.get(namespace);
    if (!list) {
      list = [];
      chunksByNamespace.set(namespace, list);
    }
    return list;
  }

  return {
    async upsertDocument(
      doc: StoredDocument,
      chunks: readonly StoredChunkInput[],
    ): Promise<void> {
      const nsDocs = getNamespaceDocs(doc.namespace);
      const prev = nsDocs.get(doc.id);
      nsDocs.set(doc.id, {
        namespace: doc.namespace,
        id: doc.id,
        ...(doc.title !== undefined ? { title: doc.title } : {}),
        ...(doc.source !== undefined ? { source: doc.source } : {}),
        ...(doc.metadata !== undefined
          ? { metadata: cloneMetadata(doc.metadata) }
          : {}),
        createdAt: prev ? prev.createdAt : doc.createdAt,
      });

      const existing = getNamespaceChunks(doc.namespace).filter(
        (c) => c.docId !== doc.id,
      );
      for (const chunk of chunks) {
        existing.push({
          id: nextChunkId++,
          docId: doc.id,
          ord: chunk.ord,
          text: chunk.text,
          embedding: cloneEmbedding(chunk.embedding),
        });
      }
      chunksByNamespace.set(doc.namespace, existing);
    },

    async removeDocument(namespace: string, id: string): Promise<boolean> {
      const nsDocs = docsByNamespace.get(namespace);
      if (!nsDocs || !nsDocs.has(id)) {
        return false;
      }
      nsDocs.delete(id);
      const nsChunks = chunksByNamespace.get(namespace);
      if (nsChunks) {
        chunksByNamespace.set(
          namespace,
          nsChunks.filter((c) => c.docId !== id),
        );
      }
      return true;
    },

    async removeWhere(
      namespace: string,
      filter: Record<string, unknown>,
    ): Promise<string[]> {
      const entries = Object.entries(filter);
      if (entries.length === 0) return [];
      const nsDocs = docsByNamespace.get(namespace);
      if (!nsDocs || nsDocs.size === 0) return [];
      const matchedIds: string[] = [];
      for (const [id, doc] of nsDocs.entries()) {
        if (!doc.metadata) continue;
        if (entries.every(([key, value]) => doc.metadata![key] === value)) {
          matchedIds.push(id);
        }
      }
      if (matchedIds.length === 0) return [];
      const idSet = new Set(matchedIds);
      for (const id of matchedIds) {
        nsDocs.delete(id);
      }
      const nsChunks = chunksByNamespace.get(namespace);
      if (nsChunks) {
        chunksByNamespace.set(
          namespace,
          nsChunks.filter((c) => !idSet.has(c.docId)),
        );
      }
      return matchedIds;
    },

    async moveDocument(
      fromNamespace: string,
      toNamespace: string,
      id: string,
      nextMetadata?: Record<string, unknown>,
    ): Promise<boolean> {
      if (fromNamespace === toNamespace) return false;
      const fromDocs = docsByNamespace.get(fromNamespace);
      const doc = fromDocs?.get(id);
      if (!doc || !fromDocs) return false;

      const toDocs = getNamespaceDocs(toNamespace);
      fromDocs.delete(id);
      toDocs.set(id, {
        ...doc,
        namespace: toNamespace,
        ...(nextMetadata !== undefined
          ? { metadata: cloneMetadata(nextMetadata) }
          : doc.metadata !== undefined
            ? { metadata: cloneMetadata(doc.metadata) }
            : {}),
      });

      const fromChunks = chunksByNamespace.get(fromNamespace) ?? [];
      const moving = fromChunks.filter((c) => c.docId === id);
      chunksByNamespace.set(
        fromNamespace,
        fromChunks.filter((c) => c.docId !== id),
      );
      const toChunks = getNamespaceChunks(toNamespace).filter(
        (c) => c.docId !== id,
      );
      chunksByNamespace.set(toNamespace, [...toChunks, ...moving]);
      return true;
    },

    async listDocuments(
      namespace: string,
      opts?: { readonly limit?: number; readonly offset?: number },
    ): Promise<StoredDocument[]> {
      const nsDocs = docsByNamespace.get(namespace);
      if (!nsDocs || nsDocs.size === 0) {
        return [];
      }
      const sorted = [...nsDocs.values()].sort((a, b) => {
        if (b.createdAt !== a.createdAt) {
          return b.createdAt - a.createdAt;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const offset =
        opts?.offset !== undefined ? Math.max(0, Math.floor(opts.offset)) : 0;
      const sliced =
        opts?.limit !== undefined
          ? sorted.slice(offset, offset + Math.max(0, Math.floor(opts.limit)))
          : sorted.slice(offset);
      return sliced.map((doc) => ({
        ...doc,
        ...(doc.metadata !== undefined
          ? { metadata: cloneMetadata(doc.metadata) }
          : {}),
      }));
    },

    async listForEviction(
      namespace: string,
      limit: number,
    ): Promise<StoredDocument[]> {
      const safeLimit = Math.max(0, Math.floor(limit));
      if (safeLimit === 0) return [];
      const nsDocs = docsByNamespace.get(namespace);
      if (!nsDocs || nsDocs.size === 0) return [];
      const sorted = [...nsDocs.values()].sort((a, b) => {
        const pa = docPriority(a);
        const pb = docPriority(b);
        if (pa !== pb) return pa - pb;
        const ta = docTimestamp(a);
        const tb = docTimestamp(b);
        if (ta !== tb) return ta - tb;
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      return sorted.slice(0, safeLimit).map((doc) => ({
        ...doc,
        ...(doc.metadata !== undefined
          ? { metadata: cloneMetadata(doc.metadata) }
          : {}),
      }));
    },

    async countDocuments(namespace: string): Promise<number> {
      return docsByNamespace.get(namespace)?.size ?? 0;
    },

    async documentBytes(namespace: string, id: string): Promise<number> {
      const doc = docsByNamespace.get(namespace)?.get(id);
      if (!doc) return 0;
      let total = 0;
      if (doc.title !== undefined) {
        total += Buffer.byteLength(doc.title, "utf8");
      }
      if (doc.metadata !== undefined) {
        total += Buffer.byteLength(JSON.stringify(doc.metadata), "utf8");
      }
      const nsChunks = chunksByNamespace.get(namespace);
      if (nsChunks) {
        for (const chunk of nsChunks) {
          if (chunk.docId === id) {
            total += Buffer.byteLength(chunk.text, "utf8");
            if (chunk.embedding) {
              total += chunk.embedding.byteLength;
            }
          }
        }
      }
      return total;
    },

    async namespaceBytes(namespace: string): Promise<number> {
      let total = 0;
      const nsChunks = chunksByNamespace.get(namespace);
      if (nsChunks) {
        for (const chunk of nsChunks) {
          total += Buffer.byteLength(chunk.text, "utf8");
          if (chunk.embedding) {
            total += chunk.embedding.byteLength;
          }
        }
      }
      const nsDocs = docsByNamespace.get(namespace);
      if (nsDocs) {
        for (const doc of nsDocs.values()) {
          if (doc.title !== undefined) {
            total += Buffer.byteLength(doc.title, "utf8");
          }
          if (doc.metadata !== undefined) {
            total += Buffer.byteLength(JSON.stringify(doc.metadata), "utf8");
          }
        }
      }
      return total;
    },

    async searchBM25(
      namespace: string,
      ftsQuery: string,
      limit: number,
    ): Promise<StoredChunkMatch[]> {
      const terms = parseQueryTerms(ftsQuery);
      const safeLimit = Math.floor(limit);
      if (terms.length === 0 || safeLimit <= 0) {
        return [];
      }

      const nsChunks = chunksByNamespace.get(namespace);
      const nsDocs = docsByNamespace.get(namespace);
      if (!nsChunks || nsChunks.length === 0 || !nsDocs) {
        return [];
      }

      const tokenizedChunks = nsChunks.map((chunk) => {
        const tokens = tokenize(chunk.text);
        const tf = new Map<string, number>();
        for (const token of tokens) {
          tf.set(token, (tf.get(token) ?? 0) + 1);
        }
        return {
          chunk,
          lowerText: chunk.text.toLowerCase(),
          length: tokens.length,
          tf,
        };
      });

      const docCount = tokenizedChunks.length;
      const avgDocLen =
        tokenizedChunks.reduce((sum, item) => sum + item.length, 0) /
          docCount || 1;
      const k1 = 1.2;
      const b = 0.75;

      const isCjkTerm = new Map<string, boolean>();
      const df = new Map<string, number>();
      for (const term of terms) {
        const cjk = CJK_REGEX.test(term);
        isCjkTerm.set(term, cjk);
        let count = 0;
        for (const item of tokenizedChunks) {
          if (item.tf.has(term) || (cjk && item.lowerText.includes(term))) {
            count++;
          }
        }
        df.set(term, count);
      }

      const scored: Array<{ chunk: MemoryChunkRecord; score: number }> = [];
      for (const item of tokenizedChunks) {
        let score = 0;
        for (const term of terms) {
          const tokenFreq = item.tf.get(term) ?? 0;
          const termFreq = isCjkTerm.get(term)
            ? Math.max(tokenFreq, countSubstringOccurrences(item.lowerText, term))
            : tokenFreq;
          if (termFreq === 0) continue;
          const docFreq = df.get(term) ?? 0;
          const idf = Math.log(
            1 + (docCount - docFreq + 0.5) / (docFreq + 0.5),
          );
          const norm =
            (termFreq * (k1 + 1)) /
            (termFreq + k1 * (1 - b + b * (item.length / avgDocLen)));
          score += idf * norm;
        }
        if (score > 0) {
          scored.push({ chunk: item.chunk, score });
        }
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return a.chunk.id - b.chunk.id;
      });

      return scored.slice(0, safeLimit).map(({ chunk, score }) => {
        const doc = nsDocs.get(chunk.docId);
        return {
          id: chunk.id,
          docId: chunk.docId,
          ...(doc?.title !== undefined ? { title: doc.title } : {}),
          text: chunk.text,
          score,
          ...(doc?.metadata !== undefined
            ? { metadata: cloneMetadata(doc.metadata) }
            : {}),
          embedding: cloneEmbedding(chunk.embedding),
        };
      });
    },

    async listChunks(namespace: string): Promise<StoredChunkMatch[]> {
      const nsChunks = chunksByNamespace.get(namespace);
      const nsDocs = docsByNamespace.get(namespace);
      if (!nsChunks || nsChunks.length === 0 || !nsDocs) {
        return [];
      }
      const sorted = [...nsChunks].sort((a, b) => {
        if (a.docId !== b.docId) return a.docId < b.docId ? -1 : 1;
        return a.ord - b.ord;
      });
      return sorted.map((chunk) => {
        const doc = nsDocs.get(chunk.docId);
        return {
          id: chunk.id,
          docId: chunk.docId,
          ...(doc?.title !== undefined ? { title: doc.title } : {}),
          text: chunk.text,
          score: 0,
          ...(doc?.metadata !== undefined
            ? { metadata: cloneMetadata(doc.metadata) }
            : {}),
          embedding: cloneEmbedding(chunk.embedding),
        };
      });
    },

    async listChunksForDoc(
      namespace: string,
      docId: string,
    ): Promise<StoredChunkMatch[]> {
      const nsChunks = chunksByNamespace.get(namespace);
      const nsDocs = docsByNamespace.get(namespace);
      if (!nsChunks || !nsDocs) return [];
      const doc = nsDocs.get(docId);
      if (!doc) return [];
      return nsChunks
        .filter((c) => c.docId === docId)
        .sort((a, b) => a.ord - b.ord)
        .map((chunk) => ({
          id: chunk.id,
          docId: chunk.docId,
          ...(doc.title !== undefined ? { title: doc.title } : {}),
          text: chunk.text,
          score: 0,
          ...(doc.metadata !== undefined
            ? { metadata: cloneMetadata(doc.metadata) }
            : {}),
          embedding: cloneEmbedding(chunk.embedding),
        }));
    },

    async listChunksWithoutEmbedding(
      namespace: string,
      limit: number,
    ): Promise<StoredChunkMatch[]> {
      const safeLimit = Math.max(0, Math.floor(limit));
      if (safeLimit === 0) return [];
      const nsChunks = chunksByNamespace.get(namespace);
      const nsDocs = docsByNamespace.get(namespace);
      if (!nsChunks || nsChunks.length === 0 || !nsDocs) return [];
      const missing = nsChunks
        .filter((c) => c.embedding === null || c.embedding.length === 0)
        .sort((a, b) => a.id - b.id)
        .slice(0, safeLimit);
      return missing.map((chunk) => {
        const doc = nsDocs.get(chunk.docId);
        return {
          id: chunk.id,
          docId: chunk.docId,
          ...(doc?.title !== undefined ? { title: doc.title } : {}),
          text: chunk.text,
          score: 0,
          ...(doc?.metadata !== undefined
            ? { metadata: cloneMetadata(doc.metadata) }
            : {}),
          embedding: null,
        };
      });
    },

    async updateChunkEmbeddings(
      updates: readonly { readonly id: number; readonly embedding: Float32Array }[],
    ): Promise<void> {
      if (updates.length === 0) return;
      const byId = new Map<number, Float32Array>();
      for (const u of updates) {
        byId.set(u.id, cloneEmbedding(u.embedding)!);
      }
      for (const [ns, chunks] of chunksByNamespace.entries()) {
        let changed = false;
        const next = chunks.map((c) => {
          const emb = byId.get(c.id);
          if (!emb) return c;
          changed = true;
          return { ...c, embedding: emb };
        });
        if (changed) {
          chunksByNamespace.set(ns, next);
        }
      }
    },

    async getKeywordOnlyUntil(namespace: string): Promise<number | null> {
      const until = keywordOnlyUntilByNamespace.get(namespace);
      return until !== undefined && until > 0 ? until : null;
    },

    async setKeywordOnlyUntil(
      namespace: string,
      untilMs: number | null,
    ): Promise<void> {
      if (untilMs !== null && untilMs > 0) {
        keywordOnlyUntilByNamespace.set(namespace, Math.floor(untilMs));
      } else {
        keywordOnlyUntilByNamespace.delete(namespace);
      }
    },

    async isKeywordOnly(namespace: string): Promise<boolean> {
      const until = keywordOnlyUntilByNamespace.get(namespace);
      return until !== undefined && Date.now() < until;
    },

    async setKeywordOnly(namespace: string, value: boolean): Promise<void> {
      if (value) {
        keywordOnlyUntilByNamespace.set(
          namespace,
          Date.now() + DEFAULT_KEYWORD_ONLY_COOLDOWN_MS,
        );
      } else {
        keywordOnlyUntilByNamespace.delete(namespace);
      }
    },
  };
}
