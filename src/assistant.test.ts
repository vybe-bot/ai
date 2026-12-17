import type { LanguageModelV4 } from "@ai-sdk/provider";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createAssistant } from "./assistant.js";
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
});
