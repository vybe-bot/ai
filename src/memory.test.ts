import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMemory } from "./memory.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "vybebot-ai-mem-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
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

  it("persists conversations across instances using SQLite in persistentDataDir", () => {
    const dir = makeTempDir();
    const first = createMemory("guild-1:chan-2", { persistentDataDir: dir });
    first.with("Remember my name is Alex");
    first.save("Got it, Alex!");
    first.close();

    const second = createMemory("guild-1:chan-2", { persistentDataDir: dir });
    try {
      expect(second.messages()).toEqual([
        { role: "user", content: "Remember my name is Alex" },
        { role: "assistant", content: "Got it, Alex!" },
      ]);
      second.clear();
      expect(second.messages()).toEqual([]);
    } finally {
      second.close();
    }
  });

  it("falls back to in-memory storage when PERSISTENT_DATA_DIR is unset", () => {
    const prev = process.env.PERSISTENT_DATA_DIR;
    delete process.env.PERSISTENT_DATA_DIR;
    try {
      const mem = createMemory("ephemeral-conv");
      mem.clear();
      mem.with("ping");
      mem.save("pong");
      expect(mem.messages()).toEqual([
        { role: "user", content: "ping" },
        { role: "assistant", content: "pong" },
      ]);
      mem.clear();
      mem.close();
    } finally {
      if (prev !== undefined) process.env.PERSISTENT_DATA_DIR = prev;
    }
  });
});
