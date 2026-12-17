import { defineTool } from "../schema.js";
import type { AIExecutableToolDefinition } from "../types.js";

export type TelegramToolCategory = "chat" | "members" | "messages";

export interface TelegramChatLike {
  readonly id: number | string;
  readonly type: string;
  readonly title?: string;
  readonly username?: string;
  readonly description?: string;
}

export interface TelegramUserLike {
  readonly id: number;
  readonly is_bot?: boolean;
  readonly first_name?: string;
  readonly last_name?: string;
  readonly username?: string;
}

export interface TelegramChatMemberLike {
  readonly status?: string;
  readonly user?: TelegramUserLike;
}

export interface TelegramMessageLike {
  readonly messageId: number | string;
  readonly chatId?: number | string;
  readonly authorId?: number | string;
  readonly authorName?: string;
  readonly text?: string;
  readonly date?: number;
}

export interface TelegramRawMessageLike {
  readonly message_id: number;
  readonly chat?: { readonly id: number | string };
  readonly from?: TelegramUserLike;
  readonly text?: string;
  readonly caption?: string;
  readonly date?: number;
}

export interface TelegramContextLike {
  readonly chat?: TelegramChatLike;
  readonly from?: TelegramUserLike;
  readonly message?: TelegramRawMessageLike;
  getChat?(): Promise<TelegramChatLike>;
  getChatMember?(userId: number): Promise<TelegramChatMemberLike>;
  getChatMemberCount?(): Promise<number>;
  readonly api?: {
    getChat?(chatId: number | string): Promise<TelegramChatLike>;
    getChatMember?(
      chatId: number | string,
      userId: number,
    ): Promise<TelegramChatMemberLike>;
    getChatMemberCount?(chatId: number | string): Promise<number>;
  };
}

/**
 * In-memory cache for recent Telegram messages.
 *
 * The Telegram Bot API does not provide a chat-history endpoint for bots, so bots
 * that want `recent_messages` tool access should record incoming updates into a
 * `TelegramMessageCache` (or pass a `messages` array) as updates arrive.
 */
export interface TelegramMessageCache {
  record(input: TelegramMessageLike | TelegramRawMessageLike | TelegramContextLike): void;
  list(chatId?: number | string, limit?: number): TelegramMessageLike[];
  clear(chatId?: number | string): void;
}

export interface TelegramToolsOptions {
  readonly allow?: readonly TelegramToolCategory[];
  /**
   * Optional recent messages or cache. Telegram's Bot API has no history endpoint,
   * so `recent_messages` reads from this caller-supplied buffer/cache.
   */
  readonly messages?: readonly TelegramMessageLike[] | TelegramMessageCache;
}

const DEFAULT_ALLOW: readonly TelegramToolCategory[] = [
  "chat",
  "members",
  "messages",
];

function formatUserName(user: TelegramUserLike | undefined): string | undefined {
  if (!user) return undefined;
  const full = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return full || user.username || String(user.id);
}

function normalizeMessage(
  input: TelegramMessageLike | TelegramRawMessageLike | TelegramContextLike,
): TelegramMessageLike | null {
  if ("messageId" in input) {
    return input;
  }
  if ("message_id" in input) {
    return {
      messageId: input.message_id,
      chatId: input.chat?.id,
      authorId: input.from?.id,
      authorName: formatUserName(input.from),
      text: input.text ?? input.caption ?? "",
      date: input.date,
    };
  }
  if (input.message) {
    return {
      messageId: input.message.message_id,
      chatId: input.message.chat?.id ?? input.chat?.id,
      authorId: input.message.from?.id ?? input.from?.id,
      authorName: formatUserName(input.message.from ?? input.from),
      text: input.message.text ?? input.message.caption ?? "",
      date: input.message.date,
    };
  }
  return null;
}

/**
 * Create an in-memory per-chat ring buffer for Telegram messages.
 * Telegram's Bot API does not offer message history retrieval for bots.
 */
export function createTelegramMessageCache(
  maxPerChat = 100,
): TelegramMessageCache {
  const limitPerChat = Math.max(1, Math.floor(maxPerChat));
  const byChat = new Map<string, TelegramMessageLike[]>();

  return {
    record(input) {
      const normalized = normalizeMessage(input);
      if (!normalized) return;
      const key = normalized.chatId !== undefined ? String(normalized.chatId) : "__default__";
      const list = byChat.get(key) ?? [];
      list.push(normalized);
      if (list.length > limitPerChat) {
        list.splice(0, list.length - limitPerChat);
      }
      byChat.set(key, list);
    },

    list(chatId, limit = 20) {
      const clamped = Math.min(50, Math.max(1, Math.floor(limit)));
      const key = chatId !== undefined ? String(chatId) : "__default__";
      const list = byChat.get(key) ?? [];
      return list.slice(-clamped).map((m) => ({ ...m }));
    },

    clear(chatId) {
      if (chatId === undefined) {
        byChat.clear();
      } else {
        byChat.delete(String(chatId));
      }
    },
  };
}

/**
 * Convenience helper to record a Telegram message or grammY context update into
 * a `TelegramMessageCache` or mutable array.
 */
export function recordTelegramMessage(
  target: TelegramMessageCache | TelegramMessageLike[],
  input: TelegramMessageLike | TelegramRawMessageLike | TelegramContextLike,
): void {
  if (Array.isArray(target)) {
    const normalized = normalizeMessage(input);
    if (normalized) target.push(normalized);
    return;
  }
  target.record(input);
}

function isMessageCache(
  value: readonly TelegramMessageLike[] | TelegramMessageCache | undefined,
): value is TelegramMessageCache {
  return (
    value !== undefined &&
    !Array.isArray(value) &&
    typeof (value as TelegramMessageCache).list === "function"
  );
}

/**
 * Build read-only Telegram tools from a grammY-compatible `Context` object.
 *
 * Note: Because the Telegram Bot API does not expose historical chat messages to bots,
 * `recent_messages` reads from `options.messages` (either an array or a `TelegramMessageCache`).
 */
export function telegramTools(
  ctx: TelegramContextLike,
  options: TelegramToolsOptions = {},
): Record<string, AIExecutableToolDefinition<any, any>> {
  const allowed = new Set<TelegramToolCategory>(options.allow ?? DEFAULT_ALLOW);
  const tools: Record<string, AIExecutableToolDefinition<any, any>> = {};

  if (allowed.has("chat")) {
    tools.chat_info = defineTool({
      description: "Get metadata about the current Telegram chat.",
      schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async () => {
        let chat: TelegramChatLike | undefined = ctx.chat;
        if (ctx.getChat) {
          chat = await ctx.getChat();
        } else if (ctx.api?.getChat && ctx.chat?.id !== undefined) {
          chat = await ctx.api.getChat(ctx.chat.id);
        }

        let memberCount: number | null = null;
        if (ctx.getChatMemberCount) {
          try {
            memberCount = await ctx.getChatMemberCount();
          } catch {
            memberCount = null;
          }
        } else if (ctx.api?.getChatMemberCount && chat?.id !== undefined) {
          try {
            memberCount = await ctx.api.getChatMemberCount(chat.id);
          } catch {
            memberCount = null;
          }
        }

        return {
          id: chat?.id ?? null,
          type: chat?.type ?? null,
          title: chat?.title ?? null,
          username: chat?.username ?? null,
          description: chat?.description ?? null,
          memberCount,
        };
      },
    });
  }

  if (allowed.has("members")) {
    tools.get_member = defineTool({
      description: "Get Telegram chat member information for a user ID (defaults to sender).",
      schema: {
        type: "object",
        properties: {
          userId: {
            type: "number",
            description: "Numeric Telegram user ID (defaults to ctx.from.id).",
          },
        },
        additionalProperties: false,
      },
      execute: async (args: { userId?: number }) => {
        const targetId = args.userId ?? ctx.from?.id;
        if (targetId === undefined) {
          return { found: false, member: null, error: "No userId provided." };
        }

        let member: TelegramChatMemberLike | undefined;
        if (ctx.getChatMember) {
          member = await ctx.getChatMember(targetId);
        } else if (ctx.api?.getChatMember && ctx.chat?.id !== undefined) {
          member = await ctx.api.getChatMember(ctx.chat.id, targetId);
        } else if (ctx.from && ctx.from.id === targetId) {
          member = { user: ctx.from };
        }

        if (!member) {
          return { found: false, member: null };
        }

        return {
          found: true,
          member: {
            id: member.user?.id ?? targetId,
            username: member.user?.username ?? null,
            firstName: member.user?.first_name ?? null,
            lastName: member.user?.last_name ?? null,
            isBot: member.user?.is_bot ?? false,
            status: member.status ?? null,
          },
        };
      },
    });
  }

  if (allowed.has("messages")) {
    tools.recent_messages = defineTool({
      description:
        "Read recent Telegram messages from the local in-memory cache (Telegram Bot API has no history endpoint).",
      schema: {
        type: "object",
        properties: {
          limit: {
            type: "number",
            description: "Maximum number of recent cached messages to return (1-50, default 20).",
          },
        },
        additionalProperties: false,
      },
      execute: async (args: { limit?: number }) => {
        const limit = Math.min(50, Math.max(1, Math.floor(args.limit ?? 20)));
        const chatId = ctx.chat?.id;

        if (!options.messages) {
          return {
            chatId: chatId ?? null,
            messages: [],
            note: "No local message cache was provided; Telegram Bot API does not support fetching chat history.",
          };
        }

        if (isMessageCache(options.messages)) {
          return {
            chatId: chatId ?? null,
            messages: options.messages.list(chatId, limit),
          };
        }

        const filtered = options.messages.filter(
          (m) =>
            chatId === undefined ||
            m.chatId === undefined ||
            String(m.chatId) === String(chatId),
        );
        return {
          chatId: chatId ?? null,
          messages: filtered.slice(-limit),
        };
      },
    });
  }

  return tools;
}
