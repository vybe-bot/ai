import { AIRequestError } from "../errors.js";
import {
  chunkText,
  createKnowledge,
  invalidateKnowledgeVectorCache,
  type Knowledge,
} from "../knowledge.js";
import { cleanupGroupIndexes } from "./steps.js";
import type {
  Duration,
  IngestDelete,
  IngestEvent,
  IngestLogger,
  IngestNamespaceStatus,
  Ingestor,
  IngestorOptions,
  IngestRouter,
  IngestSource,
  IngestSourceStatus,
  IngestStatus,
  IngestUpsert,
  SourceContext,
} from "./types.js";

const CURSOR_PREFIX = "ingest:cursor:";
const LOC_PREFIX = "ingest:loc:";
const POLL_IDS_PREFIX = "ingest:poll_ids:";
const SRC_META_PREFIX = "ingest:src:";
const EMBED_DIM_META_PREFIX = "kb_embed_dim:";
const NAMESPACES_META_KEY = "ingest:namespaces";
const RETRY_DELAYS_MS = [1_000, 4_000, 16_000, 60_000, 300_000];
const MAX_BATCH_RETRIES = 5;
const DEFAULT_ESTIMATED_EMBED_DIM = 1536;
const DEFAULT_MAX_EVENTS = 32;
const DEFAULT_MAX_WAIT_MS = 2_000;
const EVICTION_HEADROOM_RATIO = 1.05;

const defaultRoute: IngestRouter = (e) =>
  `${e.metadata?.guildId ?? "global"}:${e.metadata?.visibility ?? "public"}`;

const defaultLogger: IngestLogger = {
  info: (msg) => console.info(`[@vybebot/ai/ingest] ${msg}`),
  warn: (msg) => console.warn(`[@vybebot/ai/ingest] ${msg}`),
  error: (msg) => console.error(`[@vybebot/ai/ingest] ${msg}`),
};

export function parseDurationMs(duration: Duration): number {
  if (typeof duration === "number") {
    return Math.max(0, duration);
  }
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h|d)$/.exec(duration.trim());
  if (!match) {
    throw new Error(`Invalid duration: "${duration}"`);
  }
  const value = Number.parseFloat(match[1]);
  const unit = match[2];
  switch (unit) {
    case "ms":
      return value;
    case "s":
      return value * 1_000;
    case "m":
      return value * 60_000;
    case "h":
      return value * 3_600_000;
    case "d":
      return value * 86_400_000;
    default:
      return value;
  }
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isSizeLimitError(error: unknown): boolean {
  return (
    error instanceof AIRequestError && error.code === "knowledge_size_limit"
  );
}

interface QueuedEventItem {
  readonly kind?: "event";
  readonly sourceId: string;
  readonly event: IngestEvent;
  readonly isLive: boolean;
  readonly resolve?: () => void;
  readonly reject?: (err: unknown) => void;
  readonly cursorAfter?: { readonly sourceId: string; readonly cursor: string };
}

interface QueuedControlItem {
  readonly kind: "control";
  readonly sourceId: string;
  readonly isLive: true;
  readonly run: () => Promise<void>;
  readonly resolve?: () => void;
  readonly reject?: (err: unknown) => void;
}

type QueuedItem = QueuedEventItem | QueuedControlItem;

interface MutableSourceState {
  id: string;
  phase: IngestSourceStatus["phase"];
  backfilled: number;
  lastEventAt: number | null;
  lastError: string | null;
}

interface MutableNamespaceStats {
  name: string;
  documents: number;
  bytes: number;
  keywordOnly: boolean;
}

function docPriority(meta: Record<string, unknown> | undefined): number {
  const raw = meta?.priority;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

function estimateEventBytes(
  event: IngestUpsert,
  embedDim: number,
  chunkOptions?: { readonly size?: number; readonly overlap?: number },
): number {
  const base =
    Buffer.byteLength(event.text, "utf8") +
    (event.title ? Buffer.byteLength(event.title, "utf8") : 0) +
    Buffer.byteLength(JSON.stringify(event.metadata), "utf8");
  if (embedDim <= 0) return base;
  const chunkCount = chunkText(event.text, chunkOptions).length;
  return base + chunkCount * embedDim * 4;
}

export function createIngestor(options: IngestorOptions): Ingestor {
  const store = options.store;
  const route = options.route ?? defaultRoute;
  const steps = options.steps ?? [];
  const log = options.logger ?? defaultLogger;
  const maxEvents = Math.max(
    1,
    Math.floor(options.batch?.maxEvents ?? DEFAULT_MAX_EVENTS),
  );
  const maxWaitMs = Math.max(
    0,
    Math.floor(options.batch?.maxWaitMs ?? DEFAULT_MAX_WAIT_MS),
  );
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? defaultSleep;

  const sourceMap = new Map<string, IngestSource>();
  const sourceStates = new Map<string, MutableSourceState>();
  const knowledgeCache = new Map<string, Knowledge>();
  const nsStats = new Map<string, MutableNamespaceStats>();
  const lastLoggedPhase = new Map<string, string>();
  const reembedRunning = new Set<string>();

  for (const source of options.sources) {
    if (sourceMap.has(source.id)) {
      throw new Error(`Duplicate ingest source id: "${source.id}"`);
    }
    sourceMap.set(source.id, source);
    sourceStates.set(source.id, {
      id: source.id,
      phase: "idle",
      backfilled: 0,
      lastEventAt: null,
      lastError: null,
    });
  }

  let abortController = new AbortController();
  let started = false;
  let stopping = false;
  const unsubscribers: Array<() => void> = [];
  const pollTimers: Array<ReturnType<typeof setInterval>> = [];
  const backfillTasks = new Map<string, Promise<void>>();
  const pendingBackfillCursors = new Map<string, string>();

  const liveQueue: QueuedItem[] = [];
  const backfillQueue: QueuedItem[] = [];
  const splitQueue: QueuedEventItem[][] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let activeDrain: Promise<void> | null = null;
  let failedBatch: QueuedItem[] | null = null;
  let retryAttempt = 0;
  let namespaceListLoaded = false;

  function setSourcePhase(
    sourceId: string,
    phase: IngestSourceStatus["phase"],
    errorMsg?: string | null,
  ): void {
    const st = sourceStates.get(sourceId);
    if (!st) return;
    st.phase = phase;
    if (errorMsg !== undefined) {
      st.lastError = errorMsg;
    }
    const sig = `${phase}:${errorMsg ?? ""}`;
    if (lastLoggedPhase.get(sourceId) !== sig) {
      lastLoggedPhase.set(sourceId, sig);
      if (phase === "error") {
        log.error(`source=${sourceId} phase=${phase} error=${errorMsg ?? "unknown"}`);
      } else {
        log.info(`source=${sourceId} phase=${phase}`);
      }
    }
  }

  function reportError(
    error: unknown,
    sourceId: string,
    phase: "backfill" | "watch" | "poll" | "write",
  ): void {
    const message = error instanceof Error ? error.message : String(error);
    const st = sourceStates.get(sourceId);
    if (st) {
      st.lastError = message;
    }
    options.onError?.(error, { source: sourceId, phase });
  }

  async function persistNamespaceList(): Promise<void> {
    if (!store.meta) return;
    await store.meta.set(NAMESPACES_META_KEY, JSON.stringify([...nsStats.keys()]));
  }

  async function refreshNamespaceStats(ns: string): Promise<void> {
    const kb = getKnowledge(ns);
    const [documents, bytes, keywordOnly] = await Promise.all([
      kb.count(),
      kb.bytes(),
      kb.isKeywordOnly(),
    ]);
    nsStats.set(ns, { name: ns, documents, bytes, keywordOnly });
  }

  async function ensureNamespacesLoaded(): Promise<void> {
    if (namespaceListLoaded) return;
    namespaceListLoaded = true;
    if (!store.meta) return;
    const raw = await store.meta.get(NAMESPACES_META_KEY);
    if (!raw) return;
    try {
      const list = JSON.parse(raw) as string[];
      for (const ns of list) {
        if (typeof ns === "string" && ns.trim()) {
          await refreshNamespaceStats(ns);
        }
      }
    } catch {
      // ignore corrupt meta
    }
  }

  function scheduleBackgroundReembed(ns: string): void {
    if (reembedRunning.has(ns)) return;
    reembedRunning.add(ns);
    const kb = getKnowledge(ns);
    void kb
      .reembed()
      .then(() => refreshNamespaceStats(ns))
      .catch((error) => reportError(error, ns, "write"))
      .finally(() => {
        reembedRunning.delete(ns);
      });
  }

  function getKnowledge(namespace: string): Knowledge {
    let kb = knowledgeCache.get(namespace);
    if (!kb) {
      kb = createKnowledge({
        ...options.knowledge,
        store,
        namespace,
        onEmbeddingRecovered: () => {
          options.knowledge?.onEmbeddingRecovered?.();
          scheduleBackgroundReembed(namespace);
        },
      });
      knowledgeCache.set(namespace, kb);
      if (!nsStats.has(namespace)) {
        nsStats.set(namespace, {
          name: namespace,
          documents: 0,
          bytes: 0,
          keywordOnly: false,
        });
        void persistNamespaceList();
      }
    }
    return kb;
  }

  function normalizeEvent(sourceId: string, event: IngestEvent): IngestEvent {
    if (event.op === "delete") {
      return {
        ...event,
        metadata: {
          ...(event.metadata ?? {}),
          source: event.metadata?.source ?? sourceId,
        },
      };
    }
    return {
      ...event,
      metadata: {
        ...event.metadata,
        source: event.metadata.source || sourceId,
      },
    };
  }

  function pendingCount(): number {
    return (
      liveQueue.length +
      backfillQueue.length +
      splitQueue.reduce((sum, b) => sum + b.length, 0) +
      (failedBatch?.length ?? 0)
    );
  }

  function scheduleFlush(immediate = false): void {
    if (immediate) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!retryTimer) {
        void drain();
      }
      return;
    }
    if (pendingCount() >= maxEvents) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!retryTimer) {
        void drain();
      }
      return;
    }
    if (!flushTimer && !retryTimer) {
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void drain();
      }, maxWaitMs);
    }
  }

  function enqueueControl<T>(
    sourceId: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let resultValue!: T;
      liveQueue.push({
        kind: "control",
        sourceId,
        isLive: true,
        run: async () => {
          resultValue = await fn();
        },
        resolve: () => resolve(resultValue),
        reject,
      });
      scheduleFlush(true);
    });
  }

  function enqueue(item: QueuedEventItem): void {
    if (item.isLive) {
      liveQueue.push(item);
    } else {
      backfillQueue.push(item);
    }
    const st = sourceStates.get(item.sourceId);
    if (st) {
      st.lastEventAt = now();
    }
    scheduleFlush(false);
  }

  function takeNextBatch(): QueuedItem[] {
    if (failedBatch && failedBatch.length > 0) {
      const batch = failedBatch;
      failedBatch = null;
      return batch;
    }
    if (splitQueue.length > 0) {
      return splitQueue.shift()!;
    }
    if (liveQueue.length > 0 && liveQueue[0].kind === "control") {
      return [liveQueue.shift()!];
    }
    const batch: QueuedItem[] = [];
    while (batch.length < maxEvents && liveQueue.length > 0) {
      if (liveQueue[0].kind === "control") break;
      batch.push(liveQueue.shift()!);
    }
    if (liveQueue.length > 0 && liveQueue[0].kind === "control") {
      return batch;
    }
    while (batch.length < maxEvents && backfillQueue.length > 0) {
      batch.push(backfillQueue.shift()!);
    }
    return batch;
  }

  async function saveLoc(docId: string, namespace: string | null): Promise<void> {
    if (!store.meta) return;
    const key = `${LOC_PREFIX}${docId}`;
    if (namespace === null) {
      if (typeof store.meta.delete === "function") {
        await store.meta.delete(key);
      } else {
        await store.meta.set(key, "");
      }
    } else {
      await store.meta.set(key, namespace);
    }
  }

  async function lookupLoc(docId: string): Promise<string | null> {
    if (!store.meta) return null;
    const ns = await store.meta.get(`${LOC_PREFIX}${docId}`);
    return ns && ns.length > 0 ? ns : null;
  }

  async function estimateEmbedDimForNamespace(ns: string): Promise<number> {
    if (options.knowledge?.embeddings === false) return 0;
    const kb = getKnowledge(ns);
    if (await kb.isKeywordOnly()) return 0;
    if (store.meta) {
      const raw = await store.meta.get(`${EMBED_DIM_META_PREFIX}${ns}`);
      const parsed = raw ? Number.parseInt(raw, 10) : NaN;
      if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    return options.knowledge?.embedFn ? DEFAULT_ESTIMATED_EMBED_DIM : 0;
  }

  async function evictForSpace(
    kb: Knowledge,
    neededBytes: number,
    incomingPriority: number,
  ): Promise<boolean> {
    const maxBytes = options.knowledge?.maxBytes ?? 50 * 1024 * 1024;
    const targetBytes = Math.max(
      0,
      maxBytes - Math.ceil(neededBytes * EVICTION_HEADROOM_RATIO),
    );
    const currentBytes = await kb.bytes();
    if (currentBytes <= targetBytes) {
      return true;
    }

    const candidates = await kb.listForEviction(200);
    let evicted = 0;
    for (const doc of candidates) {
      const p = docPriority(doc.metadata);
      if (p > incomingPriority) {
        break;
      }
      await kb.remove(doc.id);
      await saveLoc(doc.id, null);
      evicted++;
      if ((await kb.bytes()) <= targetBytes) {
        return true;
      }
    }
    return evicted > 0 && (await kb.bytes()) <= maxBytes - neededBytes;
  }

  async function applyBatch(batch: readonly QueuedEventItem[]): Promise<void> {
    // Deduplicate per (sourceId, event.id) — last event wins.
    const deduped = new Map<string, { sourceId: string; event: IngestEvent }>();
    const cursorUpdates = new Map<string, string>();
    for (const item of batch) {
      const key = `${item.sourceId}:${item.event.id}`;
      deduped.delete(key);
      deduped.set(key, { sourceId: item.sourceId, event: item.event });
      if (item.cursorAfter) {
        cursorUpdates.set(item.cursorAfter.sourceId, item.cursorAfter.cursor);
      }
    }

    // Group events by sourceId before running steps so source-scoped step state stays coherent.
    const bySource = new Map<string, IngestEvent[]>();
    for (const { sourceId, event } of deduped.values()) {
      const list = bySource.get(sourceId) ?? [];
      list.push(event);
      bySource.set(sourceId, list);
    }

    const stepCtx = {
      ...(options.client ? { ai: options.client } : {}),
      store,
      ...(options.budget ? { budget: options.budget } : {}),
      log,
    };

    const touchedNamespaces = new Set<string>();
    const upsertsByNs = new Map<
      string,
      Array<{ docId: string; sourceId: string; event: IngestUpsert }>
    >();
    const deletes: Array<{ docId: string; sourceId: string; event: IngestDelete }> = [];

    for (const [sourceId, rawEvents] of bySource.entries()) {
      let current: readonly IngestEvent[] = rawEvents;
      for (const step of steps) {
        current = await step(current, stepCtx);
        if (current.length === 0) break;
      }

      for (const ev of current) {
        const docId = `${sourceId}:${ev.id}`;
        if (ev.op === "delete") {
          deletes.push({ docId, sourceId, event: ev });
        } else {
          const ns = route(ev);
          if (!ns) continue;
          const list = upsertsByNs.get(ns) ?? [];
          list.push({ docId, sourceId, event: ev });
          upsertsByNs.set(ns, list);
        }
      }
    }

    // Process deletes first so freed space is available for upserts.
    for (const del of deletes) {
      const prevNs = await lookupLoc(del.docId);
      const routedNs =
        del.event.metadata && Object.keys(del.event.metadata).length > 0
          ? route(del.event)
          : null;
      const targetNamespaces = new Set<string>();
      if (prevNs) targetNamespaces.add(prevNs);
      if (routedNs && del.event.metadata?.guildId !== undefined) {
        targetNamespaces.add(routedNs);
      } else if (!prevNs && routedNs) {
        targetNamespaces.add(routedNs);
      }

      for (const ns of targetNamespaces) {
        const kb = getKnowledge(ns);
        await kb.remove(del.docId);
        touchedNamespaces.add(ns);
      }
      await saveLoc(del.docId, null);
    }

    // Process upserts per namespace using batched addMany.
    for (const [ns, items] of upsertsByNs.entries()) {
      const kb = getKnowledge(ns);
      const docsInput = items.map((it) => ({
        id: it.docId,
        ...(it.event.title !== undefined ? { title: it.event.title } : {}),
        text: it.event.text,
        source: it.event.metadata.source,
        metadata: it.event.metadata,
      }));

      try {
        await kb.addMany(docsInput);
        for (const it of items) {
          const prevNs = await lookupLoc(it.docId);
          await saveLoc(it.docId, ns);
          if (prevNs && prevNs !== ns) {
            const prevKb = getKnowledge(prevNs);
            await prevKb.remove(it.docId);
            touchedNamespaces.add(prevNs);
          }
        }
      } catch (error) {
        if (!isSizeLimitError(error)) {
          throw error;
        }
        const embedDim = await estimateEmbedDimForNamespace(ns);
        // Size cap hit: write item-by-item with priority-aware eviction.
        for (let i = 0; i < items.length; i++) {
          const it = items[i];
          const doc = docsInput[i];
          try {
            await kb.add(doc);
            const prevNs = await lookupLoc(it.docId);
            await saveLoc(it.docId, ns);
            if (prevNs && prevNs !== ns) {
              await getKnowledge(prevNs).remove(it.docId);
              touchedNamespaces.add(prevNs);
            }
          } catch (itemError) {
            if (!isSizeLimitError(itemError)) {
              throw itemError;
            }
            const incomingPriority = docPriority(it.event.metadata);
            const needed = estimateEventBytes(
              it.event,
              embedDim,
              options.knowledge?.chunk,
            );
            const freed = await evictForSpace(kb, needed, incomingPriority);
            if (!freed) {
              reportError(itemError, it.sourceId, "write");
              continue;
            }
            try {
              await kb.add(doc);
              const prevNs = await lookupLoc(it.docId);
              await saveLoc(it.docId, ns);
              if (prevNs && prevNs !== ns) {
                await getKnowledge(prevNs).remove(it.docId);
                touchedNamespaces.add(prevNs);
              }
            } catch (retryError) {
              if (!isSizeLimitError(retryError)) {
                throw retryError;
              }
              reportError(retryError, it.sourceId, "write");
            }
          }
        }
      }
      touchedNamespaces.add(ns);
    }

    // Refresh synchronous status cache for touched namespaces.
    for (const ns of touchedNamespaces) {
      await refreshNamespaceStats(ns);
    }

    // Save cursors ONLY after the batch has been fully written.
    for (const [sourceId, cursor] of cursorUpdates.entries()) {
      if (store.meta) {
        await store.meta.set(`${CURSOR_PREFIX}${sourceId}`, cursor);
      }
      pendingBackfillCursors.delete(sourceId);
    }
  }

  async function drain(): Promise<void> {
    if (activeDrain) {
      return activeDrain;
    }
    activeDrain = (async () => {
      try {
        while (true) {
          if (retryTimer) break;
          const batch = takeNextBatch();
          if (batch.length === 0) break;
          if (batch.length === 1 && batch[0].kind === "control") {
            const ctrl = batch[0];
            try {
              await ctrl.run();
              retryAttempt = 0;
              ctrl.resolve?.();
            } catch (error) {
              reportError(error, ctrl.sourceId, "write");
              ctrl.reject?.(error);
            }
            continue;
          }
          const eventBatch = batch as QueuedEventItem[];
          try {
            await applyBatch(eventBatch);
            retryAttempt = 0;
            for (const item of eventBatch) {
              item.resolve?.();
            }
          } catch (error) {
            const firstSource = eventBatch[0]?.sourceId ?? "unknown";
            reportError(error, firstSource, "write");
            if (stopping) {
              for (const item of eventBatch) {
                item.reject?.(error);
              }
              break;
            }
            if (retryAttempt >= MAX_BATCH_RETRIES) {
              retryAttempt = 0;
              if (eventBatch.length > 1) {
                // Keep split halves separate in splitQueue so takeNextBatch never re-merges them.
                const mid = Math.ceil(eventBatch.length / 2);
                splitQueue.unshift(
                  eventBatch.slice(0, mid),
                  eventBatch.slice(mid),
                );
                continue;
              }
              // Single poisoned item: drop and continue.
              eventBatch[0].reject?.(error);
              continue;
            }
            failedBatch = eventBatch;
            const delay =
              RETRY_DELAYS_MS[
                Math.min(retryAttempt, RETRY_DELAYS_MS.length - 1)
              ];
            retryAttempt++;
            retryTimer = setTimeout(() => {
              retryTimer = null;
              void drain();
            }, delay);
            break;
          }
        }
      } finally {
        activeDrain = null;
      }
    })();
    return activeDrain;
  }

  function makeSourceContext(sourceId: string): SourceContext {
    return {
      signal: abortController.signal,
      log,
      backoff: (retryAfterMs: number) =>
        sleep(Math.max(0, retryAfterMs), abortController.signal),
      removeWhere: (filter) =>
        enqueueControl(sourceId, () => removeWhereInternal(filter, sourceId)),
      reroute: (filter, update) =>
        enqueueControl(sourceId, () => rerouteInternal(filter, update, sourceId)),
      getMeta: async (key: string) =>
        store.meta ? store.meta.get(`${SRC_META_PREFIX}${sourceId}:${key}`) : null,
      setMeta: async (key: string, value: string | null) => {
        if (!store.meta) return;
        const fullKey = `${SRC_META_PREFIX}${sourceId}:${key}`;
        if (value === null) {
          if (typeof store.meta.delete === "function") {
            await store.meta.delete(fullKey);
          } else {
            await store.meta.set(fullKey, "");
          }
        } else {
          await store.meta.set(fullKey, value);
        }
      },
    };
  }

  async function removeWhereInternal(
    filter: Record<string, unknown>,
    sourceId?: string,
  ): Promise<number> {
    await ensureNamespacesLoaded();
    let totalRemoved = 0;
    const namespaces = [...nsStats.keys()];
    for (const ns of namespaces) {
      const kb = getKnowledge(ns);
      const removedIds = await kb.removeWhere(filter);
      if (removedIds.length > 0) {
        totalRemoved += removedIds.length;
        for (const docId of removedIds) {
          await saveLoc(docId, null);
        }
        await refreshNamespaceStats(ns);
      }
    }
    const channelId =
      typeof filter.channelId === "string" ? filter.channelId : undefined;
    if (channelId) {
      const targetSources = sourceId ? [sourceId] : [...sourceMap.keys()];
      for (const sid of targetSources) {
        await cleanupGroupIndexes(store, sid, channelId);
      }
    }
    return totalRemoved;
  }

  async function rerouteInternal(
    filter: Record<string, unknown>,
    update: { readonly visibility: string; readonly [key: string]: unknown },
    _sourceId?: string,
  ): Promise<number> {
    await ensureNamespacesLoaded();
    const entries = Object.entries(filter);
    if (entries.length === 0) return 0;
    let moved = 0;
    const namespaces = [...nsStats.keys()];

    for (const oldNs of namespaces) {
      const oldKb = getKnowledge(oldNs);
      const docs = await oldKb.list();
      const matched = docs.filter(
        (d) =>
          d.metadata !== undefined &&
          entries.every(([k, v]) => d.metadata![k] === v),
      );
      if (matched.length === 0) continue;

      const docsStore = store.docs;
      const canMoveDirectly = typeof docsStore?.moveDocument === "function";
      let fallbackChunks: Map<string, string[]> | null = null;
      if (!canMoveDirectly && docsStore) {
        const allChunks = await docsStore.listChunks(oldNs);
        fallbackChunks = new Map<string, string[]>();
        for (const ch of allChunks) {
          const list = fallbackChunks.get(ch.docId) ?? [];
          list.push(ch.text);
          fallbackChunks.set(ch.docId, list);
        }
      }

      for (const doc of matched) {
        const nextMeta = {
          source: String(doc.metadata?.source ?? doc.source ?? "unknown"),
          timestamp:
            typeof doc.metadata?.timestamp === "number"
              ? doc.metadata.timestamp
              : doc.createdAt,
          ...(doc.metadata ?? {}),
          ...update,
        };
        const fakeUpsert: IngestUpsert = {
          op: "upsert",
          id: doc.id,
          text: "",
          metadata: nextMeta,
        };
        const newNs = route(fakeUpsert);
        if (!newNs || newNs === oldNs) continue;

        if (canMoveDirectly && docsStore?.moveDocument) {
          // Move chunks, FTS entries, and embedding blobs directly (no overlap duplication or re-embedding).
          await docsStore.moveDocument(oldNs, newNs, doc.id, nextMeta);
          invalidateKnowledgeVectorCache(docsStore, oldNs);
          invalidateKnowledgeVectorCache(docsStore, newNs);
          await saveLoc(doc.id, newNs);
        } else {
          const reconstructedText = (fallbackChunks?.get(doc.id) ?? []).join("\n\n");
          const newKb = getKnowledge(newNs);
          // Crash-safe order: upsert new -> update loc -> remove old.
          await newKb.add({
            id: doc.id,
            ...(doc.title !== undefined ? { title: doc.title } : {}),
            text: reconstructedText,
            source: doc.source,
            metadata: nextMeta,
          });
          await saveLoc(doc.id, newNs);
          await oldKb.remove(doc.id);
        }
        getKnowledge(newNs);
        await refreshNamespaceStats(newNs);
        moved++;
      }
      await refreshNamespaceStats(oldNs);
    }

    return moved;
  }

  async function runBackfill(
    source: IngestSource,
    fromScratch = false,
  ): Promise<void> {
    if (!source.backfill) return;
    if (fromScratch && store.meta) {
      await store.meta.set(`${CURSOR_PREFIX}${source.id}`, "");
    }
    const rawCursor = store.meta
      ? await store.meta.get(`${CURSOR_PREFIX}${source.id}`)
      : null;
    const startCursor = rawCursor && rawCursor.length > 0 ? rawCursor : null;
    const ctx = makeSourceContext(source.id);

    setSourcePhase(source.id, "backfilling", null);
    try {
      for await (const page of source.backfill(ctx, startCursor)) {
        if (abortController.signal.aborted) break;
        const events = page.events;
        const st = sourceStates.get(source.id);
        if (events.length === 0) {
          if (store.meta && page.cursor) {
            await store.meta.set(`${CURSOR_PREFIX}${source.id}`, page.cursor);
          }
          continue;
        }
        // Queue page events and await full write before advancing cursor.
        const pagePromises: Promise<void>[] = [];
        for (let i = 0; i < events.length; i++) {
          const isLast = i === events.length - 1;
          pagePromises.push(
            new Promise<void>((resolve, reject) => {
              enqueue({
                sourceId: source.id,
                event: normalizeEvent(source.id, events[i]),
                isLive: false,
                resolve,
                reject,
                ...(isLast && page.cursor
                  ? {
                      cursorAfter: {
                        sourceId: source.id,
                        cursor: page.cursor,
                      },
                    }
                  : {}),
              });
            }),
          );
        }
        scheduleFlush(true);
        await Promise.all(pagePromises);
        if (st) {
          st.backfilled += events.length;
        }
      }
      if (!abortController.signal.aborted) {
        setSourcePhase(
          source.id,
          source.watch || source.poll ? "watching" : "idle",
        );
      }
    } catch (error) {
      if (abortController.signal.aborted) return;
      const msg = error instanceof Error ? error.message : String(error);
      setSourcePhase(source.id, "error", msg);
      reportError(error, source.id, "backfill");
    }
  }

  async function runPoll(source: IngestSource): Promise<void> {
    if (!source.poll) return;
    const ctx = makeSourceContext(source.id);
    try {
      const upserts = await source.poll.run(ctx);
      if (abortController.signal.aborted) return;
      const currentIds = new Set(upserts.map((u) => u.id));
      const pollKey = `${POLL_IDS_PREFIX}${source.id}`;
      let prevIds: string[] = [];
      if (store.meta) {
        const raw = await store.meta.get(pollKey);
        if (raw) {
          try {
            prevIds = JSON.parse(raw) as string[];
          } catch {
            prevIds = [];
          }
        }
      }

      const promises: Promise<void>[] = [];
      for (const oldId of prevIds) {
        if (!currentIds.has(oldId)) {
          promises.push(
            new Promise<void>((resolve, reject) => {
              enqueue({
                sourceId: source.id,
                event: {
                  op: "delete",
                  id: oldId,
                  metadata: { source: source.id },
                },
                isLive: false,
                resolve,
                reject,
              });
            }),
          );
        }
      }
      for (const upsert of upserts) {
        promises.push(
          new Promise<void>((resolve, reject) => {
            enqueue({
              sourceId: source.id,
              event: normalizeEvent(source.id, upsert),
              isLive: false,
              resolve,
              reject,
            });
          }),
        );
      }
      if (promises.length > 0) {
        scheduleFlush(true);
        await Promise.all(promises);
      }
      if (store.meta) {
        await store.meta.set(pollKey, JSON.stringify([...currentIds]));
      }
      setSourcePhase(source.id, "watching", null);
    } catch (error) {
      if (abortController.signal.aborted) return;
      const msg = error instanceof Error ? error.message : String(error);
      setSourcePhase(source.id, "error", msg);
      reportError(error, source.id, "poll");
    }
  }

  return {
    async start(): Promise<void> {
      if (started) return;
      started = true;
      stopping = false;
      abortController = new AbortController();
      await ensureNamespacesLoaded();

      for (const source of options.sources) {
        const ctx = makeSourceContext(source.id);

        if (source.watch) {
          try {
            const unsub = source.watch(ctx, (event) => {
              enqueue({
                sourceId: source.id,
                event: normalizeEvent(source.id, event),
                isLive: true,
              });
            });
            unsubscribers.push(unsub);
            setSourcePhase(source.id, "watching", null);
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            setSourcePhase(source.id, "error", msg);
            reportError(error, source.id, "watch");
          }
        }

        if (source.backfill) {
          const task = runBackfill(source, false).finally(() => {
            backfillTasks.delete(source.id);
          });
          backfillTasks.set(source.id, task);
        }

        if (source.poll) {
          const intervalMs = Math.max(100, parseDurationMs(source.poll.every));
          void runPoll(source);
          const timer = setInterval(() => {
            void runPoll(source);
          }, intervalMs);
          timer.unref?.();
          pollTimers.push(timer);
        }
      }
    },

    async stop(): Promise<void> {
      if (!started) return;
      stopping = true;
      started = false;
      abortController.abort();

      for (const timer of pollTimers) {
        clearInterval(timer);
      }
      pollTimers.length = 0;

      while (unsubscribers.length > 0) {
        const unsub = unsubscribers.pop()!;
        try {
          unsub();
        } catch {
          // ignore unsubscribe errors on shutdown
        }
      }

      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }

      await Promise.allSettled([...backfillTasks.values()]);
      if (pendingCount() > 0) {
        await drain();
      }
      if (activeDrain) {
        await activeDrain;
      }
    },

    async push(
      sourceId: string,
      events: IngestEvent | readonly IngestEvent[],
    ): Promise<void> {
      const list = Array.isArray(events) ? events : [events];
      if (list.length === 0) return;
      const promises = list.map(
        (ev) =>
          new Promise<void>((resolve, reject) => {
            enqueue({
              sourceId,
              event: normalizeEvent(sourceId, ev),
              isLive: true,
              resolve,
              reject,
            });
          }),
      );
      scheduleFlush(true);
      await Promise.all(promises);
    },

    async resync(
      sourceId: string,
      opts?: { fromScratch?: boolean },
    ): Promise<void> {
      const source = sourceMap.get(sourceId);
      if (!source) {
        throw new Error(`Unknown ingest source: "${sourceId}"`);
      }
      if (opts?.fromScratch && store.meta) {
        await store.meta.set(`${CURSOR_PREFIX}${sourceId}`, "");
      }
      if (source.backfill) {
        await runBackfill(source, opts?.fromScratch === true);
      } else if (source.poll) {
        await runPoll(source);
      }
    },

    async reembed(
      namespace?: string,
      opts?: { readonly force?: boolean },
    ): Promise<{ chunks: number }> {
      await ensureNamespacesLoaded();
      const targets = namespace ? [namespace] : [...nsStats.keys()];
      let total = 0;
      for (const ns of targets) {
        const kb = getKnowledge(ns);
        const res = await kb.reembed(opts);
        total += res.chunks;
        await refreshNamespaceStats(ns);
      }
      return { chunks: total };
    },

    removeWhere(filter: Record<string, unknown>): Promise<number> {
      return enqueueControl("ingestor", () => removeWhereInternal(filter));
    },

    reroute(
      filter: Record<string, unknown>,
      update: { readonly visibility: string; readonly [key: string]: unknown },
    ): Promise<number> {
      return enqueueControl("ingestor", () => rerouteInternal(filter, update));
    },

    knowledge(namespace: string): Knowledge {
      return getKnowledge(namespace);
    },

    status(): IngestStatus {
      const sources: IngestSourceStatus[] = [...sourceStates.values()].map(
        (s) => ({ ...s }),
      );
      const namespaces: IngestNamespaceStatus[] = [...nsStats.values()].map(
        (ns) => ({ ...ns }),
      );
      return {
        sources,
        namespaces,
        pending: pendingCount(),
      };
    },
  };
}
