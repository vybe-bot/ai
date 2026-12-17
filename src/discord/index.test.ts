import type {
  APIInteractionGuildMember,
  Client,
  GuildMember,
  Interaction,
  Message,
} from "discord.js";
import { describe, expect, it, vi } from "vitest";
import type { Assistant, AssistantReply } from "../assistant.js";
import { splitMessage } from "../split.js";
import {
  attachDiscord,
  discord,
  replyToDiscord,
  type DiscordAdapterInteractionLike,
  type DiscordAdapterMessageLike,
  type DiscordClientLike,
  type DiscordMemberLike,
} from "./index.js";

function makeReply(
  text: string,
  overrides: Partial<Omit<AssistantReply, "text" | "chunks">> = {},
): AssistantReply {
  return {
    text,
    chunks: (target = "discord") => splitMessage(text, target),
    pendingApprovals: overrides.pendingApprovals ?? [],
    usage: overrides.usage ?? { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    ...(overrides.error ? { error: overrides.error } : {}),
  };
}

function makeFakeAssistant(
  handlers: {
    respond?: Assistant["respond"];
    resume?: Assistant["resume"];
  } = {},
): Assistant {
  return {
    respond:
      handlers.respond ??
      vi.fn(async () => makeReply("Hello from assistant!")),
    resume:
      handlers.resume ??
      vi.fn(async () => makeReply("Resumed after approval.")),
    model: undefined,
    memory: () => null,
    knowledge: null,
    tools: async () => ({}),
  };
}

class FakeDiscordClient implements DiscordClientLike {
  readonly user = { id: "bot-1" };
  private readonly listeners = new Map<string, Set<(...args: any[]) => unknown>>();

  on(event: string, listener: (...args: any[]) => unknown): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(listener);
    return this;
  }

  off(event: string, listener: (...args: any[]) => unknown): this {
    this.listeners.get(event)?.delete(listener);
    return this;
  }

  async emit(event: string, ...args: unknown[]): Promise<void> {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const listener of [...set]) {
      await listener(...args);
    }
  }

  listenerCount(event: string): number {
    return this.listeners.get(event)?.size ?? 0;
  }
}

describe("discord adapter", () => {
  it("is structurally compatible with real discord.js v14 types at compile time", () => {
    const checkTypes = (
      realClient: Client,
      realMessage: Message,
      realInteraction: Interaction,
      realGuildMember: GuildMember,
      realApiMember: APIInteractionGuildMember,
      assistant: Assistant,
    ) => {
      const clientLike: DiscordClientLike = realClient;
      const msgLike: DiscordAdapterMessageLike = realMessage;
      const interactionLike: DiscordAdapterInteractionLike = realInteraction;
      const guildMemberLike: DiscordMemberLike = realGuildMember;
      const apiMemberLike: DiscordMemberLike = realApiMember;
      void clientLike;
      void msgLike;
      void interactionLike;
      void guildMemberLike;
      void apiMemberLike;

      const detach = discord.attach(realClient, assistant, {
        reply: "mention",
        slash: { name: "ask" },
      });
      void detach;
      return discord.replyTo(realMessage, assistant);
    };

    expect(typeof checkTypes).toBe("function");
    expect(discord.attach).toBe(attachDiscord);
    expect(discord.replyTo).toBe(replyToDiscord);
  });

  it("sends typing, passes image attachments & metadata, and splits chunks with allowedMentions", async () => {
    const longText = `${"a".repeat(1990)}\n\n${"b".repeat(50)}`;
    const respond = vi.fn(async () => makeReply(longText));
    const assistant = makeFakeAssistant({ respond });

    const sendTyping = vi.fn(async () => {});
    const channelSend = vi.fn(async () => {});
    const messageReply = vi.fn(async () => {});

    const attachments = new Map([
      [
        "a1",
        {
          url: "https://cdn.example.com/pic.png?size=large",
          contentType: "image/png",
          name: "pic.png",
        },
      ],
      [
        "a2",
        {
          url: "https://cdn.example.com/photo.webp",
          contentType: null,
          name: "photo.webp",
        },
      ],
      [
        "a3",
        {
          url: "https://cdn.example.com/notes.txt",
          contentType: "text/plain",
          name: "notes.txt",
        },
      ],
    ]);

    const message: DiscordAdapterMessageLike = {
      id: "m1",
      content: "Look at these images",
      channelId: "chan-1",
      guildId: "guild-1",
      author: { id: "user-1", username: "alice", globalName: "Alice" },
      member: { displayName: "Alice (Mod)" },
      guild: { id: "guild-1", preferredLocale: "fr" },
      channel: { id: "chan-1", sendTyping, send: channelSend },
      attachments,
      reply: messageReply,
    };

    await discord.replyTo(message, assistant);

    expect(sendTyping).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: "chan-1",
        user: { id: "user-1", name: "Alice (Mod)" },
        text: "Look at these images",
        images: [
          "https://cdn.example.com/pic.png?size=large",
          "https://cdn.example.com/photo.webp",
        ],
        guildId: "guild-1",
        locale: "fr",
        context: expect.objectContaining({
          guildId: "guild-1",
          channelId: "chan-1",
        }),
      }),
    );

    expect(messageReply).toHaveBeenCalledTimes(1);
    expect(messageReply).toHaveBeenCalledWith({
      content: "a".repeat(1990),
      allowedMentions: { parse: [] },
    });
    expect(channelSend).toHaveBeenCalledTimes(1);
    expect(channelSend).toHaveBeenCalledWith({
      content: "b".repeat(50),
      allowedMentions: { parse: [] },
    });
  });

  it("attaches approval ActionRow buttons when pendingApprovals exist", async () => {
    const assistant = makeFakeAssistant({
      respond: vi.fn(async () =>
        makeReply("Need permission to delete.", {
          pendingApprovals: [
            { id: "apr-1", toolName: "delete_message", args: { id: "m9" } },
          ],
        }),
      ),
    });

    const messageReply = vi.fn(async () => {});
    await discord.replyTo(
      {
        id: "m1",
        content: "clean up",
        channelId: "chan-1",
        author: { id: "u1", username: "bob" },
        channel: { id: "chan-1" },
        reply: messageReply,
      },
      assistant,
    );

    expect(messageReply).toHaveBeenCalledWith({
      content: "Need permission to delete.",
      allowedMentions: { parse: [] },
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: "Approve (delete_message)",
              custom_id: "vybeai:approve:apr-1",
            },
            {
              type: 2,
              style: 4,
              label: "Deny",
              custom_id: "vybeai:deny:apr-1",
            },
          ],
        },
      ],
    });
  });

  it("ignores bots/self, filters channels & threads, and respects mention vs always", async () => {
    const client = new FakeDiscordClient();
    const respond = vi.fn(async () => makeReply("Pong"));
    const assistant = makeFakeAssistant({ respond });

    const detach = discord.attach(client, assistant, {
      reply: "mention",
      channels: ["allowed-chan"],
      threads: true,
    });

    const replyFn = vi.fn(async () => {});

    // Bot message -> ignored
    await client.emit("messageCreate", {
      content: "<@bot-1> hi",
      channelId: "allowed-chan",
      guildId: "g1",
      author: { id: "other-bot", bot: true },
      reply: replyFn,
    });

    // Self message -> ignored
    await client.emit("messageCreate", {
      content: "<@bot-1> hi",
      channelId: "allowed-chan",
      guildId: "g1",
      author: { id: "bot-1", bot: false },
      reply: replyFn,
    });

    // Wrong channel -> ignored
    await client.emit("messageCreate", {
      content: "<@bot-1> hi",
      channelId: "other-chan",
      guildId: "g1",
      author: { id: "u1" },
      reply: replyFn,
    });

    // Allowed channel, but no mention -> ignored
    await client.emit("messageCreate", {
      content: "just chatting",
      channelId: "allowed-chan",
      guildId: "g1",
      author: { id: "u1" },
      reply: replyFn,
    });

    expect(respond).not.toHaveBeenCalled();

    // Thread whose parentId is in allowed channels, with mention -> handled
    await client.emit("messageCreate", {
      content: "hey <@!bot-1> help",
      channelId: "thread-1",
      guildId: "g1",
      author: { id: "u1", username: "alice" },
      channel: { id: "thread-1", parentId: "allowed-chan" },
      reply: replyFn,
    });

    expect(respond).toHaveBeenCalledTimes(1);
    expect(replyFn).toHaveBeenCalledTimes(1);

    // Detach removes listeners
    detach();
    expect(client.listenerCount("messageCreate")).toBe(0);
    expect(client.listenerCount("interactionCreate")).toBe(0);

    // DM channel without mention -> handled when not restricted by channels
    const dmClient = new FakeDiscordClient();
    const dmRespond = vi.fn(async () => makeReply("DM!"));
    discord.attach(dmClient, makeFakeAssistant({ respond: dmRespond }), {
      reply: "mention",
    });
    await dmClient.emit("messageCreate", {
      content: "hello in dm",
      channelId: "dm-1",
      guildId: null,
      author: { id: "u2", username: "carol" },
      channel: { id: "dm-1", isDMBased: () => true },
      reply: vi.fn(async () => {}),
    });
    expect(dmRespond).toHaveBeenCalledTimes(1);

    // threads: false rejects thread whose parentId is in channels
    const noThreadClient = new FakeDiscordClient();
    const noThreadRespond = vi.fn(async () => makeReply("Thread!"));
    discord.attach(
      noThreadClient,
      makeFakeAssistant({ respond: noThreadRespond }),
      {
        reply: "always",
        channels: ["allowed-chan"],
        threads: false,
      },
    );
    await noThreadClient.emit("messageCreate", {
      content: "hello thread",
      channelId: "thread-2",
      guildId: "g1",
      author: { id: "u1" },
      channel: { id: "thread-2", parentId: "allowed-chan" },
      reply: vi.fn(async () => {}),
    });
    expect(noThreadRespond).not.toHaveBeenCalled();

    // Test "always" mode
    const alwaysClient = new FakeDiscordClient();
    const alwaysRespond = vi.fn(async () => makeReply("Always!"));
    discord.attach(alwaysClient, makeFakeAssistant({ respond: alwaysRespond }), {
      reply: "always",
    });
    await alwaysClient.emit("messageCreate", {
      content: "unmentioned",
      channelId: "c1",
      guildId: "g1",
      author: { id: "u1" },
      reply: vi.fn(async () => {}),
    });
    expect(alwaysRespond).toHaveBeenCalledTimes(1);
  });

  it("handles approval buttons with canApprove and resumes assistant", async () => {
    const client = new FakeDiscordClient();
    const resume = vi.fn(async () => makeReply("Action executed!"));
    const assistant = makeFakeAssistant({ resume });
    const canApprove = vi.fn(async (interaction: DiscordAdapterInteractionLike) => {
      return interaction.user?.id === "admin-1";
    });

    discord.attach(client, assistant, { canApprove });

    // Unauthorized user denied
    const deniedReply = vi.fn(async () => {});
    const deniedUpdate = vi.fn(async () => {});
    await client.emit("interactionCreate", {
      customId: "vybeai:approve:apr-42",
      channelId: "chan-1",
      user: { id: "regular-1", username: "user" },
      isButton: () => true,
      reply: deniedReply,
      update: deniedUpdate,
    });

    expect(resume).not.toHaveBeenCalled();
    expect(deniedReply).toHaveBeenCalledWith(
      expect.objectContaining({
        ephemeral: true,
        allowedMentions: { parse: [] },
      }),
    );

    // Authorized user approves
    const allowedUpdate = vi.fn(async () => {});
    await client.emit("interactionCreate", {
      customId: "vybeai:approve:apr-42",
      channelId: "chan-1",
      guildId: "g1",
      user: { id: "admin-1", globalName: "Admin" },
      isButton: () => true,
      update: allowedUpdate,
    });

    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: "chan-1",
        approvals: [{ id: "apr-42", approved: true }],
        user: { id: "admin-1", name: "Admin" },
        guildId: "g1",
      }),
    );
    expect(allowedUpdate).toHaveBeenCalledWith({
      content: "Action executed!",
      allowedMentions: { parse: [] },
      components: [],
    });

    // Deny button passes approved: false
    const denyUpdate = vi.fn(async () => {});
    await client.emit("interactionCreate", {
      customId: "vybeai:deny:apr-99",
      channelId: "chan-1",
      user: { id: "admin-1", username: "admin" },
      isButton: () => true,
      update: denyUpdate,
    });
    expect(resume).toHaveBeenLastCalledWith(
      expect.objectContaining({
        approvals: [{ id: "apr-99", approved: false }],
      }),
    );
  });

  it("handles slash command /ask with deferReply, editReply, followUp, and approval buttons", async () => {
    const client = new FakeDiscordClient();
    const longAnswer = `${"x".repeat(1995)}\n\n${"y".repeat(30)}`;
    const respond = vi.fn(async () =>
      makeReply(longAnswer, {
        pendingApprovals: [
          { id: "apr-cmd", toolName: "ban_user", args: { userId: "u9" } },
        ],
      }),
    );
    const assistant = makeFakeAssistant({ respond });

    discord.attach(client, assistant, { slash: { name: "ask" } });

    const deferReply = vi.fn(async () => {});
    const editReply = vi.fn(async () => {});
    const followUp = vi.fn(async () => {});

    await client.emit("interactionCreate", {
      commandName: "ask",
      channelId: "chan-9",
      guildId: "g9",
      locale: "en-US",
      user: { id: "u9", username: "tester" },
      isButton: () => false,
      isChatInputCommand: () => true,
      options: {
        getString: (name: string) => (name === "question" ? "How do I deploy?" : null),
      },
      deferReply,
      editReply,
      followUp,
    });

    expect(deferReply).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: "chan-9",
        text: "How do I deploy?",
        user: { id: "u9", name: "tester" },
        guildId: "g9",
        locale: "en-US",
      }),
    );
    expect(editReply).toHaveBeenCalledWith({
      content: "x".repeat(1995),
      allowedMentions: { parse: [] },
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: "Approve (ban_user)",
              custom_id: "vybeai:approve:apr-cmd",
            },
            {
              type: 2,
              style: 4,
              label: "Deny",
              custom_id: "vybeai:deny:apr-cmd",
            },
          ],
        },
      ],
    });
    expect(followUp).toHaveBeenCalledWith({
      content: "y".repeat(30),
      allowedMentions: { parse: [] },
    });
  });

  it("enforces safe default canApprove (denies third party, allows requester and ManageGuild/Admin)", async () => {
    const client = new FakeDiscordClient();
    const respond = vi.fn(async () =>
      makeReply("Need approval.", {
        pendingApprovals: [
          { id: "apr-safe-1", toolName: "delete_msg", args: {} },
          { id: "apr-safe-2", toolName: "kick_user", args: {} },
          { id: "apr-safe-3", toolName: "ban_user", args: {} },
          { id: "apr-safe-4", toolName: "purge", args: {} },
        ],
      }),
    );
    const resume = vi.fn(async () => makeReply("Approved and executed."));
    const assistant = makeFakeAssistant({ respond, resume });

    discord.attach(client, assistant, { reply: "always" });

    // Requester triggers approvals via messageCreate -> replyToDiscord
    await client.emit("messageCreate", {
      content: "do dangerous stuff",
      channelId: "chan-safe",
      guildId: "g-safe",
      author: { id: "requester-1", username: "req" },
      reply: vi.fn(async () => {}),
    });

    // 1. Unprivileged third party is denied with ephemeral flags: 64
    const thirdPartyReply = vi.fn(async () => {});
    await client.emit("interactionCreate", {
      customId: "vybeai:approve:apr-safe-1",
      channelId: "chan-safe",
      guildId: "g-safe",
      user: { id: "stranger-1", username: "stranger" },
      member: { permissions: "0" },
      isButton: () => true,
      reply: thirdPartyReply,
    });
    expect(resume).not.toHaveBeenCalled();
    expect(thirdPartyReply).toHaveBeenCalledWith({
      content: "Only the requester or a server manager can approve this action.",
      allowedMentions: { parse: [] },
      flags: 64,
    });

    // 2. Original requester is allowed
    const reqUpdate = vi.fn(async () => {});
    await client.emit("interactionCreate", {
      customId: "vybeai:approve:apr-safe-1",
      channelId: "chan-safe",
      guildId: "g-safe",
      user: { id: "requester-1", username: "req" },
      isButton: () => true,
      update: reqUpdate,
    });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(reqUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ content: "Approved and executed." }),
    );

    // 3. ManageGuild member via .has() is allowed
    await client.emit("interactionCreate", {
      customId: "vybeai:approve:apr-safe-2",
      channelId: "chan-safe",
      guildId: "g-safe",
      user: { id: "mod-has" },
      member: {
        permissions: {
          has: (perm: string | bigint) => perm === "ManageGuild",
        },
      },
      isButton: () => true,
      update: vi.fn(async () => {}),
    });
    expect(resume).toHaveBeenCalledTimes(2);

    // 4. ManageGuild member via string bitfield (1n << 5n = 32) is allowed
    await client.emit("interactionCreate", {
      customId: "vybeai:approve:apr-safe-3",
      channelId: "chan-safe",
      guildId: "g-safe",
      user: { id: "mod-str" },
      member: { permissions: "32" },
      isButton: () => true,
      update: vi.fn(async () => {}),
    });
    expect(resume).toHaveBeenCalledTimes(3);

    // 5. Administrator member via bigint bitfield (1n << 3n = 8n) is allowed
    await client.emit("interactionCreate", {
      customId: "vybeai:approve:apr-safe-4",
      channelId: "chan-safe",
      guildId: "g-safe",
      user: { id: "admin-bigint" },
      member: { permissions: 1n << 3n },
      isButton: () => true,
      update: vi.fn(async () => {}),
    });
    expect(resume).toHaveBeenCalledTimes(4);
  });

  it("allows anyone when explicit canApprove: () => true is passed and handles expired/unknown approval cleanly", async () => {
    const client = new FakeDiscordClient();
    const resume = vi.fn(async () =>
      makeReply("This request expired, ask again.", { error: "bad_request" }),
    );
    const assistant = makeFakeAssistant({ resume });

    discord.attach(client, assistant, { canApprove: () => true });

    const updateFn = vi.fn(async () => {});
    await client.emit("interactionCreate", {
      customId: "vybeai:approve:unknown-expired-id",
      channelId: "chan-exp",
      user: { id: "random-anyone", username: "anyone" },
      isButton: () => true,
      update: updateFn,
    });

    expect(resume).toHaveBeenCalledTimes(1);
    expect(updateFn).toHaveBeenCalledWith({
      content: "This request expired, ask again.",
      allowedMentions: { parse: [] },
      components: [],
    });
  });
});
