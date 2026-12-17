import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import { createMemory } from "./memory.js";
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
});
