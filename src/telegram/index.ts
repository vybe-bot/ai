import type { Assistant, AssistantReply } from "../assistant.js";
import { typing, type TypingTargetLike } from "../platform/io.js";
import type { AIToolApprovalRequest } from "../types.js";

export interface TelegramAdapterUserLike {
  readonly id?: number | string;
  readonly is_bot?: boolean;
  readonly first_name?: string;
  readonly last_name?: string;
  readonly username?: string;
  readonly language_code?: string;
}

export interface TelegramAdapterChatLike {
  readonly id?: number | string;
  readonly type?: string;
  readonly title?: string;
  readonly username?: string;
}

export interface TelegramAdapterMessageLike {
  readonly message_id?: number;
  readonly text?: string;
  readonly caption?: string;
  readonly chat?: TelegramAdapterChatLike;
  readonly from?: TelegramAdapterUserLike;
  readonly reply_to_message?: {
    readonly from?: TelegramAdapterUserLike;
  };
}

export interface TelegramInlineKeyboardButton {
  text: string;
  callback_data: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramReplyOptions {
  reply_markup?: TelegramInlineKeyboardMarkup;
}

export interface TelegramAnswerCallbackOptions {
  text?: string;
  show_alert?: boolean;
}

export interface TelegramAdapterCallbackQueryLike {
  readonly data?: string;
  readonly message?: {
    readonly chat?: TelegramAdapterChatLike;
  };
}

export interface TelegramChatMemberLike {
  readonly status?: string;
}

export interface TelegramAdapterContextLike extends TypingTargetLike {
  readonly chat?: TelegramAdapterChatLike;
  readonly from?: TelegramAdapterUserLike;
  readonly message?: TelegramAdapterMessageLike;
  readonly msg?: TelegramAdapterMessageLike;
  readonly me?: {
    readonly id?: number | string;
    readonly username?: string;
  };
  readonly match?: string | RegExpMatchArray;
  readonly callbackQuery?: TelegramAdapterCallbackQueryLike;
  readonly api?: {
    readonly getChatMember?: (
      chatId: number | string,
      userId: number,
    ) => Promise<TelegramChatMemberLike>;
  };
  getChatMember?(userId: number): Promise<TelegramChatMemberLike>;
  reply?(text: string, other?: TelegramReplyOptions): Promise<unknown>;
  editMessageText?(
    text: string,
    other?: TelegramReplyOptions,
  ): Promise<unknown>;
  answerCallbackQuery?(
    other?: string | TelegramAnswerCallbackOptions,
  ): Promise<unknown>;
}

export interface TelegramAdapterBotLike {
  readonly botInfo?: {
    readonly id?: number | string;
    readonly username?: string;
  };
  on(
    filter: "message:text",
    handler: (ctx: TelegramAdapterContextLike, next?: () => Promise<void>) => unknown,
  ): unknown;
  on(
    filter: "callback_query:data",
    handler: (ctx: TelegramAdapterContextLike, next?: () => Promise<void>) => unknown,
  ): unknown;
  command?(
    command: string,
    handler: (ctx: TelegramAdapterContextLike, next?: () => Promise<void>) => unknown,
  ): unknown;
  callbackQuery?(
    trigger: string | RegExp,
    handler: (ctx: TelegramAdapterContextLike, next?: () => Promise<void>) => unknown,
  ): unknown;
}

export interface TelegramReplyToOptions {
  readonly text?: string;
}

export interface TelegramAttachOptions {
  readonly reply?:
    | "mention"
    | "private"
    | "always"
    | ((ctx: TelegramAdapterContextLike) => boolean | Promise<boolean>);
  readonly command?: string | false;
  readonly canApprove?: (
    ctx: TelegramAdapterContextLike,
    approvalId: string,
  ) => boolean | Promise<boolean>;
}

const APPROVAL_APPROVE_PREFIX = "vybeai:approve:";
const APPROVAL_DENY_PREFIX = "vybeai:deny:";
const APPROVAL_META_TTL_MS = 15 * 60 * 1000;
const DEFAULT_DENY_MESSAGE =
  "Only the requester or a chat admin can approve this action.";

interface TelegramApprovalMeta {
  readonly requesterId?: string;
  readonly expiresAt: number;
}

const approvalMeta = new Map<string, TelegramApprovalMeta>();

function pruneExpiredApprovals(now = Date.now()): void {
  for (const [id, entry] of approvalMeta) {
    if (now > entry.expiresAt) {
      approvalMeta.delete(id);
    }
  }
}

function recordApprovalMeta(
  approvals: readonly AIToolApprovalRequest[],
  requesterId: string | undefined,
): void {
  if (approvals.length === 0) return;
  const now = Date.now();
  pruneExpiredApprovals(now);
  const expiresAt = now + APPROVAL_META_TTL_MS;
  for (const approval of approvals) {
    approvalMeta.set(approval.id, { requesterId, expiresAt });
  }
}

function getApprovalMeta(approvalId: string): TelegramApprovalMeta | undefined {
  const now = Date.now();
  pruneExpiredApprovals(now);
  return approvalMeta.get(approvalId);
}

async function isChatAdmin(ctx: TelegramAdapterContextLike): Promise<boolean> {
  const rawUserId = ctx.from?.id;
  if (rawUserId === undefined) return false;
  const numericUserId =
    typeof rawUserId === "number"
      ? rawUserId
      : typeof rawUserId === "string" && rawUserId.trim() !== ""
        ? Number(rawUserId)
        : Number.NaN;
  if (!Number.isFinite(numericUserId)) return false;

  try {
    let member: TelegramChatMemberLike | undefined;
    if (typeof ctx.getChatMember === "function") {
      member = await ctx.getChatMember(numericUserId);
    } else {
      const chatId = ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id;
      if (chatId !== undefined && typeof ctx.api?.getChatMember === "function") {
        member = await ctx.api.getChatMember(chatId, numericUserId);
      }
    }
    return member?.status === "administrator" || member?.status === "creator";
  } catch {
    return false;
  }
}

async function denyUnauthorizedCallback(
  ctx: TelegramAdapterContextLike,
): Promise<void> {
  if (typeof ctx.answerCallbackQuery !== "function") return;
  try {
    await ctx.answerCallbackQuery({
      text: DEFAULT_DENY_MESSAGE,
      show_alert: true,
    });
  } catch {
    await ctx.answerCallbackQuery().catch(() => {});
  }
}

function formatUserName(user: TelegramAdapterUserLike | undefined): string | undefined {
  if (!user) return undefined;
  const full = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  return full || user.username || undefined;
}

function buildInlineKeyboard(
  approvals: readonly AIToolApprovalRequest[],
): TelegramInlineKeyboardMarkup | undefined {
  if (approvals.length === 0) return undefined;
  return {
    inline_keyboard: approvals.map((approval) => [
      {
        text: `Approve (${approval.toolName})`,
        callback_data: `${APPROVAL_APPROVE_PREFIX}${approval.id}`,
      },
      {
        text: "Deny",
        callback_data: `${APPROVAL_DENY_PREFIX}${approval.id}`,
      },
    ]),
  };
}

function resolveReplyChunks(reply: AssistantReply): string[] {
  const chunks = reply.chunks("telegram");
  if (chunks.length > 0) return chunks;
  if (reply.pendingApprovals.length > 0) {
    return ["This action requires approval before continuing."];
  }
  return [];
}

function parseApprovalCallbackData(
  data: string,
): { readonly approved: boolean; readonly approvalId: string } | null {
  if (data.startsWith(APPROVAL_APPROVE_PREFIX)) {
    return {
      approved: true,
      approvalId: data.slice(APPROVAL_APPROVE_PREFIX.length),
    };
  }
  if (data.startsWith(APPROVAL_DENY_PREFIX)) {
    return {
      approved: false,
      approvalId: data.slice(APPROVAL_DENY_PREFIX.length),
    };
  }
  return null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractMessageText(ctx: TelegramAdapterContextLike): string {
  return (
    ctx.message?.text ??
    ctx.message?.caption ??
    ctx.msg?.text ??
    ctx.msg?.caption ??
    ""
  );
}

function extractCommandText(
  ctx: TelegramAdapterContextLike,
  commandName: string,
): string {
  if (typeof ctx.match === "string") {
    return ctx.match.trim();
  }
  const raw = extractMessageText(ctx).trim();
  const re = new RegExp(
    `^/${escapeRegExp(commandName)}(?:@[\\w_]+)?(?:\\s+([\\s\\S]*))?$`,
    "i",
  );
  const match = re.exec(raw);
  if (match) {
    return (match[1] ?? "").trim();
  }
  return raw;
}

function isCommandMessage(text: string, commandName: string): boolean {
  const re = new RegExp(
    `^/${escapeRegExp(commandName)}(?:@[\\w_]+)?(?:\\s|$)`,
    "i",
  );
  return re.test(text.trimStart());
}

function getSafeBotInfo(
  bot: TelegramAdapterBotLike,
  ctx: TelegramAdapterContextLike,
): { readonly id?: number | string; readonly username?: string } {
  if (ctx.me) {
    return { id: ctx.me.id, username: ctx.me.username };
  }
  try {
    // In grammY, bot.botInfo getter throws before bot.init() runs.
    if (bot.botInfo) {
      return { id: bot.botInfo.id, username: bot.botInfo.username };
    }
  } catch {
    // Ignore uninitialized botInfo.
  }
  return {};
}

function isBotMentioned(
  ctx: TelegramAdapterContextLike,
  bot: TelegramAdapterBotLike,
): boolean {
  const info = getSafeBotInfo(bot, ctx);
  const text = extractMessageText(ctx);
  if (
    info.username &&
    text.toLowerCase().includes(`@${info.username.toLowerCase()}`)
  ) {
    return true;
  }
  const replyFrom = ctx.message?.reply_to_message?.from;
  if (!replyFrom) return false;
  if (info.id !== undefined && replyFrom.id === info.id) {
    return true;
  }
  if (
    info.username &&
    replyFrom.username?.toLowerCase() === info.username.toLowerCase()
  ) {
    return true;
  }
  return false;
}

/**
 * Generates an assistant response for a Telegram update context and sends
 * chunked replies (plus inline approval keyboards when required).
 */
export async function replyToTelegram(
  ctx: TelegramAdapterContextLike,
  assistant: Assistant,
  options?: TelegramReplyToOptions,
): Promise<AssistantReply> {
  const thread = String(
    ctx.chat?.id ??
      ctx.callbackQuery?.message?.chat?.id ??
      ctx.from?.id ??
      "dm",
  );
  const text = options?.text ?? extractMessageText(ctx);

  const reply = await typing(ctx, () =>
    assistant.respond({
      thread,
      user: {
        id: String(ctx.from?.id ?? "unknown"),
        name: formatUserName(ctx.from),
      },
      text,
      locale: ctx.from?.language_code,
      context: {
        chatId: ctx.chat?.id,
        chatType: ctx.chat?.type,
        ctx,
        message: ctx.message ?? ctx.msg,
        from: ctx.from,
      },
    }),
  );

  const chunks = resolveReplyChunks(reply);
  if (chunks.length === 0) return reply;

  const replyMarkup = buildInlineKeyboard(reply.pendingApprovals);
  if (replyMarkup) {
    recordApprovalMeta(
      reply.pendingApprovals,
      ctx.from?.id !== undefined ? String(ctx.from.id) : undefined,
    );
  }

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    if (isLast && replyMarkup) {
      await ctx.reply?.(chunks[i], { reply_markup: replyMarkup });
    } else {
      await ctx.reply?.(chunks[i]);
    }
  }

  return reply;
}

/**
 * Attaches message, command, and approval callback-query handlers to a grammY-compatible bot.
 */
export function attachTelegram(
  bot: TelegramAdapterBotLike,
  assistant: Assistant,
  options?: TelegramAttachOptions,
): void {
  const replyMode = options?.reply ?? "mention";
  const commandName =
    options?.command === false ? false : (options?.command ?? "ask");
  const hasCommandHook =
    commandName !== false && typeof bot.command === "function";

  if (hasCommandHook) {
    bot.command!(commandName, async (ctx) => {
      if (ctx.from?.is_bot) return;
      const text = extractCommandText(ctx, commandName);
      if (!text) {
        await ctx.reply?.(`Please include a prompt after /${commandName}.`);
        return;
      }
      await replyToTelegram(ctx, assistant, { text });
    });
  }

  bot.on("message:text", async (ctx, next) => {
    if (ctx.from?.is_bot) {
      await next?.();
      return;
    }

    const text = extractMessageText(ctx);
    if (hasCommandHook && isCommandMessage(text, commandName)) {
      await next?.();
      return;
    }

    let shouldReply = false;
    if (typeof replyMode === "function") {
      shouldReply = Boolean(await replyMode(ctx));
    } else if (replyMode === "always") {
      shouldReply = true;
    } else if (replyMode === "private") {
      shouldReply = ctx.chat?.type === "private";
    } else {
      shouldReply =
        ctx.chat?.type === "private" || isBotMentioned(ctx, bot);
    }

    if (!shouldReply) {
      await next?.();
      return;
    }

    await replyToTelegram(ctx, assistant);
  });

  const handleCallbackQuery = async (
    ctx: TelegramAdapterContextLike,
    next?: () => Promise<void>,
  ): Promise<void> => {
    const data = ctx.callbackQuery?.data;
    if (typeof data !== "string") {
      await next?.();
      return;
    }

    const parsed = parseApprovalCallbackData(data);
    if (!parsed) {
      await next?.();
      return;
    }

    const requesterId =
      ctx.from?.id !== undefined ? String(ctx.from.id) : undefined;
    const meta = getApprovalMeta(parsed.approvalId);

    if (options?.canApprove) {
      const permitted = await options.canApprove(ctx, parsed.approvalId);
      if (!permitted) {
        await ctx.answerCallbackQuery?.({
          text: "You are not allowed to approve this action.",
          show_alert: true,
        });
        return;
      }
    } else {
      const chatType =
        ctx.chat?.type ?? ctx.callbackQuery?.message?.chat?.type;
      const isPrivate = chatType === "private";
      const isRequester = Boolean(
        requesterId && meta?.requesterId && requesterId === meta.requesterId,
      );
      const isAdmin =
        isPrivate || isRequester ? true : await isChatAdmin(ctx);
      if (!isPrivate && !isRequester && !isAdmin) {
        await denyUnauthorizedCallback(ctx);
        return;
      }
    }

    const thread = String(
      ctx.chat?.id ??
        ctx.callbackQuery?.message?.chat?.id ??
        ctx.from?.id ??
        "dm",
    );

    const reply = await assistant.resume({
      thread,
      approvals: [{ id: parsed.approvalId, approved: parsed.approved }],
      user: {
        id: requesterId ?? "unknown",
        name: formatUserName(ctx.from),
      },
      locale: ctx.from?.language_code,
      context: {
        chatId: ctx.chat?.id ?? ctx.callbackQuery?.message?.chat?.id,
        ctx,
        from: ctx.from,
      },
    });

    approvalMeta.delete(parsed.approvalId);

    await ctx.answerCallbackQuery?.();

    const chunks = resolveReplyChunks(reply);
    const safeChunks =
      chunks.length > 0
        ? chunks
        : [parsed.approved ? "Approved." : "Denied."];
    const nextMarkup = buildInlineKeyboard(reply.pendingApprovals);
    if (nextMarkup) {
      recordApprovalMeta(
        reply.pendingApprovals,
        meta?.requesterId ?? requesterId,
      );
    }

    const first = safeChunks[0];
    const firstOpts: TelegramReplyOptions | undefined =
      safeChunks.length === 1 && nextMarkup
        ? { reply_markup: nextMarkup }
        : undefined;

    let edited = false;
    if (typeof ctx.editMessageText === "function") {
      try {
        await ctx.editMessageText(first, firstOpts);
        edited = true;
      } catch {
        edited = false;
      }
    }

    if (!edited) {
      if (firstOpts) {
        await ctx.reply?.(first, firstOpts);
      } else {
        await ctx.reply?.(first);
      }
    }

    for (let i = 1; i < safeChunks.length; i++) {
      const isLast = i === safeChunks.length - 1;
      if (isLast && nextMarkup) {
        await ctx.reply?.(safeChunks[i], { reply_markup: nextMarkup });
      } else {
        await ctx.reply?.(safeChunks[i]);
      }
    }
  };

  if (typeof bot.on === "function") {
    bot.on("callback_query:data", handleCallbackQuery);
  } else if (typeof bot.callbackQuery === "function") {
    bot.callbackQuery(/^vybeai:(approve|deny):/, handleCallbackQuery);
  }
}

export const telegram = {
  attach: attachTelegram,
  replyTo: replyToTelegram,
};
