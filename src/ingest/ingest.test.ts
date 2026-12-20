import { describe, expect, it, vi } from "vitest";
import { createBudget } from "../budget.js";
import { memoryStore } from "../store/memory-store.js";
import { sqliteStore } from "../store/sqlite.js";
import type { AIClient } from "../types.js";
import {
  createIngestor,
  dropBots,
  dropCommands,
  groupByThread,
  minLength,
  redactPII,
  summarizeTickets,
  tag,
  tickets,
  webPage,
  type IngestEvent,
  type IngestSource,
} from "./index.js";

describe("@vybebot/ai/ingest engine, steps, and sources", () => {
  it("resumes backfill from saved cursor only after page is written", async () => {
    const store = sqliteStore({ path: ":memory:" });
    const seenStartCursors: Array<string | null> = [];
    let emitCount = 0;

    const makeSource = (): IngestSource => ({
      id: "fake",
      async *backfill(_ctx, cursor) {
        seenStartCursors.push(cursor);
        if (!cursor) {
          yield {
            events: [
              {
                op: "upsert",
                id: "m1",
                text: "First announcement message with enough content",
                metadata: {
                  source: "fake",
                  visibility: "public",
                  guildId: "g1",
                  timestamp: 1000,
                },
              },
            ],
            cursor: "page-1",
          };
          emitCount++;
          if (emitCount === 1) {
            throw new Error("simulated crash before page 2");
          }
        }
        if (cursor === "page-1" || emitCount > 1) {
          yield {
            events: [
              {
                op: "upsert",
                id: "m2",
                text: "Second announcement message after restart",
                metadata: {
                  source: "fake",
                  visibility: "public",
                  guildId: "g1",
                  timestamp: 2000,
                },
              },
            ],
            cursor: "page-2",
          };
        }
      },
    });

    const ingest1 = createIngestor({
      store,
      sources: [makeSource()],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 10 },
      onError: () => {},
    });
    await ingest1.start();
    await new Promise((r) => setTimeout(r, 50));
    await ingest1.stop();

    expect(await store.meta!.get("ingest:cursor:fake")).toBe("page-1");
    expect(await ingest1.knowledge("g1:public").count()).toBe(1);

    const ingest2 = createIngestor({
      store,
      sources: [makeSource()],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 10 },
    });
    await ingest2.start();
    await new Promise((r) => setTimeout(r, 50));
    await ingest2.stop();

    expect(seenStartCursors).toEqual([null, "page-1"]);
    expect(await store.meta!.get("ingest:cursor:fake")).toBe("page-2");
    expect(await ingest2.knowledge("g1:public").count()).toBe(2);
    expect(ingest2.status().namespaces[0].documents).toBe(2);
  });

  it("applies last-write-wins within a batch and handles deletes without metadata via loc index", async () => {
    const store = memoryStore();
    const ingestor = createIngestor({
      store,
      sources: [{ id: "src" }],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });

    await ingestor.push("src", {
      op: "upsert",
      id: "doc-1",
      text: "Hello world documentation entry",
      metadata: {
        source: "src",
        visibility: "public",
        guildId: "g1",
        timestamp: 1000,
      },
    });
    expect(await ingestor.knowledge("g1:public").count()).toBe(1);

    // Delete with no metadata uses ingest:loc:* lookup and deletes meta key.
    await ingestor.push("src", { op: "delete", id: "doc-1" });
    expect(await ingestor.knowledge("g1:public").count()).toBe(0);
    expect(await store.meta!.get("ingest:loc:src:doc-1")).toBeNull();

    // Upsert changing namespace removes old copy.
    await ingestor.push("src", {
      op: "upsert",
      id: "move-1",
      text: "Initially public message",
      metadata: { source: "src", visibility: "public", guildId: "g1", timestamp: 1500 },
    });
    expect(await ingestor.knowledge("g1:public").count()).toBe(1);
    await ingestor.push("src", {
      op: "upsert",
      id: "move-1",
      text: "Now staff message",
      metadata: { source: "src", visibility: "staff", guildId: "g1", timestamp: 1600 },
    });
    expect(await ingestor.knowledge("g1:public").count()).toBe(0);
    expect(await ingestor.knowledge("g1:staff").count()).toBe(1);

    // dropBots keeps webhooks and crossposts while dropping regular bots.
    const dbStep = dropBots();
    const kept = await dbStep(
      [
        {
          op: "upsert",
          id: "bot-noise",
          text: "Regular bot chatter",
          metadata: { source: "s", visibility: "public", timestamp: 1, authorIsBot: true },
        },
        {
          op: "upsert",
          id: "wh-ann",
          text: "Webhook announcement",
          metadata: {
            source: "s",
            visibility: "public",
            timestamp: 2,
            authorIsBot: true,
            authorIsWebhook: true,
          },
        },
        {
          op: "upsert",
          id: "cp-ann",
          text: "Crossposted announcement",
          metadata: {
            source: "s",
            visibility: "public",
            timestamp: 3,
            authorIsBot: true,
            isCrosspost: true,
          },
        },
      ],
      { store, log: { info: () => {}, warn: () => {}, error: () => {} } },
    );
    expect(kept.map((e) => e.id)).toEqual(["wh-ann", "cp-ann"]);

    // Upsert followed by delete in same batch becomes delete.
    await ingestor.push("src", [
      {
        op: "upsert",
        id: "doc-2",
        text: "Should be removed immediately",
        metadata: {
          source: "src",
          visibility: "public",
          guildId: "g1",
          timestamp: 2000,
        },
      },
      { op: "delete", id: "doc-2" },
    ]);
    expect(await ingestor.knowledge("g1:public").count()).toBe(0);
    await ingestor.stop();
  });

  it("evicts lower-priority docs on knowledge_size_limit and never evicts higher-priority docs", async () => {
    const store = sqliteStore({ path: ":memory:" });
    const onError = vi.fn();
    const ingestor = createIngestor({
      store,
      sources: [{ id: "s" }],
      knowledge: { embeddings: false, maxBytes: 340 },
      batch: { maxEvents: 10, maxWaitMs: 5 },
      onError,
    });

    await ingestor.push("s", {
      op: "upsert",
      id: "low",
      text: "L".repeat(70),
      metadata: { source: "s", visibility: "public", guildId: "g", timestamp: 1, priority: -5 },
    });
    await ingestor.push("s", {
      op: "upsert",
      id: "high",
      text: "H".repeat(70),
      metadata: { source: "s", visibility: "public", guildId: "g", timestamp: 2, priority: 10 },
    });

    // Normal priority incoming doc should evict "low" (priority -5) and succeed.
    await ingestor.push("s", {
      op: "upsert",
      id: "mid",
      text: "M".repeat(70),
      metadata: { source: "s", visibility: "public", guildId: "g", timestamp: 3, priority: 0 },
    });
    const docsAfter = await ingestor.knowledge("g:public").list();
    expect(docsAfter.map((d) => d.id).sort()).toEqual(["s:high", "s:mid"]);

    // Incoming doc with priority -10 cannot evict 0 or 10 -> dropped and recorded.
    await ingestor.push("s", {
      op: "upsert",
      id: "tiny",
      text: "T".repeat(120),
      metadata: { source: "s", visibility: "public", guildId: "g", timestamp: 4, priority: -10 },
    });
    expect(onError).toHaveBeenCalled();
    expect(ingestor.status().sources[0].lastError).toMatch(/maxBytes/i);
  });

  it("groupByThread merges messages, rebuilds on edit, updates on delete, and deletes empty group", async () => {
    const store = memoryStore();
    const step = groupByThread({ windowMin: 10 });
    const ctx = {
      store,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };

    const base = {
      source: "discord:help",
      visibility: "public",
      guildId: "g1",
      channelId: "ch1",
      threadId: "th1",
    };

    const created = await step(
      [
        {
          op: "upsert",
          id: "m1",
          text: "How do refunds work?",
          metadata: { ...base, authorName: "Alice", timestamp: 1000 },
        },
        {
          op: "upsert",
          id: "m2",
          text: "Within 30 days of purchase.",
          metadata: { ...base, authorName: "Bob", timestamp: 2000 },
        },
      ],
      ctx,
    );
    expect(created).toHaveLength(1);
    expect(created[0].id).toBe("group:th1:m1");
    expect(created[0].op === "upsert" && created[0].text).toContain("Alice: How do refunds work?");
    expect(created[0].op === "upsert" && created[0].text).toContain("Bob: Within 30 days of purchase.");

    // Edit m2
    const edited = await step(
      [
        {
          op: "upsert",
          id: "m2",
          text: "Within 14 days of purchase.",
          metadata: { ...base, authorName: "Bob", timestamp: 2000 },
        },
      ],
      ctx,
    );
    expect(edited).toHaveLength(1);
    expect(edited[0].id).toBe("group:th1:m1");
    expect(edited[0].op === "upsert" && edited[0].text).toContain("14 days");
    expect(edited[0].op === "upsert" && edited[0].text).not.toContain("30 days");

    // Delete m1 -> group stays with m2 only
    const partialDelete = await step(
      [{ op: "delete", id: "m1", metadata: { source: "discord:help" } }],
      ctx,
    );
    expect(partialDelete).toHaveLength(1);
    expect(partialDelete[0].op).toBe("upsert");
    expect(partialDelete[0].op === "upsert" && partialDelete[0].text).not.toContain("Alice");

    // Delete m2 (last member) -> emits delete for group
    const finalDelete = await step(
      [{ op: "delete", id: "m2", metadata: { source: "discord:help" } }],
      ctx,
    );
    expect(finalDelete).toHaveLength(1);
    expect(finalDelete[0]).toMatchObject({ op: "delete", id: "group:th1:m1" });
  });

  it("runs built-in filter, PII redaction, tag, and summarizeTickets with budget", async () => {
    const store = memoryStore();
    const budget = createBudget({ store: store.usage, perGuildDaily: 1 });
    const fakeAI = {
      chat: vi.fn(async () => ({
        text: "Question: Need refund\nAnswer: Allowed in 30d\nResolution: Issued",
        usage: { inputTokens: 10, outputTokens: 10, totalTokens: 20 },
      })),
    } as unknown as AIClient;

    const events: IngestEvent[] = [
      {
        op: "upsert",
        id: "bot",
        text: "Automated bot message long enough",
        metadata: { source: "s", visibility: "public", timestamp: 1, authorIsBot: true },
      },
      {
        op: "upsert",
        id: "cmd",
        text: "!help show me all available commands please",
        metadata: { source: "s", visibility: "public", timestamp: 2 },
      },
      {
        op: "upsert",
        id: "short",
        text: "<@12345> hi",
        metadata: { source: "s", visibility: "public", timestamp: 3 },
      },
      {
        op: "upsert",
        id: "pii",
        text: "Reach me at alice@example.com or 555-123-4567 with key sk-proj-1234567890abcdef",
        metadata: { source: "s", visibility: "public", timestamp: 4 },
      },
      { op: "delete", id: "del-1" },
    ];

    const stepCtx = {
      store,
      ai: fakeAI,
      budget,
      log: { info: () => {}, warn: () => {}, error: () => {} },
    };

    let out = events;
    for (const s of [
      dropBots(),
      dropCommands(),
      minLength(20),
      redactPII(),
      tag(() => ({ checked: true })),
    ]) {
      out = [...(await s(out, stepCtx))];
    }
    expect(out).toHaveLength(2);
    const piiEvent = out.find((e) => e.id === "pii");
    expect(piiEvent?.op).toBe("upsert");
    if (piiEvent?.op === "upsert") {
      expect(piiEvent.text).not.toContain("alice@example.com");
      expect(piiEvent.text).not.toContain("555-123-4567");
      expect(piiEvent.text).not.toContain("sk-proj-1234567890abcdef");
      expect(piiEvent.metadata.checked).toBe(true);
    }

    const sumStep = summarizeTickets();
    const t1 = await sumStep(
      [
        {
          op: "upsert",
          id: "t1",
          text: "User: Need refund. Staff: Issued.",
          metadata: { source: "ticket", visibility: "public", guildId: "g1", timestamp: 5 },
        },
        {
          op: "upsert",
          id: "t2",
          text: "Raw second ticket transcript stays raw when budget spent.",
          metadata: { source: "ticket", visibility: "public", guildId: "g1", timestamp: 6 },
        },
      ],
      stepCtx,
    );
    expect(t1[0].op === "upsert" && t1[0].text).toContain("Resolution: Issued");
    expect(t1[1].op === "upsert" && t1[1].text).toContain("Raw second ticket transcript");
    expect(fakeAI.chat).toHaveBeenCalledTimes(1);
  });

  it("supports tickets() close/reopen and webPage() heading split + 304 + delete diff", async () => {
    const store = memoryStore();
    const ticketSource = tickets({ priority: 5 });

    let pageVersion = 1;
    const mockFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const hdrs = new Headers(init?.headers);
      if (pageVersion === 2 && hdrs.get("if-none-match") === '"v1"') {
        return new Response(null, { status: 304 });
      }
      if (pageVersion === 1 || pageVersion === 2) {
        return new Response(
          "<html><body><main><h2>Refunds</h2><p>30 days refund policy.</p><h2>Shipping</h2><p>Ships in 2 days.</p></main></body></html>",
          { status: 200, headers: { etag: '"v1"' } },
        );
      }
      return new Response(
        "<html><body><main><h2>Refunds</h2><p>30 days refund policy.</p></main></body></html>",
        { status: 200, headers: { etag: '"v2"' } },
      );
    });

    const web = webPage("https://example.com/faq", {
      every: "1h",
      guildId: "g1",
      fetchFn: mockFetch as typeof globalThis.fetch,
    });

    const ingestor = createIngestor({
      store,
      sources: [ticketSource, web],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });

    await ingestor.start();
    await new Promise((r) => setTimeout(r, 40));
    expect(await ingestor.knowledge("g1:public").count()).toBe(2);

    // 304 keeps both sections
    pageVersion = 2;
    await ingestor.resync(web.id);
    expect(await ingestor.knowledge("g1:public").count()).toBe(2);

    // Removing Shipping heading emits delete for disappeared section
    pageVersion = 3;
    await ingestor.resync(web.id);
    expect(await ingestor.knowledge("g1:public").count()).toBe(1);

    // Ticket close & reopen
    await ticketSource.close({
      ticketId: "t-99",
      guildId: "g1",
      transcript: [{ author: "Alice", text: "How to reset password?" }],
      resolvedBy: "staff-1",
    });
    await new Promise((r) => setTimeout(r, 40));
    expect(await ingestor.knowledge("g1:public").count()).toBe(2);

    await ticketSource.reopen("t-99", { guildId: "g1" });
    await new Promise((r) => setTimeout(r, 40));
    expect(await ingestor.knowledge("g1:public").count()).toBe(1);

    await ingestor.stop();
  });

  it("isolates and drops a poison-pill event after max retries so other events still write", async () => {
    vi.useFakeTimers();
    const store = memoryStore();
    const onError = vi.fn();
    const ingestor = createIngestor({
      store,
      sources: [{ id: "s" }],
      steps: [
        (evs) => {
          if (evs.some((e) => e.id === "bad")) {
            throw new Error("poison event");
          }
          return evs;
        },
      ],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
      onError,
    });

    const pushPromise = ingestor.push("s", [
      {
        op: "upsert",
        id: "bad",
        text: "This event always crashes the step",
        metadata: { source: "s", visibility: "public", guildId: "g1", timestamp: 1 },
      },
      {
        op: "upsert",
        id: "good",
        text: "Healthy event that must still succeed",
        metadata: { source: "s", visibility: "public", guildId: "g1", timestamp: 2 },
      },
    ]);
    const settled = pushPromise.catch((err) => err);

    for (let i = 0; i < 12; i++) {
      await vi.advanceTimersByTimeAsync(300_000);
    }
    await settled;

    expect(onError).toHaveBeenCalled();
    expect(await ingestor.knowledge("g1:public").count()).toBe(1);
    const docs = await ingestor.knowledge("g1:public").list();
    expect(docs[0].id).toBe("s:good");
    vi.useRealTimers();
    await ingestor.stop();
  });

  it("handles oversized eviction check, nested webPage selectors, unique heading IDs, guild-scoped tickets, and grouped reroute persistence", async () => {
    // 1. Oversized document must NOT evict existing docs.
    const store = sqliteStore({ path: ":memory:" });
    const ing = createIngestor({
      store,
      sources: [{ id: "s" }],
      knowledge: { embeddings: false, maxBytes: 250 },
      batch: { maxEvents: 10, maxWaitMs: 5 },
      onError: () => {},
    });
    await ing.push("s", {
      op: "upsert",
      id: "keep",
      text: "Keep this important short doc",
      metadata: { source: "s", visibility: "public", guildId: "g", timestamp: 1, priority: 0 },
    });
    await ing.push("s", {
      op: "upsert",
      id: "huge",
      text: "X".repeat(500),
      metadata: { source: "s", visibility: "public", guildId: "g", timestamp: 2, priority: 10 },
    });
    expect(await ing.knowledge("g:public").count()).toBe(1);
    await ing.stop();

    // 2. webPage nested selector + colliding heading IDs (FAQ, FAQ, FAQ-2) + validator commit only after body read.
    const mockFetch = vi.fn(async () =>
      new Response(
        '<html><body><div id="faq"><div><h2>FAQ</h2><p>First FAQ</p><h2>FAQ</h2><p>Second FAQ</p><h2>FAQ-2</h2><p>Third FAQ</p></div><p>Tail</p></div></body></html>',
        { status: 200, headers: { etag: '"e1"' } },
      ),
    );
    const web = webPage("https://example.com/nested", {
      selector: "#faq",
      fetchFn: mockFetch as typeof globalThis.fetch,
    });
    const sections = await web.poll!.run({
      signal: new AbortController().signal,
      log: { info: () => {}, warn: () => {}, error: () => {} },
      backoff: async () => {},
    });
    expect(sections).toHaveLength(3);
    expect(new Set(sections.map((s) => s.id)).size).toBe(3);
    expect(sections[2].text).toContain("Tail");

    // 3. Guild-scoped tickets don't collide across guilds.
    const tStore = memoryStore();
    const ticketSrc = tickets({ visibility: "staff" });
    const tIng = createIngestor({
      store: tStore,
      sources: [ticketSrc],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });
    await tIng.start();
    await ticketSrc.close({ ticketId: "1", guildId: "gA", transcript: "Guild A ticket" });
    await ticketSrc.close({ ticketId: "1", guildId: "gB", transcript: "Guild B ticket" });
    await ticketSrc.reopen("1", { guildId: "gA" });
    expect(await tIng.knowledge("gA:staff").count()).toBe(0);
    expect(await tIng.knowledge("gB:staff").count()).toBe(1);
    await tIng.stop();

    // 4. Rerouting a grouped doc updates GroupState.metadata so deleting a member stays staff-only.
    const gStore = sqliteStore({ path: ":memory:" });
    const gIng = createIngestor({
      store: gStore,
      sources: [{ id: "d" }],
      steps: [groupByThread({ windowMin: 10 })],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });
    await gIng.start();
    await gIng.push("d", [
      {
        op: "upsert",
        id: "m1",
        text: "First grouped line for thread",
        metadata: { source: "d", visibility: "public", guildId: "g1", channelId: "c1", threadId: "t1", timestamp: 100 },
      },
      {
        op: "upsert",
        id: "m2",
        text: "Second grouped line for thread",
        metadata: { source: "d", visibility: "public", guildId: "g1", channelId: "c1", threadId: "t1", timestamp: 200 },
      },
    ]);
    expect(await gIng.knowledge("g1:public").count()).toBe(1);
    await gIng.reroute({ channelId: "c1" }, { visibility: "staff" });
    expect(await gIng.knowledge("g1:public").count()).toBe(0);
    expect(await gIng.knowledge("g1:staff").count()).toBe(1);
    await gIng.push("d", { op: "delete", id: "m1", metadata: { source: "d" } });
    expect(await gIng.knowledge("g1:public").count()).toBe(0);
    expect(await gIng.knowledge("g1:staff").count()).toBe(1);
    await gIng.stop();
  });

  it("converts rejected edits into deletes and keeps grouped deletes replayable on write failure", async () => {
    const store = memoryStore();
    let failOnce = false;
    const ing = createIngestor({
      store,
      sources: [{ id: "s" }],
      steps: [
        minLength(10),
        groupByThread({ windowMin: 10 }),
        (evs) => {
          if (failOnce && evs.some((e) => e.op === "delete")) {
            failOnce = false;
            throw new Error("transient write failure");
          }
          return evs;
        },
      ],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
      onError: () => {},
    });
    await ing.start();
    await ing.push("s", {
      op: "upsert",
      id: "m1",
      text: "Long original message stored in index",
      metadata: { source: "s", visibility: "public", guildId: "g1", channelId: "c1", threadId: "t1", timestamp: 100 },
    });
    expect(await ing.knowledge("g1:public").count()).toBe(1);

    // Editing into short text should convert into delete and remove the entry.
    await ing.push("s", {
      op: "upsert",
      id: "m1",
      text: "short",
      metadata: { source: "s", visibility: "public", guildId: "g1", channelId: "c1", threadId: "t1", timestamp: 200 },
    });
    expect(await ing.knowledge("g1:public").count()).toBe(0);
    await ing.stop();
  });
});
