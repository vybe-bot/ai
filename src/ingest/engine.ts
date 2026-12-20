import { AIRequestError } from "../errors.js";
import {
  chunkText,
  createKnowledge,
  invalidateKnowledgeVectorCache,
  type Knowledge,
} from "../knowledge.js";
import { cleanupGroupIndexes, updateGroupMetadata } from "./steps.js";
import type {
  Duration,
  IngestDelete,
  IngestEvent,
  IngestLogger,
  IngestMeta,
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
  readonly onCommit?: () => Promise<void> | void;
  readonly resolve?: () => void;
  readonly reject?: (err: unknown) => void;
  readonly pageState?: { dropped: boolean };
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
  const pollInFlight = new Map<string, Promise<void>>();
  const liveVersions = new Map<string, { op: "upsert" | "delete"; timestamp: number }>();
  const MAX_LIVE_VERSIONS = 10_000;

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

  function recordLiveVersion(sourceId: string, event: IngestEvent): void {
    const key = `${sourceId}:${event.id}`;
    const ts =
      typeof event.metadata?.timestamp === "number"
        ? event.metadata.timestamp
        : now();
    liveVersions.delete(key);
    liveVersions.set(key, { op: event.op, timestamp: ts });
    if (liveVersions.size > MAX_LIVE_VERSIONS) {
      const oldestKey = liveVersions.keys().next().value;
      if (oldestKey !== undefined) liveVersions.delete(oldestKey);
    }
  }

  function isStaleHistoryEvent(sourceId: string, event: IngestEvent): boolean {
    const live = liveVersions.get(`${sourceId}:${event.id}`);
    if (!live) return false;
    if (live.op === "delete") return true;
    const evTs =
      typeof event.metadata?.timestamp === "number"
        ? event.metadata.timestamp
        : 0;
    return live.timestamp >= evTs;
  }

  function enqueue(item: QueuedEventItem): void {
    if (item.isLive) {
      recordLiveVersion(item.sourceId, item.event);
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
    const requiredFree = Math.ceil(neededBytes * EVICTION_HEADROOM_RATIO);
    // Reject individually oversized documents without deleting any existing data.
    if (neededBytes > maxBytes || requiredFree > maxBytes) {
      return false;
    }
    const targetBytes = maxBytes - requiredFree;
    const currentBytes = await kb.bytes();
    if (currentBytes <= targetBytes) {
      return true;
    }

    const candidates = await kb.listForEviction(200);
    const eligible: Array<{ id: string; bytes: number }> = [];
    let reclaimable = 0;
    const docsStore = store.docs;
    for (const doc of candidates) {
      const p = docPriority(doc.metadata);
      if (p > incomingPriority) {
        break;
      }
      const docBytes = docsStore?.documentBytes
        ? await docsStore.documentBytes(kb.namespace, doc.id)
        : 0;
      eligible.push({ id: doc.id, bytes: docBytes });
      reclaimable += docBytes;
      if (docsStore?.documentBytes && currentBytes - reclaimable <= targetBytes) {
        break;
      }
    }

    // Verify eligible candidates can actually free enough space before deleting anything.
    if (
      eligible.length === 0 ||
      (docsStore?.documentBytes && currentBytes - reclaimable > maxBytes - neededBytes)
    ) {
      return false;
    }

    for (const item of eligible) {
      await kb.remove(item.id);
      await saveLoc(item.id, null);
      if ((await kb.bytes()) <= targetBytes) {
        return true;
      }
    }
    return (await kb.bytes()) <= maxBytes - neededBytes;
  }

  async function applyBatch(batch: readonly QueuedEventItem[]): Promise<void> {
    // Deduplicate per (sourceId, event.id) — live events always beat stale history snapshots; otherwise last wins.
    const deduped = new Map<string, QueuedEventItem>();
    for (const item of batch) {
      const key = `${item.sourceId}:${item.event.id}`;
      if (!item.isLive && isStaleHistoryEvent(item.sourceId, item.event)) {
        continue;
      }
      const prev = deduped.get(key);
      if (prev?.isLive && !item.isLive) {
        continue;
      }
      deduped.delete(key);
      deduped.set(key, item);
    }

    // Group events by sourceId before running steps so source-scoped step state stays coherent.
    const bySource = new Map<string, QueuedEventItem[]>();
    for (const item of deduped.values()) {
      const list = bySource.get(item.sourceId) ?? [];
      list.push(item);
      bySource.set(item.sourceId, list);
    }

    const commitHooks: Array<() => Promise<void>> = [];
    const stepCtx = {
      ...(options.client ? { ai: options.client } : {}),
      store,
      ...(options.budget ? { budget: options.budget } : {}),
      log,
      onCommit: commitHooks,
      hasStoredId: async (sourceId: string, eventId: string) => {
        if (await lookupLoc(`${sourceId}:${eventId}`)) return true;
        if (store.meta) {
          const grp = await store.meta.get(`ingest:grpmem:${sourceId}:${eventId}`);
          if (grp && grp.length > 0) return true;
        }
        return false;
      },
    };

    const touchedNamespaces = new Set<string>();
    const upsertsByNs = new Map<
      string,
      Array<{ docId: string; sourceId: string; event: IngestUpsert; item?: QueuedEventItem }>
    >();
    const deletes: Array<{ docId: string; sourceId: string; event: IngestDelete }> = [];

    for (const [sourceId, items] of bySource.entries()) {
      let current: readonly IngestEvent[] = items.map((i) => i.event);
      for (const step of steps) {
        current = await step(current, stepCtx);
        if (current.length === 0) break;
      }

      const itemById = new Map<string, QueuedEventItem>();
      for (const it of items) {
        itemById.set(it.event.id, it);
      }

      for (const ev of current) {
        const docId = `${sourceId}:${ev.id}`;
        if (ev.op === "delete") {
          deletes.push({ docId, sourceId, event: ev });
        } else {
          const ns = route(ev);
          if (!ns) continue;
          const list = upsertsByNs.get(ns) ?? [];
          list.push({ docId, sourceId, event: ev, item: itemById.get(ev.id) });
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

    // Helper: write cross-namespace upsert safely so old copy is retired BEFORE loc flips to new ns.
    async function finalizeUpsertLoc(docId: string, ns: string): Promise<void> {
      const prevNs = await lookupLoc(docId);
      if (prevNs && prevNs !== ns) {
        await getKnowledge(prevNs).remove(docId);
        touchedNamespaces.add(prevNs);
      }
      await saveLoc(docId, ns);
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
          await finalizeUpsertLoc(it.docId, ns);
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
            await finalizeUpsertLoc(it.docId, ns);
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
              if (it.item?.pageState) it.item.pageState.dropped = true;
              reportError(itemError, it.sourceId, "write");
              continue;
            }
            try {
              await kb.add(doc);
              await finalizeUpsertLoc(it.docId, ns);
            } catch (retryError) {
              if (!isSizeLimitError(retryError)) {
                throw retryError;
              }
              if (it.item?.pageState) it.item.pageState.dropped = true;
              reportError(retryError, it.sourceId, "write");
            }
          }
        }
      }
      touchedNamespaces.add(ns);
    }

    // Commit deferred step metadata updates (e.g. groupByThread deletes) ONLY after writes succeed.
    for (const hook of commitHooks) {
      await hook();
    }

    // Refresh synchronous status cache for touched namespaces.
    for (const ns of touchedNamespaces) {
      await refreshNamespaceStats(ns);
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
              if (!item.pageState?.dropped) {
                await item.onCommit?.();
              }
              item.resolve?.();
            }
          } catch (error) {
            const firstSource = eventBatch[0]?.sourceId ?? "unknown";
            reportError(error, firstSource, "write");
            if (stopping) {
              for (const item of eventBatch) {
                if (item.pageState) item.pageState.dropped = true;
                item.reject?.(error);
              }
              // Reject any remaining queued items on shutdown so backfillTasks never hang.
              const rejectAll = (items: QueuedItem[]) => {
                for (const it of items) {
                  if (it.kind !== "control" && it.pageState) it.pageState.dropped = true;
                  it.reject?.(error);
                }
                items.length = 0;
              };
              rejectAll(liveQueue);
              rejectAll(backfillQueue);
              while (splitQueue.length > 0) {
                rejectAll(splitQueue.shift()!);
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
              if (eventBatch[0].pageState) eventBatch[0].pageState.dropped = true;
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
    update:
      | { readonly visibility: string; readonly [key: string]: unknown }
      | ((doc: {
          readonly id: string;
          readonly metadata?: Record<string, unknown>;
        }) => { readonly visibility: string; readonly [key: string]: unknown } | null),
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
        const patch =
          typeof update === "function"
            ? update({ id: doc.id, metadata: doc.metadata })
            : update;
        if (!patch) continue;
        const nextMeta = {
          source: String(doc.metadata?.source ?? doc.source ?? "unknown"),
          timestamp:
            typeof doc.metadata?.timestamp === "number"
              ? doc.metadata.timestamp
              : doc.createdAt,
          ...(doc.metadata ?? {}),
          ...patch,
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
          // Crash-safe order: upsert new -> remove old -> update loc.
          await newKb.add({
            id: doc.id,
            ...(doc.title !== undefined ? { title: doc.title } : {}),
            text: reconstructedText,
            source: doc.source,
            metadata: nextMeta,
          });
          await oldKb.remove(doc.id);
          await saveLoc(doc.id, newNs);
        }
        // Keep groupByThread durable metadata in sync so a later member delete never reverts visibility.
        const colonIdx = doc.id.indexOf(":");
        if (colonIdx > 0) {
          const srcPrefix = doc.id.slice(0, colonIdx);
          const rawId = doc.id.slice(colonIdx + 1);
          if (rawId.startsWith("group:")) {
            await updateGroupMetadata(store, srcPrefix, rawId, patch);
          }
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
        // Queue entire page and save cursor ONLY after every event in the page commits without drops.
        const pageState = { dropped: false };
        const pagePromises: Promise<void>[] = [];
        for (const ev of events) {
          pagePromises.push(
            new Promise<void>((resolve, reject) => {
              enqueue({
                sourceId: source.id,
                event: normalizeEvent(source.id, ev),
                isLive: false,
                pageState,
                resolve,
                reject,
              });
            }),
          );
        }
        scheduleFlush(true);
        await Promise.all(pagePromises);
        if (!pageState.dropped && store.meta && page.cursor) {
          await store.meta.set(`${CURSOR_PREFIX}${source.id}`, page.cursor);
        }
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
    const existing = pollInFlight.get(source.id);
    if (existing) return existing;
    const promise = (async () => {
      const ctx = makeSourceContext(source.id);
      try {
        const upserts = await source.poll!.run(ctx);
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
    })();
    pollInFlight.set(source.id, promise);
    try {
      await promise;
    } finally {
      if (pollInFlight.get(source.id) === promise) {
        pollInFlight.delete(source.id);
      }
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
            const unsub = source.watch(ctx, (event, onCommit) => {
              enqueue({
                sourceId: source.id,
                event: normalizeEvent(source.id, event),
                isLive: true,
                onCommit,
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

      // Drain pending/retried items BEFORE awaiting backfillTasks so page promises never deadlock.
      if (pendingCount() > 0) {
        await drain();
      }
      if (activeDrain) {
        await activeDrain;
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
        const prev = pollInFlight.get(source.id);
        if (prev) await prev;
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
      update:
        | { readonly visibility: string; readonly [key: string]: unknown }
        | ((doc: {
            readonly id: string;
            readonly metadata?: Record<string, unknown>;
          }) => { readonly visibility: string; readonly [key: string]: unknown } | null),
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
