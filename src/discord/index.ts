import type { Assistant, AssistantReply } from "../assistant.js";
import { typing, type TypingTargetLike } from "../platform/io.js";
import type { AIToolApprovalRequest } from "../types.js";

export interface DiscordUserLike {
  readonly id?: string;
  readonly username?: string;
  readonly globalName?: string | null;
  readonly bot?: boolean;
}

export interface DiscordMemberLike {
  readonly displayName?: string | null;
  readonly user?: DiscordUserLike | null;
}

export interface DiscordGuildLike {
  readonly id?: string;
  readonly preferredLocale?: string | null;
}

export interface DiscordAttachmentLike {
  readonly url?: string;
  readonly proxyURL?: string;
  readonly contentType?: string | null;
  readonly name?: string | null;
}

export interface DiscordCollectionLike<V> {
  values(): IterableIterator<V>;
}

export interface DiscordMentionsLike {
  readonly users?: {
    has?(id: string): boolean;
  };
  has?(target: string): boolean;
}

export interface DiscordAllowedMentionsLike {
  readonly parse?: ("users" | "roles" | "everyone")[];
  readonly repliedUser?: boolean;
}

export interface DiscordButtonComponent {
  type: 2;
  style: 3 | 4;
  label: string;
  custom_id: string;
}

export interface DiscordActionRowComponent {
  type: 1;
  components: DiscordButtonComponent[];
}

export interface DiscordSendOptions {
  content?: string;
  allowedMentions?: DiscordAllowedMentionsLike;
  components?: DiscordActionRowComponent[];
}

export interface DiscordChannelLike extends TypingTargetLike {
  readonly id?: string;
  readonly type?: number | string;
  readonly parentId?: string | null;
  isDMBased?(): boolean;
  send?(options: DiscordSendOptions | string): Promise<unknown>;
}

export interface DiscordAdapterMessageLike {
  readonly id?: string;
  readonly content?: string;
  readonly channelId?: string;
  readonly guildId?: string | null;
  readonly author?: DiscordUserLike | null;
  readonly member?: DiscordMemberLike | null;
  readonly guild?: DiscordGuildLike | null;
  readonly channel?: DiscordChannelLike | null;
  readonly attachments?:
    | DiscordCollectionLike<DiscordAttachmentLike>
    | Iterable<DiscordAttachmentLike>
    | null;
  readonly mentions?: DiscordMentionsLike | null;
  reply?(options: DiscordSendOptions | string): Promise<unknown>;
}

export interface DiscordCommandOptionsLike {
  readonly data?: readonly unknown[];
  getString?(name: string, required?: boolean): string | null;
}

export interface DiscordAdapterInteractionLike {
  readonly id?: string;
  readonly channelId?: string | null;
  readonly guildId?: string | null;
  readonly locale?: string | null;
  readonly user?: DiscordUserLike | null;
  readonly member?: DiscordMemberLike | null;
  readonly guild?: DiscordGuildLike | null;
  readonly channel?: DiscordChannelLike | null;
  readonly customId?: string;
  readonly commandName?: string;
  readonly options?: DiscordCommandOptionsLike;
  readonly deferred?: boolean;
  readonly replied?: boolean;
  isButton?(): boolean;
  isChatInputCommand?(): boolean;
  deferReply?(options?: { ephemeral?: boolean }): Promise<unknown>;
  deferUpdate?(): Promise<unknown>;
  reply?(options: DiscordSendOptions & { ephemeral?: boolean }): Promise<unknown>;
  update?(options: DiscordSendOptions): Promise<unknown>;
  editReply?(options: DiscordSendOptions): Promise<unknown>;
  followUp?(options: DiscordSendOptions): Promise<unknown>;
}

export interface DiscordClientLike {
  readonly user?: { readonly id?: string } | null;
  on(
    event: "messageCreate",
    listener: (message: DiscordAdapterMessageLike) => unknown,
  ): unknown;
  on(
    event: "interactionCreate",
    listener: (interaction: DiscordAdapterInteractionLike) => unknown,
  ): unknown;
  off?(
    event: "messageCreate",
    listener: (message: DiscordAdapterMessageLike) => unknown,
  ): unknown;
  off?(
    event: "interactionCreate",
    listener: (interaction: DiscordAdapterInteractionLike) => unknown,
  ): unknown;
  removeListener?(
    event: "messageCreate",
    listener: (message: DiscordAdapterMessageLike) => unknown,
  ): unknown;
  removeListener?(
    event: "interactionCreate",
    listener: (interaction: DiscordAdapterInteractionLike) => unknown,
  ): unknown;
}

export interface DiscordReplyToOptions {
  readonly allowedMentions?: DiscordAllowedMentionsLike;
  readonly text?: string;
}

export interface DiscordAttachOptions {
  readonly reply?:
    | "mention"
    | "always"
    | ((message: DiscordAdapterMessageLike) => boolean | Promise<boolean>);
  readonly channels?: readonly string[];
  readonly threads?: boolean;
  readonly slash?:
    | {
        readonly name?: string;
        readonly description?: string;
      }
    | false;
  readonly canApprove?: (
    interaction: DiscordAdapterInteractionLike,
    approvalId: string,
  ) => boolean | Promise<boolean>;
  readonly allowedMentions?: DiscordAllowedMentionsLike;
}

const DEFAULT_ALLOWED_MENTIONS: DiscordAllowedMentionsLike = { parse: [] };
const APPROVAL_APPROVE_PREFIX = "vybeai:approve:";
const APPROVAL_DENY_PREFIX = "vybeai:deny:";
const IMAGE_EXTENSION_RE = /\.(png|jpe?g|gif|webp|bmp|avif|tiff?)([?#].*)?$/i;

function isImageAttachment(attachment: DiscordAttachmentLike): boolean {
  if (
    typeof attachment.contentType === "string" &&
    attachment.contentType.toLowerCase().startsWith("image/")
  ) {
    return true;
  }
  if (typeof attachment.name === "string" && IMAGE_EXTENSION_RE.test(attachment.name)) {
    return true;
  }
  if (typeof attachment.url === "string" && IMAGE_EXTENSION_RE.test(attachment.url)) {
    return true;
  }
  return false;
}

function extractImageAttachments(
  attachments: DiscordAdapterMessageLike["attachments"],
): string[] {
  if (!attachments) return [];
  const items: Iterable<DiscordAttachmentLike> =
    typeof (attachments as DiscordCollectionLike<DiscordAttachmentLike>).values === "function"
      ? (attachments as DiscordCollectionLike<DiscordAttachmentLike>).values()
      : (attachments as Iterable<DiscordAttachmentLike>);

  const images: string[] = [];
  for (const attachment of items) {
    if (!attachment || !isImageAttachment(attachment)) continue;
    const url = attachment.url ?? attachment.proxyURL;
    if (typeof url === "string" && url.length > 0) {
      images.push(url);
    }
  }
  return images;
}

function resolveUserName(
  user?: DiscordUserLike | null,
  member?: DiscordMemberLike | null,
): string | undefined {
  const name = member?.displayName ?? user?.globalName ?? user?.username;
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

function truncateLabel(label: string, maxLength = 80): string {
  if (label.length <= maxLength) return label;
  return `${label.slice(0, maxLength - 3)}...`;
}

function buildApprovalComponents(
  approvals: readonly AIToolApprovalRequest[],
): DiscordActionRowComponent[] {
  if (approvals.length === 0) return [];
  // Discord allows at most 5 ActionRows per message.
  return approvals.slice(0, 5).map((approval) => ({
    type: 1,
    components: [
      {
        type: 2,
        style: 3,
        label: truncateLabel(`Approve (${approval.toolName})`),
        custom_id: `${APPROVAL_APPROVE_PREFIX}${approval.id}`,
      },
      {
        type: 2,
        style: 4,
        label: "Deny",
        custom_id: `${APPROVAL_DENY_PREFIX}${approval.id}`,
      },
    ],
  }));
}

function resolveReplyChunks(reply: AssistantReply): string[] {
  const chunks = reply.chunks("discord");
  if (chunks.length > 0) return chunks;
  if (reply.pendingApprovals.length > 0) {
    return ["This action requires approval before continuing."];
  }
  return [];
}

function isDirectMessage(message: DiscordAdapterMessageLike): boolean {
  if (message.channel?.isDMBased?.() === true) return true;
  if (
    message.channel?.type === 1 ||
    message.channel?.type === "DM" ||
    message.channel?.type === "dm"
  ) {
    return true;
  }
  return message.guildId === null;
}

function isBotMentioned(
  message: DiscordAdapterMessageLike,
  botId: string | undefined,
): boolean {
  if (!botId) return false;
  if (message.mentions?.users?.has?.(botId)) return true;
  if (message.mentions?.has?.(botId)) return true;
  if (typeof message.content === "string") {
    return (
      message.content.includes(`<@${botId}>`) ||
      message.content.includes(`<@!${botId}>`)
    );
  }
  return false;
}

function isChannelAllowed(
  message: DiscordAdapterMessageLike,
  channels: readonly string[],
  allowThreads: boolean,
): boolean {
  const channelId = message.channelId ?? message.channel?.id;
  if (channelId !== undefined && channels.includes(channelId)) {
    return true;
  }
  if (allowThreads) {
    const parentId = message.channel?.parentId ?? undefined;
    if (parentId !== undefined && channels.includes(parentId)) {
      return true;
    }
  }
  return false;
}

function parseApprovalCustomId(
  customId: string,
): { readonly approved: boolean; readonly approvalId: string } | null {
  if (customId.startsWith(APPROVAL_APPROVE_PREFIX)) {
    return {
      approved: true,
      approvalId: customId.slice(APPROVAL_APPROVE_PREFIX.length),
    };
  }
  if (customId.startsWith(APPROVAL_DENY_PREFIX)) {
    return {
      approved: false,
      approvalId: customId.slice(APPROVAL_DENY_PREFIX.length),
    };
  }
  return null;
}

function extractSlashPrompt(interaction: DiscordAdapterInteractionLike): string {
  return (
    interaction.options?.getString?.("prompt") ??
    interaction.options?.getString?.("question") ??
    interaction.options?.getString?.("message") ??
    ""
  );
}

/**
 * Generates an assistant response for a Discord message and sends chunked replies
 * (plus approval buttons when tools require confirmation).
 */
export async function replyToDiscord(
  message: DiscordAdapterMessageLike,
  assistant: Assistant,
  options?: DiscordReplyToOptions,
): Promise<AssistantReply> {
  const allowedMentions = options?.allowedMentions ?? DEFAULT_ALLOWED_MENTIONS;
  const thread = message.channelId ?? message.channel?.id ?? "dm";
  const guildId = message.guildId ?? undefined;
  const images = extractImageAttachments(message.attachments);

  const reply = await typing(message.channel ?? {}, () =>
    assistant.respond({
      thread,
      user: {
        id: message.author?.id ?? "unknown",
        name: resolveUserName(message.author, message.member),
      },
      text: options?.text ?? message.content ?? "",
      ...(images.length > 0 ? { images } : {}),
      guildId,
      locale: message.guild?.preferredLocale ?? undefined,
      context: {
        guildId,
        channelId: message.channelId ?? message.channel?.id,
        message,
        channel: message.channel,
        member: message.member,
        guild: message.guild,
      },
    }),
  );

  const chunks = resolveReplyChunks(reply);
  if (chunks.length === 0) return reply;

  const components = buildApprovalComponents(reply.pendingApprovals);

  for (let i = 0; i < chunks.length; i++) {
    const isLast = i === chunks.length - 1;
    const payload: DiscordSendOptions = {
      content: chunks[i],
      allowedMentions,
      ...(isLast && components.length > 0 ? { components } : {}),
    };

    if (i === 0) {
      if (typeof message.reply === "function") {
        await message.reply(payload);
      } else if (typeof message.channel?.send === "function") {
        await message.channel.send(payload);
      }
    } else if (typeof message.channel?.send === "function") {
      await message.channel.send(payload);
    } else if (typeof message.reply === "function") {
      await message.reply(payload);
    }
  }

  return reply;
}

/**
 * Attaches message, slash-command, and approval-button listeners to a Discord client.
 * Returns a detach function that removes the registered listeners when supported.
 */
export function attachDiscord(
  client: DiscordClientLike,
  assistant: Assistant,
  options?: DiscordAttachOptions,
): () => void {
  const replyMode = options?.reply ?? "mention";
  const allowThreads = options?.threads !== false;
  const slashName =
    options?.slash === false ? false : (options?.slash?.name ?? "ask");
  const allowedMentions = options?.allowedMentions ?? DEFAULT_ALLOWED_MENTIONS;

  const onMessageCreate = async (
    message: DiscordAdapterMessageLike,
  ): Promise<void> => {
    if (message.author?.bot) return;
    const botId = client.user?.id;
    if (botId && message.author?.id === botId) return;

    if (
      options?.channels !== undefined &&
      !isChannelAllowed(message, options.channels, allowThreads)
    ) {
      return;
    }

    if (typeof replyMode === "function") {
      if (!(await replyMode(message))) return;
    } else if (replyMode === "mention") {
      if (!isDirectMessage(message) && !isBotMentioned(message, botId)) {
        return;
      }
    }

    await replyToDiscord(message, assistant, { allowedMentions });
  };

  const handleApprovalButton = async (
    interaction: DiscordAdapterInteractionLike,
    parsed: { readonly approved: boolean; readonly approvalId: string },
  ): Promise<void> => {
    if (options?.canApprove) {
      const permitted = await options.canApprove(interaction, parsed.approvalId);
      if (!permitted) {
        await interaction.reply?.({
          content: "You are not allowed to approve this action.",
          ephemeral: true,
          allowedMentions,
        });
        return;
      }
    }

    const thread = interaction.channelId ?? interaction.channel?.id ?? "dm";
    const guildId = interaction.guildId ?? undefined;
    const reply = await assistant.resume({
      thread,
      approvals: [{ id: parsed.approvalId, approved: parsed.approved }],
      user: {
        id: interaction.user?.id ?? interaction.member?.user?.id ?? "unknown",
        name: resolveUserName(
          interaction.user ?? interaction.member?.user,
          interaction.member,
        ),
      },
      guildId,
      locale:
        interaction.locale ?? interaction.guild?.preferredLocale ?? undefined,
      context: {
        guildId,
        channelId: interaction.channelId ?? interaction.channel?.id,
        interaction,
        channel: interaction.channel,
        member: interaction.member,
        guild: interaction.guild,
      },
    });

    const chunks = resolveReplyChunks(reply);
    const safeChunks =
      chunks.length > 0
        ? chunks
        : [parsed.approved ? "Approved." : "Denied."];
    const nextComponents = buildApprovalComponents(reply.pendingApprovals);

    const firstPayload: DiscordSendOptions = {
      content: safeChunks[0],
      allowedMentions,
      components: nextComponents,
    };

    if (interaction.deferred || interaction.replied) {
      await interaction.editReply?.(firstPayload);
    } else if (typeof interaction.update === "function") {
      await interaction.update(firstPayload);
    } else if (typeof interaction.reply === "function") {
      await interaction.reply(firstPayload);
    } else if (typeof interaction.editReply === "function") {
      await interaction.editReply(firstPayload);
    }

    for (let i = 1; i < safeChunks.length; i++) {
      const extraPayload: DiscordSendOptions = {
        content: safeChunks[i],
        allowedMentions,
      };
      if (typeof interaction.followUp === "function") {
        await interaction.followUp(extraPayload);
      } else if (typeof interaction.channel?.send === "function") {
        await interaction.channel.send(extraPayload);
      }
    }
  };

  const handleSlashCommand = async (
    interaction: DiscordAdapterInteractionLike,
  ): Promise<void> => {
    if (!interaction.deferred && !interaction.replied) {
      await interaction.deferReply?.();
    }

    const thread = interaction.channelId ?? interaction.channel?.id ?? "dm";
    const guildId = interaction.guildId ?? undefined;
    const promptText = extractSlashPrompt(interaction);

    const reply = await assistant.respond({
      thread,
      user: {
        id: interaction.user?.id ?? interaction.member?.user?.id ?? "unknown",
        name: resolveUserName(
          interaction.user ?? interaction.member?.user,
          interaction.member,
        ),
      },
      text: promptText,
      guildId,
      locale:
        interaction.locale ?? interaction.guild?.preferredLocale ?? undefined,
      context: {
        guildId,
        channelId: interaction.channelId ?? interaction.channel?.id,
        interaction,
        channel: interaction.channel,
        member: interaction.member,
        guild: interaction.guild,
      },
    });

    const chunks = resolveReplyChunks(reply);
    const safeChunks = chunks.length > 0 ? chunks : ["Done."];
    const components = buildApprovalComponents(reply.pendingApprovals);

    await interaction.editReply?.({
      content: safeChunks[0],
      allowedMentions,
      ...(components.length > 0 ? { components } : {}),
    });

    for (let i = 1; i < safeChunks.length; i++) {
      await interaction.followUp?.({
        content: safeChunks[i],
        allowedMentions,
      });
    }
  };

  const onInteractionCreate = async (
    interaction: DiscordAdapterInteractionLike,
  ): Promise<void> => {
    const isButton =
      typeof interaction.isButton === "function"
        ? interaction.isButton()
        : typeof interaction.customId === "string";

    if (isButton && typeof interaction.customId === "string") {
      const parsed = parseApprovalCustomId(interaction.customId);
      if (parsed) {
        await handleApprovalButton(interaction, parsed);
        return;
      }
    }

    if (slashName !== false) {
      const isChatInput =
        typeof interaction.isChatInputCommand === "function"
          ? interaction.isChatInputCommand()
          : typeof interaction.commandName === "string";

      if (isChatInput && interaction.commandName === slashName) {
        await handleSlashCommand(interaction);
      }
    }
  };

  client.on("messageCreate", onMessageCreate);
  client.on("interactionCreate", onInteractionCreate);

  return () => {
    if (typeof client.off === "function") {
      client.off("messageCreate", onMessageCreate);
      client.off("interactionCreate", onInteractionCreate);
    } else if (typeof client.removeListener === "function") {
      client.removeListener("messageCreate", onMessageCreate);
      client.removeListener("interactionCreate", onInteractionCreate);
    }
  };
}

export const discord = {
  attach: attachDiscord,
  replyTo: replyToDiscord,
};
