import type { LanguageModelV4 } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ModelMessage } from "ai";
import { createAssistant, stripKnowledgeToolHistory } from "./assistant.js";
import { createAI } from "./client.js";
import { AIInsufficientCreditsError } from "./errors.js";
import { createKnowledge } from "./knowledge.js";
import { defineTool } from "./schema.js";
import { memoryStore } from "./store/memory-store.js";

function makeMockModel(
  handler: (callIndex: number, opts: unknown) => {
    text?: string;
    toolCalls?: Array<{ toolCallId: string; toolName: string; input: string }>;
    finishReason?: "stop" | "tool-calls";
  },
): LanguageModelV4 {
  let callIndex = 0;
  return {
    specificationVersion: "v4",
    provider: "mock",
    modelId: "mock-model",
    supportedUrls: {},
    async doGenerate(opts) {
      callIndex++;
      const res = handler(callIndex, opts);
      const content: Array<
        | { type: "text"; text: string }
        | { type: "tool-call"; toolCallId: string; toolName: string; input: string }
      > = [];
      if (res.text) {
        content.push({ type: "text", text: res.text });
      }
      if (res.toolCalls) {
        for (const tc of res.toolCalls) {
          content.push({ type: "tool-call", ...tc });
        }
      }
      return {
        content,
        finishReason: {
          unified: res.finishReason ?? "stop",
          raw: res.finishReason ?? "stop",
        },
        usage: {
          inputTokens: {
            total: 10,
            noCache: 10,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 5, text: 5, reasoning: undefined },
        },
        warnings: [],
      };
    },
    async doStream() {
      throw new Error("stream not mocked");
    },
  };
}

describe("L3 createAssistant", () => {
  it("orchestrates memory, knowledge, limits, and exposes parts", async () => {
    const store = memoryStore();
    const kb = createKnowledge({
      store,
      namespace: "guild-1",
      embeddings: false,
    });
    await kb.add({
      title: "Rules",
      text: "Server rule #1: be respectful in general chat.",
    });

    const mockModel = makeMockModel((n) => {
      if (n === 1) {
        return {
          finishReason: "tool-calls",
          toolCalls: [
            {
              toolCallId: "tc_kb",
              toolName: "search_knowledge",
              input: JSON.stringify({ query: "rule" }),
            },
          ],
        };
      }
      return { text: "Rule #1 says be respectful." };
    });

    const client = createAI({
      provider: "openai",
      apiKey: "sk-mock",
      onError: false,
    });

    const assistant = createAssistant({
      client,
      store,
      persona: "Helpful helper",
      model: mockModel,
      knowledge: kb,
      memory: { window: 10, profile: true },
      limits: { perMinute: 1, perUserDaily: 5 },
    });

    expect(assistant.model).toBe(mockModel);
    expect(assistant.knowledge).toBe(kb);
    expect(assistant.memory("chan-1", "u1")).not.toBeNull();

    const reply1 = await assistant.respond({
      thread: "chan-1",
      user: { id: "u1", name: "Alice" },
      text: "What is rule 1?",
    });

    expect(reply1.error).toBeUndefined();
    expect(reply1.text).toBe("Rule #1 says be respectful.");
    expect(reply1.chunks("discord")).toEqual(["Rule #1 says be respectful."]);

    const stored = await assistant.memory("chan-1", "u1")!.load();
    expect(stored.length).toBeGreaterThanOrEqual(2);

    // Second immediate request hits perMinute=1 cooldown limit.
    const limited = await assistant.respond({
      thread: "chan-1",
      user: { id: "u1", name: "Alice" },
      text: "Another question",
      locale: "es-ES",
    });
    expect(limited.error).toBe("rate_limited");
    expect(limited.text).toContain("solicitudes");
  });

  it("handles approval pause and resume cleanly", async () => {
    const store = memoryStore();
    let executed = false;
    const banUser = defineTool({
      description: "Ban a user",
      schema: z.object({ userId: z.string() }),
      needsApproval: true,
      execute: async () => {
        executed = true;
        return { banned: true };
      },
    });

    const mockModel = makeMockModel((n) => {
      if (n === 1) {
        return {
          finishReason: "tool-calls",
          toolCalls: [
            {
              toolCallId: "tc_ban",
              toolName: "banUser",
              input: JSON.stringify({ userId: "u99" }),
            },
          ],
        };
      }
      return { text: "Done, u99 was banned." };
    });

    const client = createAI({
      provider: "openai",
      apiKey: "sk-mock",
      onError: false,
    });
    const onApproval = vi.fn();

    const assistant = createAssistant({
      client,
      store,
      persona: "Moderator assistant",
      model: mockModel,
      tools: { banUser },
      hooks: { onApproval },
    });

    const paused = await assistant.respond({
      thread: "mod-1",
      user: { id: "mod", name: "Mod" },
      text: "Ban u99",
    });
    expect(executed).toBe(false);
    expect(paused.pendingApprovals).toHaveLength(1);
    expect(onApproval).toHaveBeenCalledTimes(1);

    const resumed = await assistant.resume({
      thread: "mod-1",
      approvals: [{ id: paused.pendingApprovals[0].id, approved: true }],
    });
    expect(executed).toBe(true);
    expect(resumed.pendingApprovals).toHaveLength(0);
    expect(resumed.text).toBe("Done, u99 was banned.");
  });

  it("never throws on AI outages and returns localized member error text", async () => {
    const failingModel: LanguageModelV4 = {
      specificationVersion: "v4",
      provider: "mock",
      modelId: "failing",
      supportedUrls: {},
      async doGenerate() {
        throw new AIInsufficientCreditsError("Out of credits");
      },
      async doStream() {
        throw new AIInsufficientCreditsError("Out of credits");
      },
    };

    const client = createAI({
      provider: "openai",
      apiKey: "sk-mock",
      onError: false,
    });
    const onError = vi.fn();

    const assistant = createAssistant({
      client,
      store: memoryStore(),
      persona: "Helper",
      model: failingModel,
      hooks: { onError },
    });

    const reply = await assistant.respond({
      thread: "t-err",
      user: { id: "u1", name: "Ken" },
      text: "Hello",
      locale: "ja-JP",
    });

    expect(reply.error).toBe("insufficient_credits");
    expect(reply.text).toContain("AI");
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it("persists pending approvals in store and resumes from a fresh assistant instance", async () => {
    const store = memoryStore();
    let executed = false;
    const banUser = defineTool({
      description: "Ban a user",
      schema: z.object({ userId: z.string() }),
      needsApproval: true,
      execute: async () => {
        executed = true;
        return { banned: true };
      },
    });

    let modelCalls = 0;
    const makeModel = () =>
      makeMockModel(() => {
        modelCalls++;
        if (modelCalls === 1) {
          return {
            finishReason: "tool-calls",
            toolCalls: [
              {
                toolCallId: "tc_ban_persist",
                toolName: "banUser",
                input: JSON.stringify({ userId: "u77" }),
              },
            ],
          };
        }
        return { text: "Persisted approval completed." };
      });

    const client = createAI({
      provider: "openai",
      apiKey: "sk-mock",
      onError: false,
    });

    const circularContext: Record<string, unknown> = { tag: "discord-msg" };
    circularContext.self = circularContext;

    const assistant1 = createAssistant({
      client,
      store,
      persona: "Moderator",
      model: makeModel(),
      tools: { banUser },
    });

    const paused = await assistant1.respond({
      thread: "persist-thread",
      user: { id: "mod-1", name: "Mod" },
      text: "Ban u77",
      context: circularContext,
    });
    expect(paused.pendingApprovals).toHaveLength(1);
    expect(executed).toBe(false);

    const persisted = await store.profiles.get(
      "assistant:pending",
      "persist-thread",
    );
    expect(persisted).not.toBeNull();
    expect(persisted?.cleared).not.toBe(true);
    expect(() => JSON.stringify(persisted)).not.toThrow();

    // Simulate a bot restart with a brand new assistant instance sharing the same store.
    const assistant2 = createAssistant({
      client,
      store,
      persona: "Moderator",
      model: makeModel(),
      tools: { banUser },
    });

    const resumed = await assistant2.resume({
      thread: "persist-thread",
      approvals: [{ id: paused.pendingApprovals[0].id, approved: true }],
    });

    expect(executed).toBe(true);
    expect(resumed.error).toBeUndefined();
    expect(resumed.text).toBe("Persisted approval completed.");

    const afterClear = await store.profiles.get(
      "assistant:pending",
      "persist-thread",
    );
    expect(afterClear).toEqual({ cleared: true });
  });

  it("returns friendly expiry reply when pending approval TTL elapses", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const store = memoryStore();
      let executed = false;
      const danger = defineTool({
        description: "Dangerous op",
        schema: z.object({}),
        needsApproval: true,
        execute: async () => {
          executed = true;
          return { ok: true };
        },
      });

      const client = createAI({
        provider: "openai",
        apiKey: "sk-mock",
        onError: false,
      });

      const assistant = createAssistant({
        client,
        store,
        persona: "Helper",
        pendingApprovalTtlMs: 1000,
        model: makeMockModel(() => ({
          finishReason: "tool-calls",
          toolCalls: [
            {
              toolCallId: "tc_exp",
              toolName: "danger",
              input: "{}",
            },
          ],
        })),
        tools: { danger },
      });

      const paused = await assistant.respond({
        thread: "ttl-thread",
        user: { id: "u1" },
        text: "Run danger",
      });
      expect(paused.pendingApprovals).toHaveLength(1);

      vi.advanceTimersByTime(1001);

      const expired = await assistant.resume({
        thread: "ttl-thread",
        approvals: [{ id: paused.pendingApprovals[0].id, approved: true }],
      });

      expect(executed).toBe(false);
      expect(expired.error).toBe("bad_request");
      expect(expired.text).toBe("This request expired, ask again.");
      expect(expired.chunks("discord")).toEqual([
        "This request expired, ask again.",
      ]);
      expect(expired.pendingApprovals).toEqual([]);

      const clearedRecord = await store.profiles.get(
        "assistant:pending",
        "ttl-thread",
      );
      expect(clearedRecord).toEqual({ cleared: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears stale pending approval when a new respond() runs on the same thread", async () => {
    const store = memoryStore();
    const danger = defineTool({
      description: "Dangerous op",
      schema: z.object({}),
      needsApproval: true,
      execute: async () => ({ ok: true }),
    });

    const client = createAI({
      provider: "openai",
      apiKey: "sk-mock",
      onError: false,
    });

    const assistant = createAssistant({
      client,
      store,
      persona: "Helper",
      model: makeMockModel((n) => {
        if (n === 1) {
          return {
            finishReason: "tool-calls",
            toolCalls: [
              {
                toolCallId: "tc_stale",
                toolName: "danger",
                input: "{}",
              },
            ],
          };
        }
        return { text: "New turn normal reply." };
      }),
      tools: { danger },
    });

    const paused = await assistant.respond({
      thread: "stale-thread",
      user: { id: "u1" },
      text: "First request",
    });
    expect(paused.pendingApprovals).toHaveLength(1);

    const nextReply = await assistant.respond({
      thread: "stale-thread",
      user: { id: "u1" },
      text: "Actually never mind, tell me a joke",
    });
    expect(nextReply.text).toBe("New turn normal reply.");

    const oldButtonClick = await assistant.resume({
      thread: "stale-thread",
      approvals: [{ id: paused.pendingApprovals[0].id, approved: true }],
    });
    expect(oldButtonClick.error).toBe("bad_request");
    expect(oldButtonClick.text).toBe("This request expired, ask again.");
  });
});

describe("stripKnowledgeToolHistory", () => {
  it("drops search_knowledge calls together with their results", () => {
    const history: ModelMessage[] = [
      { role: "user", content: "when is the next update" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          { type: "tool-call", toolCallId: "a", toolName: "search_knowledge", input: { query: "update" } },
          { type: "tool-call", toolCallId: "b", toolName: "escalate_to_staff", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "a", toolName: "search_knowledge", output: { type: "json", value: { secret: 1 } } },
          { type: "tool-result", toolCallId: "b", toolName: "escalate_to_staff", output: { type: "json", value: { ok: true } } },
        ],
      },
      { role: "assistant", content: [{ type: "tool-call", toolCallId: "c", toolName: "search_knowledge", input: {} }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "c", toolName: "search_knowledge", output: { type: "json", value: {} } }] },
      { role: "assistant", content: [{ type: "text", text: "Coming in 2027." }] },
    ];

    expect(stripKnowledgeToolHistory(history)).toEqual([
      { role: "user", content: "when is the next update" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Let me check." },
          { type: "tool-call", toolCallId: "b", toolName: "escalate_to_staff", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool-result", toolCallId: "b", toolName: "escalate_to_staff", output: { type: "json", value: { ok: true } } },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Coming in 2027." }] },
    ]);
  });
});
