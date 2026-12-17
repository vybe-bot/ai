import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discordSnapshot,
  discordTools,
  type DiscordChannelLike,
  type DiscordGuildLike,
  type DiscordMemberLike,
  type DiscordMessageLike,
  type DiscordRoleLike,
} from "./discord-tools.js";
import { streamToMessage, typing } from "./io.js";
import {
  createTelegramMessageCache,
  recordTelegramMessage,
  telegramTools,
  type TelegramContextLike,
} from "./telegram-tools.js";

afterEach(() => {
  vi.useRealTimers();
});

function createFakeGuild(): {
  guild: DiscordGuildLike;
  regularMember: DiscordMemberLike;
  adminMember: DiscordMemberLike;
} {
  const everyoneRole: DiscordRoleLike = { id: "r0", name: "@everyone", position: 0 };
  const memberRole: DiscordRoleLike = { id: "r1", name: "Member", position: 1, color: 0x3498db };
  const modRole: DiscordRoleLike = { id: "r2", name: "Moderator", position: 5, hoist: true };

  const regularMember: DiscordMemberLike = {
    id: "u1",
    displayName: "Alice",
    user: { id: "u1", username: "alice", globalName: "Alice" },
    roles: { cache: new Map([[memberRole.id, memberRole]]) },
  };
  const adminMember: DiscordMemberLike = {
    id: "u2",
    displayName: "Bob",
    user: { id: "u2", username: "bob" },
    roles: { cache: new Map([[modRole.id, modRole]]) },
  };

  const makeMessages = (count: number): DiscordMessageLike[] =>
    Array.from({ length: count }, (_, idx) => ({
      id: `m${idx + 1}`,
      content: `Message ${idx + 1}`,
      author: { id: "u1", username: "alice" },
      createdAt: new Date(1_700_000_000_000 + idx * 1000),
    }));

  const generalChannel: DiscordChannelLike = {
    id: "c1",
    name: "general",
    type: 0,
    topic: "General chat",
    position: 1,
    permissionsFor: () => ({
      has: (perm) => perm === "ViewChannel" || perm === "ReadMessageHistory",
    }),
    messages: {
      fetch: async (opts) => makeMessages(opts?.limit ?? 20),
    },
  };

  const modChannel: DiscordChannelLike = {
    id: "c2",
    name: "mod-only",
    type: 0,
    position: 2,
    permissionsFor: (m) => ({
      has: (perm) =>
        (perm === "ViewChannel" || perm === "ReadMessageHistory") &&
        m.id === adminMember.id,
    }),
    messages: {
      fetch: async (opts) => makeMessages(opts?.limit ?? 20),
    },
  };

  const voiceChannel: DiscordChannelLike = {
    id: "c3",
    name: "Lounge",
    type: 2,
    position: 3,
    // Bitfield check (1n << 10n is ViewChannel)
    permissionsFor: () => 1n << 10n,
  };

  const guild: DiscordGuildLike = {
    id: "g1",
    name: "Vybe Guild",
    description: "Community server",
    memberCount: 42,
    ownerId: "u2",
    channels: {
      cache: new Map([
        [generalChannel.id, generalChannel],
        [modChannel.id, modChannel],
        [voiceChannel.id, voiceChannel],
      ]),
    },
    roles: {
      cache: new Map([
        [everyoneRole.id, everyoneRole],
        [memberRole.id, memberRole],
        [modRole.id, modRole],
      ]),
    },
    members: {
      cache: new Map([[regularMember.id, regularMember]]),
      fetch: async (arg) => {
        if (arg === "u2") return adminMember;
        return null;
      },
    },
  };

  return { guild, regularMember, adminMember };
}

describe("discordTools and discordSnapshot", () => {
  it("filters channels and messages by member ViewChannel permissions", async () => {
    const { guild, regularMember, adminMember } = createFakeGuild();

    const regularTools = discordTools(guild, { member: regularMember });
    const visibleForRegular = await regularTools.list_channels.execute({});
    expect(visibleForRegular.channels.map((c: { name: string }) => c.name)).toEqual([
      "general",
      "Lounge",
    ]);

    const deniedMessages = await regularTools.recent_messages.execute({
      channelId: "c2",
      limit: 10,
    });
    expect(deniedMessages.messages).toEqual([]);
    expect(deniedMessages.error).toMatch(/access denied/i);

    const adminTools = discordTools(guild, { member: adminMember });
    const visibleForAdmin = await adminTools.list_channels.execute({});
    expect(visibleForAdmin.channels.map((c: { name: string }) => c.name)).toEqual([
      "general",
      "mod-only",
      "Lounge",
    ]);

    const clamped = await adminTools.recent_messages.execute({
      channelId: "c1",
      limit: 200,
    });
    expect(clamped.messages).toHaveLength(50);
  });

  it("denies recent_messages when ViewChannel is granted but ReadMessageHistory is missing", async () => {
    const { regularMember } = createFakeGuild();
    const viewOnlyChannel: DiscordChannelLike = {
      id: "c-view",
      name: "announcements",
      type: 0,
      permissionsFor: () => ({ has: (perm) => perm === "ViewChannel" }),
      messages: {
        fetch: async () => [{ id: "m1", content: "Secret history" }],
      },
    };
    const bitfieldViewOnlyChannel: DiscordChannelLike = {
      id: "c-bits",
      name: "bits-only",
      type: 0,
      permissionsFor: () => 1n << 10n,
      messages: {
        fetch: async () => [{ id: "m2", content: "Secret bitfield history" }],
      },
    };
    const readableBitfieldChannel: DiscordChannelLike = {
      id: "c-ok",
      name: "readable",
      type: 0,
      permissionsFor: () => (1n << 10n) | (1n << 16n),
      messages: {
        fetch: async () => [{ id: "m3", content: "Allowed message" }],
      },
    };
    const noPermsFnChannel: DiscordChannelLike = {
      id: "c-noperms",
      name: "noperms",
      type: 0,
      messages: {
        fetch: async () => [{ id: "m4", content: "Should deny" }],
      },
    };

    const customGuild: DiscordGuildLike = {
      id: "g-perm",
      name: "Perm Guild",
      channels: {
        cache: new Map([
          [viewOnlyChannel.id, viewOnlyChannel],
          [bitfieldViewOnlyChannel.id, bitfieldViewOnlyChannel],
          [readableBitfieldChannel.id, readableBitfieldChannel],
          [noPermsFnChannel.id, noPermsFnChannel],
        ]),
      },
    };

    const tools = discordTools(customGuild, { member: regularMember });
    expect(await tools.recent_messages.execute({ channelId: "c-view" })).toMatchObject({
      messages: [],
      error: "Access denied for this channel.",
    });
    expect(await tools.recent_messages.execute({ channelId: "c-bits" })).toMatchObject({
      messages: [],
      error: "Access denied for this channel.",
    });
    expect(await tools.recent_messages.execute({ channelId: "c-noperms" })).toMatchObject({
      messages: [],
      error: "Access denied for this channel.",
    });

    const allowed = await tools.recent_messages.execute({ channelId: "c-ok" });
    expect(allowed.messages).toHaveLength(1);
    expect(allowed.messages[0].content).toBe("Allowed message");
  });

  it("supports list_roles, get_member, server_info, allow filter, and discordSnapshot", async () => {
    const { guild, regularMember } = createFakeGuild();
    const tools = discordTools(guild, { allow: ["roles", "members", "info"] });

    expect(Object.keys(tools)).toEqual(["list_roles", "get_member", "server_info"]);

    const rolesRes = await tools.list_roles.execute({});
    expect(rolesRes.roles[0].name).toBe("Moderator");

    const fetched = await tools.get_member.execute({ userId: "u2" });
    expect(fetched.found).toBe(true);
    expect(fetched.member.displayName).toBe("Bob");

    const searched = await tools.get_member.execute({ query: "ali" });
    expect(searched.found).toBe(true);
    expect(searched.member.id).toBe("u1");

    const info = await tools.server_info.execute({});
    expect(info).toMatchObject({
      id: "g1",
      name: "Vybe Guild",
      memberCount: 42,
      channelCount: 3,
      roleCount: 3,
    });

    const snap = discordSnapshot(guild, { member: regularMember });
    expect(snap).toContain("Server: Vybe Guild (g1) | Members: 42");
    expect(snap).toContain("#general (c1, text)");
    expect(snap).not.toContain("#mod-only");
    expect(snap).toContain("@Moderator");
  });
});

describe("telegramTools", () => {
  it("provides chat_info, get_member, and cached recent_messages", async () => {
    const cache = createTelegramMessageCache(10);
    const ctx: TelegramContextLike = {
      chat: { id: 999, type: "supergroup", title: "Vybe TG" },
      from: { id: 101, first_name: "Jane", username: "jane_doe", is_bot: false },
      message: {
        message_id: 1,
        chat: { id: 999 },
        from: { id: 101, first_name: "Jane", username: "jane_doe" },
        text: "Hello TG!",
        date: 1_700_000_000,
      },
      getChat: async () => ({
        id: 999,
        type: "supergroup",
        title: "Vybe TG",
        description: "Official group",
      }),
      getChatMemberCount: async () => 128,
      getChatMember: async (userId) => ({
        status: "administrator",
        user: { id: userId, first_name: "Jane", username: "jane_doe", is_bot: false },
      }),
    };

    recordTelegramMessage(cache, ctx);
    recordTelegramMessage(cache, {
      messageId: 2,
      chatId: 999,
      authorId: 102,
      authorName: "Dan",
      text: "Second message",
    });

    const tools = telegramTools(ctx, { messages: cache });
    expect(await tools.chat_info.execute({})).toEqual({
      id: 999,
      type: "supergroup",
      title: "Vybe TG",
      username: null,
      description: "Official group",
      memberCount: 128,
    });

    expect(await tools.get_member.execute({})).toEqual({
      found: true,
      member: {
        id: 101,
        username: "jane_doe",
        firstName: "Jane",
        lastName: null,
        isBot: false,
        status: "administrator",
      },
    });

    const history = await tools.recent_messages.execute({ limit: 5 });
    expect(history.messages).toHaveLength(2);
    expect(history.messages[0].text).toBe("Hello TG!");

    const noCacheTools = telegramTools(ctx, { allow: ["messages"] });
    expect(Object.keys(noCacheTools)).toEqual(["recent_messages"]);
    const emptyHistory = await noCacheTools.recent_messages.execute({});
    expect(emptyHistory.messages).toEqual([]);
    expect(emptyHistory.note).toMatch(/history/i);
  });
});

describe("streamToMessage and typing", () => {
  it("throttles edits by intervalMs and flushes final text with fake timers", async () => {
    vi.useFakeTimers();

    const sends: string[] = [];
    const edits: Array<{ id: number; text: string }> = [];

    async function* fakeStream(): AsyncIterable<string> {
      yield ""; // ignored before first non-empty chunk
      yield "Hello";
      await new Promise((r) => setTimeout(r, 300));
      yield " world";
      await new Promise((r) => setTimeout(r, 300));
      yield "!";
      await new Promise((r) => setTimeout(r, 800));
      yield " Done.";
    }

    const promise = streamToMessage(fakeStream(), {
      intervalMs: 1200,
      target: "discord",
      send: async (text) => {
        sends.push(text);
        return { id: sends.length };
      },
      edit: async (msg, text) => {
        edits.push({ id: msg.id, text });
      },
    });

    await vi.runAllTimersAsync();
    const result = await promise;

    expect(result).toBe("Hello world! Done.");
    expect(sends).toEqual(["Hello"]);
    // One throttled edit at 1200ms ("Hello world!") and one final flush at 1400ms ("Hello world! Done.")
    expect(edits).toEqual([
      { id: 1, text: "Hello world!" },
      { id: 1, text: "Hello world! Done." },
    ]);
  });

  it("splits long streamed output cleanly via splitMessage into follow-up sends", async () => {
    vi.useFakeTimers();

    const messages: Array<{ id: number; text: string }> = [];

    async function* longStream(): AsyncIterable<string> {
      yield "A".repeat(1500);
      await new Promise((r) => setTimeout(r, 1300));
      yield " " + "B".repeat(1000);
    }

    const promise = streamToMessage(longStream(), {
      intervalMs: 1200,
      target: "discord",
      send: async (text) => {
        const msg = { id: messages.length + 1, text };
        messages.push(msg);
        return msg;
      },
      edit: async (msg, text) => {
        msg.text = text;
      },
    });

    await vi.runAllTimersAsync();
    const full = await promise;

    expect(full.length).toBe(2501);
    expect(messages).toHaveLength(2);
    expect(messages[0].text.length).toBeLessThanOrEqual(2000);
    expect(messages[1].text.length).toBeLessThanOrEqual(2000);
    expect(messages[0].text).toBe("A".repeat(1500));
    expect(messages[1].text).toBe("B".repeat(1000));
  });

  it("does not send anything for an empty stream", async () => {
    const send = vi.fn();
    const edit = vi.fn();
    async function* emptyStream(): AsyncIterable<string> {
      yield "";
    }
    const result = await streamToMessage(emptyStream(), { send, edit });
    expect(result).toBe("");
    expect(send).not.toHaveBeenCalled();
    expect(edit).not.toHaveBeenCalled();
  });

  it("calls typing immediately and every 7s until fn completes, clearing interval on error", async () => {
    vi.useFakeTimers();

    const sendTyping = vi.fn();
    const task = typing({ sendTyping }, async () => {
      await new Promise((r) => setTimeout(r, 15_000));
      return "done";
    });

    // Immediate call
    expect(sendTyping).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(7_000);
    expect(sendTyping).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(7_000);
    expect(sendTyping).toHaveBeenCalledTimes(3);

    await vi.advanceTimersByTimeAsync(1_000);
    await expect(task).resolves.toBe("done");

    // No further calls after completion
    await vi.advanceTimersByTimeAsync(20_000);
    expect(sendTyping).toHaveBeenCalledTimes(3);

    // Telegram sendChatAction + cleanup on rejection
    const sendChatAction = vi.fn();
    await expect(
      typing({ sendChatAction }, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(sendChatAction).toHaveBeenCalledWith("typing");
    await vi.advanceTimersByTimeAsync(15_000);
    expect(sendChatAction).toHaveBeenCalledTimes(1);
  });
});
