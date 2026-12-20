import type { Budget } from "../budget.js";
import type { Knowledge, KnowledgeOptions } from "../knowledge.js";
import type { AIStore } from "../store/index.js";
import type { AIClient } from "../types.js";

export type Duration = number | `${number}${"ms" | "s" | "m" | "h" | "d"}`;

export type IngestEvent = IngestUpsert | IngestDelete;

export interface IngestUpsert {
  readonly op: "upsert";
  /** Stable id, unique per source. Re-sending the same id replaces the entry. */
  readonly id: string;
  readonly text: string;
  readonly title?: string;
  readonly metadata: IngestMeta;
}

export interface IngestDelete {
  readonly op: "delete";
  readonly id: string;
  /** Optional, so the router can find the namespace without a lookup. */
  readonly metadata?: Partial<IngestMeta>;
}

export interface IngestMeta {
  /** Source id, set by the engine, e.g. "discord:announcements". */
  readonly source: string;
  /** Drives routing. Built-in values: "public" | "staff". Custom strings allowed. */
  readonly visibility: string;
  /** When the original content was written, in ms since epoch. */
  readonly timestamp: number;
  /** Higher survives eviction longer. Default 0. FAQ might be 10, chatter -10. */
  readonly priority?: number;
  readonly [key: string]: unknown;
}

export interface IngestLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface IngestPage {
  readonly events: readonly IngestEvent[];
  readonly cursor: string;
}

export interface SourceContext {
  readonly signal: AbortSignal;
  readonly log: IngestLogger;
  /** Waits when the source reports a rate limit. Sources call this, not setTimeout. */
  readonly backoff: (retryAfterMs: number) => Promise<void>;
  /** Removes every document matching a metadata filter, cleaning location and step indexes. */
  readonly removeWhere?: (filter: Record<string, unknown>) => Promise<number>;
  /** Safely re-routes matching documents to a new visibility/metadata (upsert -> update loc -> remove old). */
  readonly reroute?: (
    filter: Record<string, unknown>,
    update:
      | { readonly visibility: string; readonly [key: string]: unknown }
      | ((doc: {
          readonly id: string;
          readonly metadata?: Record<string, unknown>;
        }) => { readonly visibility: string; readonly [key: string]: unknown } | null),
  ) => Promise<number>;
  /** Scoped persistent metadata for source state (e.g. per-channel last-seen message id). */
  readonly getMeta?: (key: string) => Promise<string | null>;
  readonly setMeta?: (key: string, value: string | null) => Promise<void>;
}

export interface IngestSource {
  /** Unique within one ingestor. Used for cursors and namespacing ids. */
  readonly id: string;

  /**
   * History. Yields pages of events, each with the cursor to resume from.
   * The engine saves the cursor only after the page is written.
   * Omit for sources with no history.
   */
  backfill?(ctx: SourceContext, cursor: string | null): AsyncIterable<IngestPage>;

  /**
   * Live changes. Call emit for each event. Optional `onCommit` runs only after the event is durably written.
   * Return an unsubscribe function. Omit for pull-only sources (see `poll`).
   */
  watch?(
    ctx: SourceContext,
    emit: (event: IngestEvent, onCommit?: () => Promise<void> | void) => void,
  ): () => void;

  /**
   * Pull-only sources (a web page, RSS). The engine calls this on `every`.
   * Return the full current set. The engine compares it with the last set
   * and sends deletes for ids that disappeared.
   */
  poll?: {
    readonly every: Duration;
    run(ctx: SourceContext): Promise<IngestUpsert[]>;
  };
}

export interface StepContext {
  readonly ai?: AIClient;
  readonly store: AIStore;
  readonly budget?: Budget;
  readonly log: IngestLogger;
  /** Optional commit hooks executed only after the batch write succeeds. */
  readonly onCommit?: Array<() => Promise<void>>;
  /** Returns true when `(sourceId, eventId)` already exists in storage or group state. */
  readonly hasStoredId?: (sourceId: string, eventId: string) => Promise<boolean>;
}

export type IngestStep = (
  events: readonly IngestEvent[],
  ctx: StepContext,
) => Promise<readonly IngestEvent[]> | readonly IngestEvent[];

export type IngestRouter = (event: IngestEvent) => string | null;

export interface IngestErrorInfo {
  readonly source: string;
  readonly phase: "backfill" | "watch" | "poll" | "write";
}

export interface IngestBatchOptions {
  readonly maxEvents?: number;
  readonly maxWaitMs?: number;
}

export interface IngestorOptions {
  readonly store: AIStore;
  readonly client?: AIClient;
  readonly sources: readonly IngestSource[];
  readonly steps?: readonly IngestStep[];
  readonly route?: IngestRouter;
  /** Passed to createKnowledge for every namespace the router produces. */
  readonly knowledge?: Omit<KnowledgeOptions, "namespace" | "store">;
  readonly batch?: IngestBatchOptions;
  readonly budget?: Budget;
  readonly logger?: IngestLogger;
  readonly onError?: (error: unknown, info: IngestErrorInfo) => void;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface IngestSourceStatus {
  readonly id: string;
  readonly phase: "idle" | "backfilling" | "watching" | "error";
  readonly backfilled: number;
  readonly lastEventAt: number | null;
  readonly lastError: string | null;
}

export interface IngestNamespaceStatus {
  readonly name: string;
  readonly documents: number;
  readonly bytes: number;
  readonly keywordOnly: boolean;
}

export interface IngestStatus {
  readonly sources: ReadonlyArray<IngestSourceStatus>;
  readonly namespaces: ReadonlyArray<IngestNamespaceStatus>;
  readonly pending: number;
}

export interface Ingestor {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Push events from bot code. Used by sources that are driven by the bot, such as tickets. */
  push(
    sourceId: string,
    events: IngestEvent | readonly IngestEvent[],
  ): Promise<void>;
  /** Re-run backfill for one source, from scratch or from its saved cursor. */
  resync(sourceId: string, opts?: { fromScratch?: boolean }): Promise<void>;
  /** Re-embed every chunk that has no vector (or all chunks when force is true). */
  reembed(
    namespace?: string,
    opts?: { readonly force?: boolean },
  ): Promise<{ chunks: number }>;
  /** Remove every document matching a metadata filter across namespaces. */
  removeWhere(filter: Record<string, unknown>): Promise<number>;
  /** Re-route matching documents to a new visibility/metadata across namespaces. */
  reroute(
    filter: Record<string, unknown>,
    update:
      | { readonly visibility: string; readonly [key: string]: unknown }
      | ((doc: {
          readonly id: string;
          readonly metadata?: Record<string, unknown>;
        }) => { readonly visibility: string; readonly [key: string]: unknown } | null),
  ): Promise<number>;
  knowledge(namespace: string): Knowledge;
  status(): IngestStatus;
}

export function isIngestor(value: unknown): value is Ingestor {
  return (
    typeof value === "object" &&
    value !== null &&
    "start" in value &&
    "stop" in value &&
    "push" in value &&
    "knowledge" in value &&
    "status" in value &&
    typeof (value as Ingestor).knowledge === "function" &&
    typeof (value as Ingestor).status === "function"
  );
}
