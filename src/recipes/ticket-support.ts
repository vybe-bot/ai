import { createAssistant, type Assistant, type AssistantContext, type AssistantModelConfig } from "../assistant.js";
import type { TicketTranscriptMessage } from "../ingest/sources.js";
import type { Ingestor } from "../ingest/types.js";
import type { Knowledge } from "../knowledge.js";
import { typing } from "../platform/io.js";
import { defineTool } from "../schema.js";
import type { AIStore } from "../store/index.js";
import { memoryStore } from "../store/memory-store.js";
import type { AIClient } from "../types.js";

const PAUSE_SCOPE = "recipe:ticket-pause";
export const CALL_STAFF_CUSTOM_ID = "vybeai:call-staff";

export interface TicketMemberLike {
  readonly roles?: readonly string[] | { readonly cache?: { has?(id: string): boolean; values?(): IterableIterator<{ readonly id: string }> } };
}
export interface TicketMessageLike {
  readonly id: string;
  readonly content: string;
  readonly guildId?: string | null;
  readonly channelId?: string;
  readonly author?: { readonly id: string; readonly username?: string; readonly globalName?: string | null; readonly bot?: boolean } | null;
  readonly member?: TicketMemberLike | null;
  readonly channel?: { readonly id: string; readonly name?: string; send?(opts: string | { content: string; components?: unknown[] }): Promise<unknown>; sendTyping?(): Promise<unknown> } | null;
  reply(opts: string | { content: string; components?: unknown[] }): Promise<unknown>;
}
export interface TicketInteractionLike {
  readonly customId?: string;
  readonly channelId?: string | null;
  reply(opts: string | { content: string; ephemeral?: boolean }): Promise<unknown>;
}
export interface TicketDiscordClient {
  on(event: "messageCreate", listener: (message: any) => unknown): unknown;
  on(event: "interactionCreate", listener: (interaction: any) => unknown): unknown;
}
export interface TicketClosePayload {
  readonly ticketId: string;
  readonly guildId?: string;
  readonly title?: string;
  readonly transcript: string | readonly TicketTranscriptMessage[];
  readonly resolvedBy?: string;
}

export interface TicketSupportOptions {
  readonly store?: AIStore;
  readonly client?: AIClient;
  readonly model?: AssistantModelConfig;
  readonly persona?: string | ((ctx: AssistantContext) => string | Promise<string>);
  readonly isTicketChannel: (msg: TicketMessageLike) => boolean | Promise<boolean>;
  readonly staffRoleIds: readonly string[];
  readonly pauseMinutes?: number;
  readonly knowledge?: Knowledge | Ingestor;
  readonly onClose?: (ticket: TicketClosePayload) => Promise<void> | void;
  readonly escalateTool?: boolean;
}

export interface TicketSupportRecipe {
  readonly assistant: Assistant;
  readonly commands: readonly [];
  closeTicket(ticket: TicketClosePayload): Promise<void>;
  register(client: TicketDiscordClient): void;
}

function isStaffMember(member: TicketMemberLike | null | undefined, staffRoleIds: readonly string[]): boolean {
  if (!member?.roles || staffRoleIds.length === 0) return false;
  if (Array.isArray(member.roles)) return staffRoleIds.some((id) => (member.roles as readonly string[]).includes(id));
  const cache = (member.roles as { readonly cache?: { has?(id: string): boolean; values?(): IterableIterator<{ readonly id: string }> } }).cache;
  if (!cache) return false;
  if (typeof cache.has === "function") return staffRoleIds.some((id) => cache.has!(id));
  if (typeof cache.values === "function") {
    const ids = new Set(Array.from(cache.values(), (r) => r.id));
    return staffRoleIds.some((id) => ids.has(id));
  }
  return false;
}

export function ticketSupport(options: TicketSupportOptions): TicketSupportRecipe {
  const store = options.store ?? memoryStore();
  const pauseMs = Math.max(0, options.pauseMinutes ?? 15) * 60_000;
  const formatStaffPing = (reason?: string) => {
    const pings = options.staffRoleIds.map((id) => `<@&${id}>`).join(" ");
    const suffix = reason ? `Reason: ${reason}` : "a user requested staff assistance in this ticket.";
    return pings ? `${pings} — ${suffix}` : `Staff have been notified. ${suffix}`;
  };
  const pauseChannel = (id: string) => store.profiles.set(PAUSE_SCOPE, id, { pausedUntil: Date.now() + pauseMs });

  const assistant = createAssistant({
    store,
    client: options.client,
    model: options.model,
    knowledge: options.knowledge,
    persona: options.persona ?? "You are a helpful support assistant inside a private Discord support ticket. Be concise, polite, and call `escalate_to_staff` if knowledge search finds nothing relevant, the user is upset, or they ask for a human.",
    tools: (options.escalateTool ?? true)
      ? (ctx) => ({
          escalate_to_staff: defineTool({
            description: "Ping staff and pause the bot in this ticket when you cannot answer reliably, the user asks for a human, or the user is upset.",
            schema: { type: "object", properties: { reason: { type: "string", description: "Brief reason for escalation." } }, additionalProperties: false },
            execute: async (args) => {
              await pauseChannel(ctx.thread);
              const ch = ctx.context?.channel as { send?(o: string | { content: string }): Promise<unknown> } | undefined;
              await ch?.send?.(formatStaffPing(typeof args.reason === "string" ? args.reason.trim() : undefined));
              return { escalated: true, pausedUntil: Date.now() + pauseMs };
            },
          }),
        })
      : undefined,
  });

  const callStaffRow = { type: 1, components: [{ type: 2, style: 2, label: "Call Staff", custom_id: CALL_STAFF_CUSTOM_ID }] };
  const closeTicket = async (ticket: TicketClosePayload) => { await options.onClose?.(ticket); };

  function register(discordClient: TicketDiscordClient): void {
    discordClient.on("messageCreate", async (msg: TicketMessageLike) => {
      if (!msg.author || msg.author.bot || !msg.content.trim()) return;
      if (!(await options.isTicketChannel(msg))) return;
      const channelId = msg.channelId ?? msg.channel?.id ?? msg.id;
      const isStaff = isStaffMember(msg.member, options.staffRoleIds);
      if (isStaff) return void (await pauseChannel(channelId));
      const pauseState = await store.profiles.get(PAUSE_SCOPE, channelId);
      if (typeof pauseState?.pausedUntil === "number" && Date.now() < pauseState.pausedUntil) return;
      const reply = await typing(msg.channel ?? {}, () =>
        assistant.respond({
          thread: channelId,
          guildId: msg.guildId ?? undefined,
          user: { id: msg.author!.id, name: msg.author!.globalName ?? msg.author!.username },
          text: msg.content,
          context: { channel: msg.channel, isStaff },
        }),
      );
      const chunks = reply.chunks("discord");
      for (let i = 0; i < chunks.length; i++) {
        const payload = i === chunks.length - 1 ? { content: chunks[i], components: [callStaffRow] } : chunks[i];
        await (i === 0 ? msg.reply(payload) : msg.channel?.send ? msg.channel.send(payload) : msg.reply(payload));
      }
    });
    discordClient.on("interactionCreate", async (interaction: TicketInteractionLike) => {
      if (interaction.customId !== CALL_STAFF_CUSTOM_ID) return;
      if (interaction.channelId) await pauseChannel(interaction.channelId);
      await interaction.reply({ content: formatStaffPing() });
    });
  }

  return { assistant, commands: [], closeTicket, register };
}
