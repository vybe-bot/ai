import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  _closeCachedMemoryDatabasesForTest,
  _getCachedDatabaseCountForTest,
  _resetInMemoryWarningForTest,
  createMemory,
} from "./memory.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vybebot-ai-mem-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  _closeCachedMemoryDatabasesForTest();
  _resetInMemoryWarningForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createMemory", () => {
  it("builds conversation messages, saves turns, and trims by maxMessages", () => {
    const dir = makeTempDir();
    const mem = createMemory("conv-1", {
      persistentDataDir: dir,
      system: "You are a helpful bot.",
      maxMessages: 4,
    });

    try {
      expect(mem.with("Hello")).toEqual([
        { role: "system", content: "You are a helpful bot." },
        { role: "user", content: "Hello" },
      ]);
      mem.save({ text: "Hi there!" });

      expect(mem.with("How are you?")).toEqual([
        { role: "system", content: "You are a helpful bot." },
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there!" },
        { role: "user", content: "How are you?" },
      ]);
      mem.save("Doing great!");

      // Now 4 messages are stored; next with() keeps 3 oldest-trimmed + new user msg = 4 (+ system).
      const next = mem.with("Third question");
      expect(next).toEqual([
        { role: "system", content: "You are a helpful bot." },
        { role: "assistant", content: "Hi there!" },
        { role: "user", content: "How are you?" },
        { role: "assistant", content: "Doing great!" },
        { role: "user", content: "Third question" },
      ]);
    } finally {
      mem.close();
    }
  });

  it("trims oldest turns to fit maxTokens while keeping system and latest user message", () => {
    const dir = makeTempDir();
    const mem = createMemory("conv-tokens", {
      persistentDataDir: dir,
      system: "Sys",
      maxTokens: 20, // ~80 chars total
    });

    try {
      mem.with("a".repeat(40));
      mem.save("b".repeat(40));
      mem.with("c".repeat(16));
      mem.save("d".repeat(16));

      const msgs = mem.with("hi");
      expect(msgs[0]).toEqual({ role: "system", content: "Sys" });
      expect(msgs[msgs.length - 1]).toEqual({ role: "user", content: "hi" });
      // The oldest huge turns should have been trimmed out.
      expect(msgs.some((m) => m.content === "a".repeat(40))).toBe(false);
    } finally {
      mem.close();
    }
  });

  it("persists conversations across instances and caches one SQLite connection per path", () => {
    const dir = makeTempDir();
    const first = createMemory("guild-1:chan-2", { persistentDataDir: dir });
    first.with("Remember my name is Alex");
    first.save("Got it, Alex!");
    first.close(); // close() is a safe no-op; connection remains cached.
    first.close();

    const second = createMemory("guild-1:chan-2", { persistentDataDir: dir });
    expect(_getCachedDatabaseCountForTest()).toBe(1);
    expect(second.messages()).toEqual([
      { role: "user", content: "Remember my name is Alex" },
      { role: "assistant", content: "Got it, Alex!" },
    ]);
    second.clear();
    expect(second.messages()).toEqual([]);
    second.close();
  });

  it("falls back to in-memory storage when PERSISTENT_DATA_DIR is unset and warns once", () => {
    const prev = process.env.PERSISTENT_DATA_DIR;
    delete process.env.PERSISTENT_DATA_DIR;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const mem = createMemory("ephemeral-conv");
      const mem2 = createMemory("ephemeral-conv-2");
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0]?.[0])).toMatch(/RAM/i);

      mem.clear();
      mem.with("ping");
      mem.save("pong");
      expect(mem.messages()).toEqual([
        { role: "user", content: "ping" },
        { role: "assistant", content: "pong" },
      ]);
      mem.clear();
      mem.close();
      mem2.close();
    } finally {
      if (prev !== undefined) process.env.PERSISTENT_DATA_DIR = prev;
    }
  });

  it("falls back to saving result.text when result.messages has no non-system messages", () => {
    const dir = makeTempDir();
    const mem = createMemory("conv-empty-msgs", { persistentDataDir: dir });

    try {
      mem.with("Hello");
      mem.save({ text: "fallback reply", messages: [] });
      expect(mem.messages()).toEqual([
        { role: "user", content: "Hello" },
        { role: "assistant", content: "fallback reply" },
      ]);

      mem.with("Only system in messages");
      mem.save({
        text: "second fallback",
        messages: [{ role: "system", content: "ignored" }],
      });
      expect(mem.messages()).toEqual([
        { role: "user", content: "Hello" },
        { role: "assistant", content: "fallback reply" },
        { role: "user", content: "Only system in messages" },
        { role: "assistant", content: "second fallback" },
      ]);
    } finally {
      mem.close();
    }
  });
});
