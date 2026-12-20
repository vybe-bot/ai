import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAI } from "../client.js";
import type { DiscordGuildLike } from "../platform/discord-tools.js";
import { memoryStore } from "../store/memory-store.js";
import {
  aiChannel,
  CALL_STAFF_CUSTOM_ID,
  moderator,
  persona,
  recipes,
  serverHelper,
  ticketSupport,
} from "./index.js";

afterEach(() => {
  vi.useRealTimers();
});

function makeMockModel(
  handler: (callIndex: number, opts: any) => {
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
      if (res.text) content.push({ type: "text", text: res.text });
      if (res.toolCalls) {
        for (const tc of res.toolCalls) content.push({ type: "tool-call", ...tc });
      }
      return {
        content,
        finishReason: {
          unified: res.finishReason ?? "stop",
          raw: res.finishReason ?? "stop",
        },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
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

function createFakeDiscordClient(botId = "bot-1") {
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>();
  return {
    user: { id: botId },
    on(event: string, fn: (...args: any[]) => unknown) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    async emit(event: string, ...args: any[]) {
      for (const fn of listeners.get(event) ?? []) {
        await fn(...args);
      }
    },
  };
}

describe("L4 recipes", () => {
  it("keeps every recipe file strictly under 150 lines", () => {
    const dir = dirname(fileURLToPath(import.meta.url));
    const files = ["ai-channel.ts", "ticket-support.ts", "server-helper.ts", "moderator.ts", "persona.ts"];
    for (const file of files) {
      const lines = readFileSync(join(dir, file), "utf8").split(/\r?\n/).length;
      expect(lines, `${file} has ${lines} lines`).toBeLessThan(150);
    }
    expect(Object.keys(recipes)).toEqual([
      "aiChannel",
      "ticketSupport",
      "serverHelper",
      "moderator",
      "persona",
    ]);
  });

  it("aiChannel configures a guild channel via /ai setup and replies without mention there, or on mention elsewhere", async () => {
    const store = memoryStore();
    const client = createAI({ provider: "openai", apiKey: "sk-mock", onError: false });
    const receivedTexts: string[] = [];
    const model = makeMockModel((_n, opts) => {
      const last = opts.prompt[opts.prompt.length - 1];
      const text = typeof last.content === "string" ? last.content : last.content[0]?.text ?? "";
      receivedTexts.push(text);
      return { text: `Echo: ${text}` };
    });

    const recipe = aiChannel({ store, client, model });
    expect(recipe.commands[0].name).toBe("ai");
    const discord = createFakeDiscordClient("bot-1");
    recipe.register(discord);

    const setupReplies: unknown[] = [];
    await discord.emit("interactionCreate", {
      commandName: "ai",
      guildId: "g-1",
      channelId: "ch-general",
      options: {
        getSubcommand: () => "setup",
        getChannel: (name: string) => (name === "channel" ? { id: "ch-ai" } : null),
      },
      reply: async (p: unknown) => { setupReplies.push(p); },
    });
    expect(setupReplies).toHaveLength(1);
    expect(await store.profiles.get("recipe:ai-channel", "g-1")).toEqual({ channelId: "ch-ai" });

    const generalReplies: unknown[] = [];
    await discord.emit("messageCreate", {
      id: "m-1",
      content: "no mention here",
      guildId: "g-1",
      channelId: "ch-general",
      author: { id: "u-1", username: "Alice" },
      channel: { id: "ch-general" },
      reply: async (p: unknown) => { generalReplies.push(p); },
    });
    expect(generalReplies).toHaveLength(0);

    const aiReplies: unknown[] = [];
    await discord.emit("messageCreate", {
      id: "m-2",
      content: "hello ai channel",
      guildId: "g-1",
      channelId: "ch-ai",
      author: { id: "u-1", username: "Alice" },
      channel: { id: "ch-ai" },
      reply: async (p: unknown) => { aiReplies.push(p); },
    });
    expect(aiReplies).toEqual(["Echo: hello ai channel"]);

    const mentionReplies: unknown[] = [];
    await discord.emit("messageCreate", {
      id: "m-3",
      content: "<@bot-1> help me",
      guildId: "g-1",
      channelId: "ch-general",
      author: { id: "u-1", username: "Alice" },
      channel: { id: "ch-general" },
      mentions: { has: (id: string) => id === "bot-1" },
      reply: async (p: unknown) => { mentionReplies.push(p); },
    });
    expect(mentionReplies).toEqual(["Echo: help me"]);
    expect(receivedTexts).toEqual(["hello ai channel", "help me"]);
  });

  it("ticketSupport auto-answers in ticket channels, pauses when staff speaks, and handles Call Staff button", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));

    const store = memoryStore();
    const client = createAI({ provider: "openai", apiKey: "sk-mock", onError: false });
    const model = makeMockModel(() => ({ text: "Try restarting your client." }));

    const recipe = ticketSupport({
      store,
      client,
      model,
      isTicketChannel: (msg) => msg.channel?.name?.startsWith("ticket-") ?? false,
      staffRoleIds: ["role-staff"],
      pauseMinutes: 15,
    });
    const discord = createFakeDiscordClient("bot-1");
    recipe.register(discord);

    const userReplies: any[] = [];
    await discord.emit("messageCreate", {
      id: "m-1",
      content: "I cannot log in",
      guildId: "g-1",
      channelId: "t-1",
      author: { id: "u-1", username: "Alice" },
      member: { roles: ["role-member"] },
      channel: { id: "t-1", name: "ticket-1" },
      reply: async (p: unknown) => { userReplies.push(p); },
    });
    expect(userReplies).toHaveLength(1);
    expect(userReplies[0].content).toBe("Try restarting your client.");
    expect(userReplies[0].components[0].components[0].custom_id).toBe(CALL_STAFF_CUSTOM_ID);

    // Staff speaks -> AI pauses for 15 minutes and does not reply
    const staffReplies: any[] = [];
    await discord.emit("messageCreate", {
      id: "m-2",
      content: "I'm taking over this ticket.",
      guildId: "g-1",
      channelId: "t-1",
      author: { id: "staff-1", username: "Mod" },
      member: { roles: ["role-staff"] },
      channel: { id: "t-1", name: "ticket-1" },
      reply: async (p: unknown) => { staffReplies.push(p); },
    });
    expect(staffReplies).toHaveLength(0);

    // User speaks 5 minutes later -> still paused
    vi.advanceTimersByTime(5 * 60_000);
    await discord.emit("messageCreate", {
      id: "m-3",
      content: "Thanks mod!",
      guildId: "g-1",
      channelId: "t-1",
      author: { id: "u-1", username: "Alice" },
      member: { roles: ["role-member"] },
      channel: { id: "t-1", name: "ticket-1" },
      reply: async (p: unknown) => { userReplies.push(p); },
    });
    expect(userReplies).toHaveLength(1);

    // After 15 minutes total -> AI resumes answering
    vi.advanceTimersByTime(11 * 60_000);
    await discord.emit("messageCreate", {
      id: "m-4",
      content: "Still stuck",
      guildId: "g-1",
      channelId: "t-1",
      author: { id: "u-1", username: "Alice" },
      member: { roles: ["role-member"] },
      channel: { id: "t-1", name: "ticket-1" },
      reply: async (p: unknown) => { userReplies.push(p); },
    });
    expect(userReplies).toHaveLength(2);

    // Clicking Call Staff pings staffRoleIds and pauses the bot in that ticket
    const buttonReplies: any[] = [];
    await discord.emit("interactionCreate", {
      customId: CALL_STAFF_CUSTOM_ID,
      channelId: "t-1",
      reply: async (p: unknown) => { buttonReplies.push(p); },
    });
    expect(buttonReplies[0].content).toContain("<@&role-staff>");

    await discord.emit("messageCreate", {
      id: "m-5",
      content: "Are you still there?",
      guildId: "g-1",
      channelId: "t-1",
      author: { id: "u-1", username: "Alice" },
      member: { roles: ["role-member"] },
      channel: { id: "t-1", name: "ticket-1" },
      reply: async (p: unknown) => { userReplies.push(p); },
    });
    expect(userReplies).toHaveLength(2);
  });

  it("ticketSupport exposes escalate_to_staff tool and calls onClose hook", async () => {
    const store = memoryStore();
    const client = createAI({ provider: "openai", apiKey: "sk-mock", onError: false });
    const onClose = vi.fn();
    const model = makeMockModel((n) => {
      if (n === 1) {
        return {
          finishReason: "tool-calls",
          toolCalls: [
            {
              toolCallId: "tc-esc",
              toolName: "escalate_to_staff",
              input: JSON.stringify({ reason: "User asked for human" }),
            },
          ],
        };
      }
      return { text: "I've escalated this to our staff team." };
    });

    const sent: unknown[] = [];
    const recipe = ticketSupport({
      store,
      client,
      model,
      isTicketChannel: () => true,
      staffRoleIds: ["role-staff"],
      pauseMinutes: 15,
      onClose,
    });
    const discord = createFakeDiscordClient("bot-1");
    recipe.register(discord);

    const replies: any[] = [];
    await discord.emit("messageCreate", {
      id: "m-esc",
      content: "I want a human please",
      guildId: "g-1",
      channelId: "t-esc",
      author: { id: "u-1", username: "Alice" },
      member: { roles: ["role-member"] },
      channel: {
        id: "t-esc",
        name: "ticket-esc",
        send: async (p: unknown) => { sent.push(p); },
      },
      reply: async (p: unknown) => { replies.push(p); },
    });

    expect(sent).toEqual(["<@&role-staff> — Reason: User asked for human"]);
    const pauseState = await store.profiles.get("recipe:ticket-pause", "t-esc");
    expect(typeof pauseState?.pausedUntil).toBe("number");
    expect((pauseState?.pausedUntil as number) > Date.now()).toBe(true);

    await recipe.closeTicket({
      ticketId: "t-esc",
      guildId: "g-1",
      transcript: [{ author: "Alice", text: "I want a human please" }],
      resolvedBy: "staff-1",
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ticketSupport does not pause when escalate_to_staff notification fails and falls back to msg.reply", async () => {
    const store = memoryStore();
    const client = createAI({ provider: "openai", apiKey: "sk-mock", onError: false });
    const model = makeMockModel((n) =>
      n === 1
        ? {
            finishReason: "tool-calls",
            toolCalls: [{ toolCallId: "tc-fail", toolName: "escalate_to_staff", input: "{}" }],
          }
        : { text: "Could not reach staff right now." },
    );

    const recipe = ticketSupport({
      store,
      client,
      model,
      isTicketChannel: () => true,
      staffRoleIds: ["role-staff"],
      pauseMinutes: 15,
    });
    const discord = createFakeDiscordClient("bot-1");
    recipe.register(discord);

    const replies: unknown[] = [];
    await discord.emit("messageCreate", {
      id: "m-fail",
      content: "Need help",
      guildId: "g-1",
      channelId: "t-fail",
      author: { id: "u-1", username: "Alice" },
      member: { roles: ["role-member"] },
      channel: {
        id: "t-fail",
        send: async () => {
          throw new Error("missing send permission");
        },
      },
      reply: async (p: unknown) => { replies.push(p); },
    });

    const pauseState = await store.profiles.get("recipe:ticket-pause", "t-fail");
    expect(pauseState).toBeNull();
  });

  it("serverHelper supports /ask teach/forget/list/question, admin checks, and guild Discord tools + snapshot", async () => {
    const store = memoryStore();
    const client = createAI({ provider: "openai", apiKey: "sk-mock", onError: false });
    let capturedSystem = "";
    const model = makeMockModel((n, opts) => {
      if (n === 1) {
        capturedSystem = opts.prompt.find((m: any) => m.role === "system")?.content ?? "";
        return {
          finishReason: "tool-calls",
          toolCalls: [{ toolCallId: "tc-kb", toolName: "search_knowledge", input: JSON.stringify({ query: "apply" }) }],
        };
      }
      return { text: "Check #applications to apply!" };
    });

    const guild: DiscordGuildLike = {
      id: "g-1",
      name: "Vybe Community",
      memberCount: 120,
      channels: {
        cache: new Map([
          ["c-1", { id: "c-1", name: "applications", type: 0, position: 1 }],
        ]),
      },
      roles: { cache: new Map([["r-admin", { id: "r-admin", name: "Admin", position: 10 }]]) },
    };

    const recipe = serverHelper({ store, client, model, adminRoleIds: ["r-admin"] });
    expect(recipe.commands[0].name).toBe("ask");
    const discord = createFakeDiscordClient("bot-1");
    recipe.register(discord);

    // Non-admin cannot teach
    const deniedReplies: any[] = [];
    await discord.emit("interactionCreate", {
      commandName: "ask",
      guildId: "g-1",
      guild,
      user: { id: "u-1", username: "Alice" },
      member: { id: "u-1", roles: { cache: new Map() } },
      options: {
        getSubcommand: () => "teach",
        getString: (k: string) => (k === "title" ? "Apps" : "Apply in #applications"),
      },
      reply: async (p: unknown) => { deniedReplies.push(p); },
    });
    expect(deniedReplies[0].ephemeral).toBe(true);
    expect(deniedReplies[0].content).toMatch(/admin/i);

    // Admin teaches a doc
    const adminMember = { id: "u-admin", roles: { cache: new Map([["r-admin", { id: "r-admin", name: "Admin" }]]) } };
    const teachReplies: any[] = [];
    await discord.emit("interactionCreate", {
      commandName: "ask",
      guildId: "g-1",
      guild,
      user: { id: "u-admin", username: "Bob" },
      member: adminMember,
      options: {
        getSubcommand: () => "teach",
        getString: (k: string) => (k === "title" ? "Apps" : "Apply in #applications"),
      },
      reply: async (p: unknown) => { teachReplies.push(p); },
    });
    const docId = teachReplies[0].content.match(/`([^`]+)`/)![1];

    // List docs
    const listReplies: any[] = [];
    await discord.emit("interactionCreate", {
      commandName: "ask",
      guildId: "g-1",
      guild,
      user: { id: "u-1", username: "Alice" },
      options: { getSubcommand: () => "list" },
      reply: async (p: unknown) => { listReplies.push(p); },
    });
    expect(listReplies[0].content).toContain("Apps");

    // Verify discordTools are attached for guild context: messages omitted without member, included with member
    const ctxToolsWithoutMember = await recipe.assistant.tools({
      thread: "c-1",
      guildId: "g-1",
      user: { id: "u-1" },
      context: { guild },
    });
    expect(Object.keys(ctxToolsWithoutMember)).toContain("list_channels");
    expect(Object.keys(ctxToolsWithoutMember)).toContain("search_knowledge");
    expect(Object.keys(ctxToolsWithoutMember)).not.toContain("recent_messages");

    const ctxToolsWithMember = await recipe.assistant.tools({
      thread: "c-1",
      guildId: "g-1",
      user: { id: "u-1" },
      context: { guild, member: { id: "u-1" } },
    });
    expect(Object.keys(ctxToolsWithMember)).toContain("recent_messages");
    const deniedNoPerms = await ctxToolsWithMember.recent_messages.execute({ channelId: "c-1" });
    expect(deniedNoPerms).toMatchObject({ messages: [], error: "Access denied for this channel." });

    // Ask question
    const askReplies: any[] = [];
    await discord.emit("interactionCreate", {
      commandName: "ask",
      guildId: "g-1",
      channelId: "c-1",
      guild,
      user: { id: "u-1", username: "Alice" },
      options: {
        getSubcommand: () => "question",
        getString: (k: string) => (k === "question" ? "How do I apply?" : null),
      },
      reply: async (p: unknown) => { askReplies.push(p); },
    });
    expect(askReplies[0]).toBe("Check #applications to apply!");
    expect(capturedSystem).toContain("Server: Vybe Community (g-1)");
    expect(capturedSystem).toContain("#applications");

    // Admin forgets doc
    const forgetReplies: any[] = [];
    await discord.emit("interactionCreate", {
      commandName: "ask",
      guildId: "g-1",
      guild,
      user: { id: "u-admin" },
      member: adminMember,
      options: {
        getSubcommand: () => "forget",
        getString: (k: string) => (k === "id" ? docId : null),
      },
      reply: async (p: unknown) => { forgetReplies.push(p); },
    });
    expect(forgetReplies[0].content).toContain("Forgot");
  });

  it("moderator classifies messages, pauses for mod approval buttons, and executes approved action", async () => {
    const store = memoryStore();
    const client = createAI({ provider: "openai", apiKey: "sk-mock", onError: false });
    const model = makeMockModel((n) => {
      if (n === 1) return { text: JSON.stringify({ label: "safe", confidence: 0.99 }) };
      if (n === 2) return { text: JSON.stringify({ label: "violation", confidence: 0.95 }) };
      if (n === 3) {
        return {
          finishReason: "tool-calls",
          toolCalls: [{ toolCallId: "tc-to", toolName: "timeout", input: JSON.stringify({ userId: "u-bad", minutes: 10, reason: "Spam" }) }],
        };
      }
      return { text: "Timed out u-bad for 10 minutes." };
    });

    const timeoutSpy = vi.fn(async () => {});
    const guild = {
      id: "g-1",
      members: { cache: new Map([["u-bad", { id: "u-bad", timeout: timeoutSpy }]]) },
    };

    const recipe = moderator({
      store,
      client,
      model,
      rules: ["No spam or scam links"],
      modRoleIds: ["r-mod"],
    });
    const discord = createFakeDiscordClient("bot-1");
    recipe.register(discord);

    // Safe message -> ignored
    const safeReplies: any[] = [];
    await discord.emit("messageCreate", {
      id: "m-1",
      content: "Good morning everyone!",
      guildId: "g-1",
      channelId: "c-1",
      guild,
      author: { id: "u-good", username: "Good" },
      reply: async (p: unknown) => { safeReplies.push(p); },
    });
    expect(safeReplies).toHaveLength(0);

    // Violating message -> asks for mod approval with buttons
    const modReplies: any[] = [];
    await discord.emit("messageCreate", {
      id: "m-2",
      content: "FREE CRYPTO SCAM CLICK NOW",
      guildId: "g-1",
      channelId: "c-1",
      guild,
      author: { id: "u-bad", username: "Spammer" },
      reply: async (p: unknown) => { modReplies.push(p); },
    });
    expect(modReplies).toHaveLength(1);
    expect(timeoutSpy).not.toHaveBeenCalled();
    const approveBtn = modReplies[0].components[0].components[0];
    expect(approveBtn.custom_id).toMatch(/^vybeai:mod:approve:/);

    // Non-mod cannot approve
    const nonModInteractionReplies: any[] = [];
    await discord.emit("interactionCreate", {
      customId: approveBtn.custom_id,
      guildId: "g-1",
      guild,
      user: { id: "u-1" },
      member: { id: "u-1", roles: ["r-member"] },
      reply: async (p: unknown) => { nonModInteractionReplies.push(p); },
    });
    expect(nonModInteractionReplies[0].ephemeral).toBe(true);
    expect(timeoutSpy).not.toHaveBeenCalled();

    // Moderator approves -> executes timeout
    const modInteractionReplies: any[] = [];
    await discord.emit("interactionCreate", {
      customId: approveBtn.custom_id,
      guildId: "g-1",
      guild,
      user: { id: "u-mod" },
      member: { id: "u-mod", roles: ["r-mod"] },
      reply: async (p: unknown) => { modInteractionReplies.push(p); },
    });
    expect(timeoutSpy).toHaveBeenCalledWith(10 * 60_000, "Spam");
    expect(modInteractionReplies[0].content).toBe("Timed out u-bad for 10 minutes.");
  });

  it("persona persists per-user profile across channels", async () => {
    const store = memoryStore();
    const client = createAI({ provider: "openai", apiKey: "sk-mock", onError: false });
    let systemInNewChannel = "";
    const model = makeMockModel((n, opts) => {
      if (n === 1) {
        return {
          finishReason: "tool-calls",
          toolCalls: [{
            toolCallId: "tc-prof",
            toolName: "update_user_profile",
            input: JSON.stringify({ updates: { favoriteDrink: "matcha" } }),
          }],
        };
      }
      if (n === 2) return { text: "Got it, I'll remember you love matcha!" };
      systemInNewChannel = opts.prompt.find((m: any) => m.role === "system")?.content ?? "";
      return { text: "How about some matcha?" };
    });

    const recipe = persona({
      store,
      client,
      model,
      name: "Nova",
      personality: "Warm, curious companion.",
    });
    const discord = createFakeDiscordClient("bot-1");
    recipe.register(discord);

    const dmReplies: any[] = [];
    await discord.emit("messageCreate", {
      id: "m-1",
      content: "My favorite drink is matcha",
      channelId: "dm-u1",
      author: { id: "u-1", username: "Alice" },
      reply: async (p: unknown) => { dmReplies.push(p); },
    });
    expect(dmReplies[0]).toBe("Got it, I'll remember you love matcha!");
    expect(await store.profiles.get("user", "u-1")).toEqual({ favoriteDrink: "matcha" });

    // Mentioned in a completely different guild channel: still knows Alice's profile
    const guildReplies: any[] = [];
    await discord.emit("messageCreate", {
      id: "m-2",
      content: "<@bot-1> what should I drink?",
      guildId: "g-1",
      channelId: "ch-random",
      author: { id: "u-1", username: "Alice" },
      mentions: { has: (id: string) => id === "bot-1" },
      reply: async (p: unknown) => { guildReplies.push(p); },
    });
    expect(guildReplies[0]).toBe("How about some matcha?");
    expect(systemInNewChannel).toContain("favoriteDrink: matcha");
  });

  it("moderator handles chained pending approvals by minting follow-up approval buttons", async () => {
    const store = memoryStore();
    const client = createAI({ provider: "openai", apiKey: "sk-mock", onError: false });
    const model = makeMockModel((n) => {
      if (n === 1) return { text: JSON.stringify({ label: "violation", confidence: 0.99 }) };
      if (n === 2) {
        return {
          finishReason: "tool-calls",
          toolCalls: [{ toolCallId: "tc-1", toolName: "timeout", input: JSON.stringify({ userId: "u-bad", minutes: 5, reason: "First offense" }) }],
        };
      }
      if (n === 3) {
        return {
          finishReason: "tool-calls",
          toolCalls: [{ toolCallId: "tc-2", toolName: "kick", input: JSON.stringify({ userId: "u-bad", reason: "Escalation" }) }],
        };
      }
      return { text: "Timed out and kicked u-bad." };
    });

    const timeoutSpy = vi.fn(async () => {});
    const kickSpy = vi.fn(async () => {});
    const guild = {
      id: "g-1",
      members: { cache: new Map([["u-bad", { id: "u-bad", timeout: timeoutSpy, kick: kickSpy }]]) },
    };

    const recipe = moderator({ store, client, model, rules: ["No spam"], modRoleIds: ["r-mod"] });
    const discord = createFakeDiscordClient("bot-1");
    recipe.register(discord);

    const modReplies: any[] = [];
    await discord.emit("messageCreate", {
      id: "m-1",
      content: "SPAM LINK",
      guildId: "g-1",
      channelId: "c-1",
      guild,
      author: { id: "u-bad", username: "Spammer" },
      reply: async (p: unknown) => { modReplies.push(p); },
    });
    const firstApprove = modReplies[0].components[0].components[0].custom_id;
    expect(firstApprove).toMatch(/^vybeai:mod:approve:/);

    const followUpReplies: any[] = [];
    await discord.emit("interactionCreate", {
      customId: firstApprove,
      guildId: "g-1",
      guild,
      user: { id: "u-mod" },
      member: { id: "u-mod", roles: ["r-mod"] },
      reply: async (p: unknown) => { followUpReplies.push(p); },
    });
    expect(timeoutSpy).toHaveBeenCalledWith(5 * 60_000, "First offense");
    expect(kickSpy).not.toHaveBeenCalled();
    expect(followUpReplies[0].components).toHaveLength(1);
    const secondApprove = followUpReplies[0].components[0].components[0].custom_id;
    expect(secondApprove).toMatch(/^vybeai:mod:approve:/);
    expect(secondApprove).not.toBe(firstApprove);

    const finalReplies: any[] = [];
    await discord.emit("interactionCreate", {
      customId: secondApprove,
      guildId: "g-1",
      guild,
      user: { id: "u-mod" },
      member: { id: "u-mod", roles: ["r-mod"] },
      reply: async (p: unknown) => { finalReplies.push(p); },
    });
    expect(kickSpy).toHaveBeenCalledWith("Escalation");
    expect(finalReplies[0].content).toBe("Timed out and kicked u-bad.");
  });
});
