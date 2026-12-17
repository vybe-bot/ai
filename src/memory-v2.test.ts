import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ModelMessage } from "ai";
import { createMemory } from "./memory.js";
import type { AIStore } from "./store/index.js";
import { _closeAllCachedDatabasesForTest } from "./store/sqlite-cache.js";
import { memoryStore } from "./store/memory-store.js";
import { sqliteStore } from "./store/sqlite.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vybebot-ai-memv2-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  _closeAllCachedDatabasesForTest();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PR4 L2 store and memory v2", () => {
  it("renders speaker names in shared channels and supports disabling them", async () => {
    const store = memoryStore();
    const memA = createMemory({
      store,
      thread: "channel-1",
      user: "user-a",
    });
    const memB = createMemory({
      store,
      thread: "channel-1",
      user: "user-b",
    });

    await memA.append(
      [{ role: "user", content: "Hello everyone" }],
      { author: { id: "user-a", name: "Alice" } },
    );
    await memB.append(
      [{ role: "user", content: "Hey Alice!" }],
      { author: { id: "user-b", name: "Bob" } },
    );

    const loaded = await memA.load();
    expect(loaded).toEqual([
      { role: "user", content: "Alice: Hello everyone" },
      { role: "user", content: "Bob: Hey Alice!" },
    ]);

    const raw = await memA.load({ speakerNames: false });
    expect(raw).toEqual([
      { role: "user", content: "Hello everyone" },
      { role: "user", content: "Hey Alice!" },
    ]);
  });

  it("round-trips assistant tool calls and tool results", async () => {
    const dir = makeTempDir();
    const store = sqliteStore({ persistentDataDir: dir });
    const mem = createMemory({ store, thread: "t-tools", user: "t-tools" });

    const turns: ModelMessage[] = [
      { role: "user", content: "What's the weather?" },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc_1",
            toolName: "weather",
            input: { city: "Cairo" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc_1",
            toolName: "weather",
            output: { type: "json", value: { tempC: 28 } },
          },
        ],
      },
      { role: "assistant", content: "It is 28C in Cairo." },
    ];

    await mem.append(turns);
    const loaded = await mem.load();
    expect(loaded).toEqual(turns);
  });

  it("triggers background compaction past window * 2 and preserves summary-first ordering", async () => {
    const store = memoryStore();
    const summarizeCalls: number[] = [];
    const mem = createMemory({
      store,
      thread: "t-compact",
      user: "t-compact",
      window: 2,
      compact: {
        keep: 2,
        summarize: async (msgs) => {
          summarizeCalls.push(msgs.length);
          return "User introduced themselves and asked 2 questions.";
        },
      },
    });

    // window=2 => triggers when nonSummaryCount > 4
    await mem.append([
      { role: "user", content: "msg 1" },
      { role: "assistant", content: "reply 1" },
      { role: "user", content: "msg 2" },
      { role: "assistant", content: "reply 2" },
      { role: "user", content: "msg 3" },
    ]);

    await mem.flushCompaction();
    expect(summarizeCalls).toEqual([3]);

    const loaded = await mem.load();
    expect(loaded[0]).toEqual({
      role: "system",
      content:
        "Summary of earlier conversation:\nUser introduced themselves and asked 2 questions.",
    });
    expect(loaded.slice(1)).toEqual([
      { role: "assistant", content: "reply 2" },
      { role: "user", content: "msg 3" },
    ]);
  });

  it("updates user profile via profileTool() and formats profileText()", async () => {
    const store = memoryStore();
    const mem = createMemory({
      store,
      thread: "chan-9",
      user: "user-42",
      profile: true,
    });

    expect(await mem.profileText()).toBe("");
    const tool = mem.profileTool();
    await tool.execute({ updates: { name: "Sam", timezone: "UTC+2" } });
    await tool.execute({ updates: { language: "ja" } });

    const text = await mem.profileText();
    expect(text).toContain("User profile:");
    expect(text).toContain("- name: Sam");
    expect(text).toContain("- timezone: UTC+2");
    expect(text).toContain("- language: ja");
  });

  it("lazily migrates legacy 1.0 vybebot-ai-memory.sqlite rows into vybebot-ai.sqlite", () => {
    const dir = makeTempDir();
    const legacyPath = join(dir, "vybebot-ai-memory.sqlite");
    const legacyDb = new DatabaseSync(legacyPath);
    legacyDb.exec(`
      CREATE TABLE vybebot_ai_memory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      INSERT INTO vybebot_ai_memory (conversation_id, role, content, created_at)
      VALUES
        ('legacy-conv', 'user', 'Old question', 1000),
        ('legacy-conv', 'assistant', 'Old answer', 1001);
    `);
    legacyDb.close();

    const mem = createMemory("legacy-conv", { persistentDataDir: dir });
    expect(mem.messages()).toEqual([
      { role: "user", content: "Old question" },
      { role: "assistant", content: "Old answer" },
    ]);
    // Legacy file remains untouched.
    expect(existsSync(legacyPath)).toBe(true);
    expect(existsSync(join(dir, "vybebot-ai.sqlite"))).toBe(true);

    // save() also supports full result.messages.
    mem.with("New question");
    mem.save({
      text: "New answer",
      messages: [{ role: "assistant", content: "New answer" }],
    });
    expect(mem.messages()).toHaveLength(4);
  });

  it("shares an existing DatabaseSync via sqliteStore({ db }) without closing it", async () => {
    const sharedDb = new DatabaseSync(":memory:");
    sharedDb.exec("CREATE TABLE bot_settings (k TEXT PRIMARY KEY, v TEXT);");
    sharedDb.prepare("INSERT INTO bot_settings (k, v) VALUES (?, ?)").run("prefix", "!");

    const store = sqliteStore({ db: sharedDb });
    const mem = createMemory({ store, thread: "shared-thread", user: "shared-thread" });
    await mem.append([{ role: "user", content: "hello shared db" }]);

    const loaded = await mem.load();
    expect(loaded).toEqual([{ role: "user", content: "hello shared db" }]);

    const setting = sharedDb
      .prepare("SELECT v FROM bot_settings WHERE k = ?")
      .get("prefix") as { v: string };
    expect(setting.v).toBe("!");
    sharedDb.close();
  });

  it("serializes concurrent work on the same thread with lock()", async () => {
    const store = memoryStore();
    const mem = createMemory({ store, thread: "lock-thread", user: "lock-thread" });
    const events: string[] = [];

    const p1 = mem.lock(async () => {
      events.push("start-1");
      await new Promise((r) => setTimeout(r, 30));
      await mem.append([{ role: "user", content: "first" }]);
      events.push("end-1");
    });
    const p2 = mem.lock(async () => {
      events.push("start-2");
      await mem.append([{ role: "user", content: "second" }]);
      events.push("end-2");
    });

    await Promise.all([p1, p2]);
    expect(events).toEqual(["start-1", "end-1", "start-2", "end-2"]);
    const msgs = await mem.load();
    expect(msgs.map((m) => m.content)).toEqual(["first", "second"]);
  });

  it("opens isolated :memory: SQLite stores without creating a file and round-trips Uint8Array parts", async () => {
    const storeA = sqliteStore({ path: ":memory:" });
    const storeB = sqliteStore({ path: ":memory:" });
    expect(existsSync(":memory:")).toBe(false);

    const bytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const imageMsg: ModelMessage = {
      role: "user",
      content: [
        { type: "text", text: "Look at this image" },
        { type: "image", image: bytes },
      ],
    };

    const memA = createMemory({ store: storeA, thread: "t-img", user: "t-img" });
    const memB = createMemory({ store: storeB, thread: "t-img", user: "t-img" });

    await memA.append([imageMsg]);
    expect(await memB.load()).toEqual([]);

    const loaded = await memA.load();
    expect(loaded).toHaveLength(1);
    const parts = loaded[0].content as Array<{ type: string; text?: string; image?: unknown }>;
    expect(parts[0]).toEqual({ type: "text", text: "Look at this image" });
    expect(parts[1].image).toBeInstanceOf(Uint8Array);
    expect(parts[1].image).toEqual(bytes);
  });

  it("resolves append() even if post-append compaction check fails", async () => {
    const base = memoryStore();
    const failingStore: AIStore = {
      ...base,
      messages: {
        ...base.messages,
        load: vi.fn(async () => {
          throw new Error("simulated load failure");
        }),
      },
    };

    const mem = createMemory({
      store: failingStore,
      thread: "t-fail-check",
      user: "t-fail-check",
      window: 2,
      compact: { summarize: async () => "summary" },
    });

    await expect(
      mem.append([{ role: "user", content: "committed message" }]),
    ).resolves.toBeUndefined();
    await expect(mem.flushCompaction()).resolves.toBeUndefined();

    const stored = await base.messages.load("t-fail-check");
    expect(stored).toHaveLength(1);
    expect(stored[0].message).toEqual({
      role: "user",
      content: "committed message",
    });
  });

  it("does not block lock() or lose concurrent append() during slow summarize()", async () => {
    const store = memoryStore();
    let markStarted!: () => void;
    const summarizeStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    let releaseSummarize!: () => void;
    const allowSummarizeFinish = new Promise<void>((resolve) => {
      releaseSummarize = resolve;
    });

    const mem = createMemory({
      store,
      thread: "t-concurrent-compact",
      user: "t-concurrent-compact",
      window: 2,
      compact: {
        keep: 2,
        summarize: async () => {
          markStarted();
          await allowSummarizeFinish;
          return "Earlier turns summarized.";
        },
      },
    });

    await mem.append([
      { role: "user", content: "u1" },
      { role: "assistant", content: "a1" },
      { role: "user", content: "u2" },
      { role: "assistant", content: "a2" },
      { role: "user", content: "u3" },
    ]);

    await summarizeStarted;

    // Must not deadlock or wait for slow summarize() while acquiring lock() + append()
    await mem.lock(async () => {
      await mem.append([{ role: "assistant", content: "concurrent reply" }]);
    });

    releaseSummarize();
    await mem.flushCompaction();

    const loaded = await mem.load({ speakerNames: false });
    expect(loaded).toEqual([
      {
        role: "system",
        content: "Summary of earlier conversation:\nEarlier turns summarized.",
      },
      { role: "user", content: "u3" },
      { role: "assistant", content: "concurrent reply" },
    ]);
  });

  it("drops a sole remaining orphaned tool message when trimming by maxTokens", async () => {
    const store = memoryStore();
    const mem = createMemory({
      store,
      thread: "t-orphan-tool",
      user: "t-orphan-tool",
      maxTokens: 10,
    });

    await mem.append([
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "tc_1",
            toolName: "lookup",
            input: { query: "some long query text to exceed token budget" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc_1",
            toolName: "lookup",
            output: { type: "text", value: "result payload" },
          },
        ],
      },
    ]);

    const loaded = await mem.load();
    expect(loaded).toEqual([]);
  });
});
