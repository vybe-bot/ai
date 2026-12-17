import type { Bot, Context } from "grammy";
import { describe, expect, it, vi } from "vitest";
import type { Assistant, AssistantReply } from "../assistant.js";
import { splitMessage } from "../split.js";
import {
  attachTelegram,
  replyToTelegram,
  telegram,
  type TelegramAdapterBotLike,
  type TelegramAdapterContextLike,
} from "./index.js";

function makeReply(
  text: string,
  overrides: Partial<Omit<AssistantReply, "text" | "chunks">> = {},
): AssistantReply {
  return {
    text,
    chunks: (target = "telegram") => splitMessage(text, target),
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
      vi.fn(async () => makeReply("Hello from Telegram assistant!")),
    resume:
      handlers.resume ??
      vi.fn(async () => makeReply("Resumed after Telegram approval.")),
    model: undefined,
    memory: () => null,
    knowledge: null,
    tools: async () => ({}),
  };
}

class FakeTelegramBot implements TelegramAdapterBotLike {
  readonly botInfo?: { readonly id?: number; readonly username?: string };
  private readonly handlers = new Map<
    string,
    Array<(ctx: TelegramAdapterContextLike, next?: () => Promise<void>) => unknown>
  >();
  private readonly commands = new Map<
    string,
    Array<(ctx: TelegramAdapterContextLike, next?: () => Promise<void>) => unknown>
  >();

  constructor(botInfo?: { readonly id?: number; readonly username?: string }) {
    this.botInfo = botInfo;
  }

  on(
    filter: "message:text" | "callback_query:data",
    handler: (ctx: TelegramAdapterContextLike, next?: () => Promise<void>) => unknown,
  ): this {
    const list = this.handlers.get(filter) ?? [];
    list.push(handler);
    this.handlers.set(filter, list);
    return this;
  }

  command(
    command: string,
    handler: (ctx: TelegramAdapterContextLike, next?: () => Promise<void>) => unknown,
  ): this {
    const list = this.commands.get(command) ?? [];
    list.push(handler);
    this.commands.set(command, list);
    return this;
  }

  async dispatch(
    filter: "message:text" | "callback_query:data",
    ctx: TelegramAdapterContextLike,
  ): Promise<void> {
    for (const h of this.handlers.get(filter) ?? []) {
      await h(ctx, async () => {});
    }
  }

  async dispatchCommand(
    command: string,
    ctx: TelegramAdapterContextLike,
  ): Promise<void> {
    for (const h of this.commands.get(command) ?? []) {
      await h(ctx, async () => {});
    }
  }
}

describe("telegram adapter", () => {
  it("is structurally compatible with real grammy v1 types at compile time", () => {
    const checkTypes = (
      realBot: Bot,
      realCtx: Context,
      assistant: Assistant,
    ) => {
      const botLike: TelegramAdapterBotLike = realBot;
      const ctxLike: TelegramAdapterContextLike = realCtx;
      void botLike;
      void ctxLike;

      telegram.attach(realBot, assistant, {
        reply: "mention",
        command: "ask",
      });
      return telegram.replyTo(realCtx, assistant);
    };

    expect(typeof checkTypes).toBe("function");
    expect(telegram.attach).toBe(attachTelegram);
    expect(telegram.replyTo).toBe(replyToTelegram);
  });

  it("sends typing, passes chat/user/locale metadata, splits chunks, and attaches inline keyboard", async () => {
    const longText = `${"a".repeat(4090)}\n\n${"b".repeat(50)}`;
    const respond = vi.fn(async () =>
      makeReply(longText, {
        pendingApprovals: [
          { id: "tg-apr-1", toolName: "send_broadcast", args: { count: 10 } },
        ],
      }),
    );
    const assistant = makeFakeAssistant({ respond });

    const replyWithChatAction = vi.fn(async () => true);
    const replyFn = vi.fn(async () => ({}));

    const ctx: TelegramAdapterContextLike = {
      chat: { id: 12345, type: "private" },
      from: {
        id: 6789,
        is_bot: false,
        first_name: "Alice",
        last_name: "Smith",
        username: "alicesmith",
        language_code: "de",
      },
      message: {
        message_id: 10,
        caption: "Caption prompt",
      },
      replyWithChatAction,
      reply: replyFn,
    };

    await telegram.replyTo(ctx, assistant);

    expect(replyWithChatAction).toHaveBeenCalledWith("typing");
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: "12345",
        user: { id: "6789", name: "Alice Smith" },
        text: "Caption prompt",
        locale: "de",
        context: expect.objectContaining({
          chatId: 12345,
          chatType: "private",
        }),
      }),
    );

    expect(replyFn).toHaveBeenCalledTimes(2);
    expect(replyFn).toHaveBeenNthCalledWith(1, "a".repeat(4090));
    expect(replyFn).toHaveBeenNthCalledWith(2, "b".repeat(50), {
      reply_markup: {
        inline_keyboard: [
          [
            {
              text: "Approve (send_broadcast)",
              callback_data: "vybeai:approve:tg-apr-1",
            },
            {
              text: "Deny",
              callback_data: "vybeai:deny:tg-apr-1",
            },
          ],
        ],
      },
    });
  });

  it("ignores bots and enforces private, mention, and always reply modes", async () => {
    // 1. Private mode
    const privateBot = new FakeTelegramBot({ id: 999, username: "vybe_bot" });
    const privateRespond = vi.fn(async () => makeReply("Private reply"));
    telegram.attach(privateBot, makeFakeAssistant({ respond: privateRespond }), {
      reply: "private",
    });

    await privateBot.dispatch("message:text", {
      chat: { id: 1, type: "private" },
      from: { id: 10, is_bot: true, first_name: "OtherBot" },
      message: { text: "hi" },
      reply: vi.fn(async () => {}),
    });
    await privateBot.dispatch("message:text", {
      chat: { id: -100, type: "group" },
      from: { id: 10, is_bot: false, first_name: "Alice" },
      message: { text: "hello group" },
      reply: vi.fn(async () => {}),
    });
    expect(privateRespond).not.toHaveBeenCalled();

    await privateBot.dispatch("message:text", {
      chat: { id: 1, type: "private" },
      from: { id: 10, is_bot: false, first_name: "Alice" },
      message: { text: "hello dm" },
      reply: vi.fn(async () => {}),
    });
    expect(privateRespond).toHaveBeenCalledTimes(1);

    // 2. Mention mode (including uninitialized botInfo getter safety via ctx.me)
    const mentionBot = new FakeTelegramBot();
    const mentionRespond = vi.fn(async () => makeReply("Mention reply"));
    telegram.attach(
      {
        get botInfo(): never {
          throw new Error("Bot information is unavailable");
        },
        on: mentionBot.on.bind(mentionBot),
      },
      makeFakeAssistant({ respond: mentionRespond }),
      { reply: "mention" },
    );

    // Group message without mention -> ignored
    await mentionBot.dispatch("message:text", {
      chat: { id: -200, type: "supergroup" },
      from: { id: 20, first_name: "Bob" },
      me: { id: 999, username: "vybe_bot" },
      message: { text: "anyone here?" },
      reply: vi.fn(async () => {}),
    });
    expect(mentionRespond).not.toHaveBeenCalled();

    // Group message with @mention -> handled
    await mentionBot.dispatch("message:text", {
      chat: { id: -200, type: "supergroup" },
      from: { id: 20, first_name: "Bob" },
      me: { id: 999, username: "vybe_bot" },
      message: { text: "hey @vybe_bot summarize this" },
      reply: vi.fn(async () => {}),
    });
    expect(mentionRespond).toHaveBeenCalledTimes(1);

    // Reply to bot message -> handled
    await mentionBot.dispatch("message:text", {
      chat: { id: -200, type: "supergroup" },
      from: { id: 20, first_name: "Bob" },
      me: { id: 999, username: "vybe_bot" },
      message: {
        text: "follow up question",
        reply_to_message: { from: { id: 999, is_bot: true, username: "vybe_bot" } },
      },
      reply: vi.fn(async () => {}),
    });
    expect(mentionRespond).toHaveBeenCalledTimes(2);

    // 3. Always mode
    const alwaysBot = new FakeTelegramBot({ id: 999, username: "vybe_bot" });
    const alwaysRespond = vi.fn(async () => makeReply("Always reply"));
    telegram.attach(alwaysBot, makeFakeAssistant({ respond: alwaysRespond }), {
      reply: "always",
    });
    await alwaysBot.dispatch("message:text", {
      chat: { id: -300, type: "group" },
      from: { id: 30, first_name: "Eve" },
      message: { text: "no mention" },
      reply: vi.fn(async () => {}),
    });
    expect(alwaysRespond).toHaveBeenCalledTimes(1);
  });

  it("handles /ask command extraction and avoids double-handling in message:text", async () => {
    const bot = new FakeTelegramBot({ id: 999, username: "vybe_bot" });
    const respond = vi.fn(async () => makeReply("42"));
    const assistant = makeFakeAssistant({ respond });

    telegram.attach(bot, assistant, { command: "ask", reply: "always" });

    const replyFn = vi.fn(async () => {});
    // Simulated grammY command context with ctx.match
    await bot.dispatchCommand("ask", {
      chat: { id: 55, type: "group" },
      from: { id: 1, first_name: "Ada" },
      match: "what is the answer?",
      message: { text: "/ask what is the answer?" },
      reply: replyFn,
    });

    // Even if message:text also runs on the same message, command prefix is skipped
    await bot.dispatch("message:text", {
      chat: { id: 55, type: "group" },
      from: { id: 1, first_name: "Ada" },
      message: { text: "/ask@vybe_bot what is the answer?" },
      reply: replyFn,
    });

    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: "55",
        text: "what is the answer?",
      }),
    );
    expect(replyFn).toHaveBeenCalledWith("42");
  });

  it("handles callback_query:data approvals with canApprove, answerCallbackQuery, and editMessageText", async () => {
    const bot = new FakeTelegramBot({ id: 999, username: "vybe_bot" });
    const resume = vi.fn(async () => makeReply("Broadcast sent!"));
    const assistant = makeFakeAssistant({ resume });
    const canApprove = vi.fn(async (ctx: TelegramAdapterContextLike) => {
      return ctx.from?.id === 777;
    });

    telegram.attach(bot, assistant, { canApprove });

    // Unauthorized user
    const deniedAnswer = vi.fn(async () => true);
    const deniedEdit = vi.fn(async () => ({}));
    await bot.dispatch("callback_query:data", {
      chat: { id: 88, type: "group" },
      from: { id: 111, first_name: "Stranger" },
      callbackQuery: { data: "vybeai:approve:tg-apr-9" },
      answerCallbackQuery: deniedAnswer,
      editMessageText: deniedEdit,
    });

    expect(resume).not.toHaveBeenCalled();
    expect(deniedAnswer).toHaveBeenCalledWith(
      expect.objectContaining({ show_alert: true }),
    );
    expect(deniedEdit).not.toHaveBeenCalled();

    // Authorized user approves
    const okAnswer = vi.fn(async () => true);
    const okEdit = vi.fn(async () => ({}));
    await bot.dispatch("callback_query:data", {
      chat: { id: 88, type: "group" },
      from: { id: 777, first_name: "Admin", language_code: "en" },
      callbackQuery: { data: "vybeai:approve:tg-apr-9" },
      answerCallbackQuery: okAnswer,
      editMessageText: okEdit,
    });

    expect(resume).toHaveBeenCalledWith(
      expect.objectContaining({
        thread: "88",
        approvals: [{ id: "tg-apr-9", approved: true }],
        user: { id: "777", name: "Admin" },
        locale: "en",
      }),
    );
    expect(okAnswer).toHaveBeenCalledTimes(1);
    expect(okEdit).toHaveBeenCalledWith("Broadcast sent!", undefined);

    // Deny callback passes approved: false
    const denyReply = vi.fn(async () => ({}));
    await bot.dispatch("callback_query:data", {
      from: { id: 777, first_name: "Admin" },
      callbackQuery: {
        data: "vybeai:deny:tg-apr-10",
        message: { chat: { id: 88, type: "group" } },
      },
      answerCallbackQuery: vi.fn(async () => true),
      reply: denyReply,
    });

    expect(resume).toHaveBeenLastCalledWith(
      expect.objectContaining({
        thread: "88",
        approvals: [{ id: "tg-apr-10", approved: false }],
      }),
    );
    expect(denyReply).toHaveBeenCalledWith("Broadcast sent!");
  });

  it("enforces safe default canApprove (denies third party, allows requester, private chat, and chat admin)", async () => {
    const bot = new FakeTelegramBot({ id: 999, username: "vybe_bot" });
    const respond = vi.fn(async () =>
      makeReply("Confirm action?", {
        pendingApprovals: [
          { id: "tg-safe-1", toolName: "mute_user", args: {} },
          { id: "tg-safe-2", toolName: "ban_user", args: {} },
          { id: "tg-safe-3", toolName: "kick_user", args: {} },
        ],
      }),
    );
    const resume = vi.fn(async () => makeReply("Action done."));
    const assistant = makeFakeAssistant({ respond, resume });

    telegram.attach(bot, assistant, { reply: "always" });

    // Requester 100 triggers approval buttons in group -500
    await bot.dispatch("message:text", {
      chat: { id: -500, type: "group" },
      from: { id: 100, first_name: "Requester" },
      message: { text: "do action" },
      reply: vi.fn(async () => ({})),
    });

    // 1. Unprivileged third party in group is denied (and tests fallback to no-arg if options call throws)
    const strangerAnswer = vi.fn(async (arg?: unknown) => {
      if (arg !== undefined) throw new Error("old mock");
      return true;
    });
    await bot.dispatch("callback_query:data", {
      chat: { id: -500, type: "group" },
      from: { id: 200, first_name: "Stranger" },
      callbackQuery: { data: "vybeai:approve:tg-safe-1" },
      getChatMember: vi.fn(async () => ({ status: "member" })),
      answerCallbackQuery: strangerAnswer,
    });
    expect(resume).not.toHaveBeenCalled();
    expect(strangerAnswer).toHaveBeenNthCalledWith(1, {
      text: "Only the requester or a chat admin can approve this action.",
      show_alert: true,
    });
    expect(strangerAnswer).toHaveBeenNthCalledWith(2);

    // 2. Original requester 100 is allowed
    const reqEdit = vi.fn(async () => ({}));
    await bot.dispatch("callback_query:data", {
      chat: { id: -500, type: "group" },
      from: { id: 100, first_name: "Requester" },
      callbackQuery: { data: "vybeai:approve:tg-safe-1" },
      answerCallbackQuery: vi.fn(async () => true),
      editMessageText: reqEdit,
    });
    expect(resume).toHaveBeenCalledTimes(1);
    expect(reqEdit).toHaveBeenCalledWith("Action done.", undefined);

    // 3. Chat administrator via ctx.getChatMember is allowed
    await bot.dispatch("callback_query:data", {
      chat: { id: -500, type: "group" },
      from: { id: 300, first_name: "GroupAdmin" },
      callbackQuery: { data: "vybeai:approve:tg-safe-2" },
      getChatMember: vi.fn(async () => ({ status: "administrator" })),
      answerCallbackQuery: vi.fn(async () => true),
      editMessageText: vi.fn(async () => ({})),
    });
    expect(resume).toHaveBeenCalledTimes(2);

    // 4. Chat creator via ctx.api.getChatMember is allowed
    await bot.dispatch("callback_query:data", {
      chat: { id: -500, type: "group" },
      from: { id: 400, first_name: "Owner" },
      callbackQuery: { data: "vybeai:approve:tg-safe-3" },
      api: {
        getChatMember: vi.fn(async () => ({ status: "creator" })),
      },
      answerCallbackQuery: vi.fn(async () => true),
      editMessageText: vi.fn(async () => ({})),
    });
    expect(resume).toHaveBeenCalledTimes(3);

    // 5. Private chat is allowed even without prior meta
    await bot.dispatch("callback_query:data", {
      chat: { id: 123, type: "private" },
      from: { id: 123, first_name: "PrivateUser" },
      callbackQuery: { data: "vybeai:approve:tg-private-unknown" },
      answerCallbackQuery: vi.fn(async () => true),
      editMessageText: vi.fn(async () => ({})),
    });
    expect(resume).toHaveBeenCalledTimes(4);
  });

  it("allows anyone with explicit canApprove: () => true and replies cleanly on expired/unknown approval", async () => {
    const bot = new FakeTelegramBot({ id: 999, username: "vybe_bot" });
    const resume = vi.fn(async () =>
      makeReply("This request expired, ask again.", { error: "bad_request" }),
    );
    const assistant = makeFakeAssistant({ resume });

    telegram.attach(bot, assistant, { canApprove: () => true });

    const answerFn = vi.fn(async () => true);
    const editFn = vi.fn(async () => ({}));
    await bot.dispatch("callback_query:data", {
      chat: { id: -600, type: "group" },
      from: { id: 9999, first_name: "Anyone" },
      callbackQuery: { data: "vybeai:approve:tg-expired-unknown" },
      answerCallbackQuery: answerFn,
      editMessageText: editFn,
    });

    expect(resume).toHaveBeenCalledTimes(1);
    expect(answerFn).toHaveBeenCalledTimes(1);
    expect(editFn).toHaveBeenCalledWith(
      "This request expired, ask again.",
      undefined,
    );
  });
});
