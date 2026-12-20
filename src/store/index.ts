import type { ModelMessage } from "ai";

export interface StoredMessage {
  readonly id?: number;
  readonly authorId?: string;
  readonly authorName?: string;
  readonly message: ModelMessage;
  readonly createdAt?: number;
  readonly isSummary?: boolean;
}

export interface AIStoreMessages {
  load(
    thread: string,
    opts?: { readonly limit?: number },
  ): Promise<StoredMessage[]>;
  append(thread: string, msgs: readonly StoredMessage[]): Promise<void>;
  replace(thread: string, msgs: readonly StoredMessage[]): Promise<void>;
  clear(thread: string): Promise<void>;
}

export interface AIStoreProfiles {
  get(scope: string, id: string): Promise<Record<string, unknown> | null>;
  set(
    scope: string,
    id: string,
    value: Record<string, unknown>,
  ): Promise<void>;
}

export interface StoredDocument {
  readonly namespace: string;
  readonly id: string;
  readonly title?: string;
  readonly source?: string;
  readonly metadata?: Record<string, unknown>;
  readonly createdAt: number;
}

export interface StoredChunkInput {
  readonly ord: number;
  readonly text: string;
  readonly embedding: Float32Array | null;
}

export interface StoredChunkMatch {
  readonly id: number;
  readonly docId: string;
  readonly title?: string;
  readonly text: string;
  readonly score: number;
  readonly metadata?: Record<string, unknown>;
  readonly embedding: Float32Array | null;
}

export interface AIStoreDocs {
  upsertDocument(
    doc: StoredDocument,
    chunks: readonly StoredChunkInput[],
  ): Promise<void>;
  removeDocument(namespace: string, id: string): Promise<boolean>;
  removeWhere?(
    namespace: string,
    filter: Record<string, unknown>,
  ): Promise<string[]>;
  moveDocument?(
    fromNamespace: string,
    toNamespace: string,
    id: string,
    nextMetadata?: Record<string, unknown>,
  ): Promise<boolean>;
  listDocuments(
    namespace: string,
    opts?: { readonly limit?: number; readonly offset?: number },
  ): Promise<StoredDocument[]>;
  listForEviction?(namespace: string, limit: number): Promise<StoredDocument[]>;
  countDocuments(namespace: string): Promise<number>;
  documentBytes?(namespace: string, id: string): Promise<number>;
  namespaceBytes(namespace: string): Promise<number>;
  searchBM25(
    namespace: string,
    ftsQuery: string,
    limit: number,
  ): Promise<StoredChunkMatch[]>;
  listChunks(namespace: string): Promise<StoredChunkMatch[]>;
  listChunksForDoc?(namespace: string, docId: string): Promise<StoredChunkMatch[]>;
  listChunksWithoutEmbedding?(
    namespace: string,
    limit: number,
  ): Promise<StoredChunkMatch[]>;
  updateChunkEmbeddings?(
    updates: readonly { readonly id: number; readonly embedding: Float32Array }[],
  ): Promise<void>;
  isKeywordOnly(namespace: string): Promise<boolean>;
  setKeywordOnly(namespace: string, value: boolean): Promise<void>;
  getKeywordOnlyUntil?(namespace: string): Promise<number | null>;
  setKeywordOnlyUntil?(namespace: string, untilMs: number | null): Promise<void>;
}

export interface UsageRecord {
  readonly day: string;
  readonly scope: string;
  readonly id: string;
  readonly requests: number;
  readonly tokens: number;
}

export interface AIStoreUsage {
  get(day: string, scope: string, id: string): Promise<UsageRecord | null>;
  increment(
    day: string,
    scope: string,
    id: string,
    delta: { readonly requests?: number; readonly tokens?: number },
  ): Promise<UsageRecord>;
}

export interface AIStoreMeta {
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface AIStore {
  readonly messages: AIStoreMessages;
  readonly profiles: AIStoreProfiles;
  readonly docs?: AIStoreDocs;
  readonly usage?: AIStoreUsage;
  readonly meta?: AIStoreMeta;
}
