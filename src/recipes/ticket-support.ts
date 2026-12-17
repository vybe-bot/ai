import { createAssistant, type Assistant, type AssistantContext, type AssistantModelConfig } from "../assistant.js";
import { typing } from "../platform/io.js";
import type { AIStore } from "../store/index.js";
import { memoryStore } from "../store/memory-store.js";
import type { AIClient } from "../types.js";

const PAUSE_SCOPE = "recipe:ticket-pause";
export const CALL_STAFF_CUSTOM_ID = "vybeai:call-staff";

export interface TicketMemberLike {
  readonly roles?:
    | readonly string[]
    | { readonly cache?: { has?(id: string): boolean; values?(): IterableIterator<{ readonly id: string }> } };
}

export interface TicketMessageLike {
  readonly id: string;
  readonly content: string;
  readonly guildId?: string | null;
  readonly channelId?: string;
  readonly author?: { readonly id: string; readonly username?: string; readonly globalName?: string | null; readonly bot?: boolean } | null;
  readonly member?: TicketMemberLike | null;
  readonly channel?: {
    readonly id: string;
    readonly name?: string;
    send?(opts: string | { content: string; components?: unknown[] }): Promise<unknown>;
    sendTyping?(): Promise<unknown>;
  } | null;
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

export interface TicketSupportOptions {
  readonly store?: AIStore;
  readonly client?: AIClient;
  readonly model?: AssistantModelConfig;
  readonly persona?: string | ((ctx: AssistantContext) => string | Promise<string>);
  readonly isTicketChannel: (msg: TicketMessageLike) => boolean | Promise<boolean>;
  readonly staffRoleIds: readonly string[];
  readonly pauseMinutes?: number;
}

export interface TicketSupportRecipe {
  readonly assistant: Assistant;
  readonly commands: readonly [];
  register(client: TicketDiscordClient): void;
}

function isStaffMember(member: TicketMemberLike | null | undefined, staffRoleIds: readonly string[]): boolean {
  if (!member?.roles || staffRoleIds.length === 0) return false;
  if (Array.isArray(member.roles)) {
    return staffRoleIds.some((id) => (member.roles as readonly string[]).includes(id));
  }
  const cache = (member.roles as { readonly cache?: { has?(id: string): boolean; values?(): IterableIterator<{ readonly id: string }> } }).cache;
  if (!cache) return false;
  if (typeof cache.has === "function") {
    return staffRoleIds.some((id) => cache.has!(id));
  }
  if (typeof cache.values === "function") {
    const ids = new Set(Array.from(cache.values(), (r) => r.id));
    return staffRoleIds.some((id) => ids.has(id));
  }
  return false;
}

export function ticketSupport(options: TicketSupportOptions): TicketSupportRecipe {
  const store = options.store ?? memoryStore();
  const pauseMs = Math.max(0, options.pauseMinutes ?? 15) * 60_000;
  const assistant = createAssistant({
    store,
    client: options.client,
    model: options.model,
    persona:
      options.persona ??
      "You are a helpful support assistant inside a private Discord support ticket. Be concise, polite, and suggest calling staff if an issue needs human intervention.",
  });

  const callStaffRow = {
    type: 1,
    components: [{ type: 2, style: 2, label: "Call Staff", custom_id: CALL_STAFF_CUSTOM_ID }],
  };

  function register(discordClient: TicketDiscordClient): void {
    discordClient.on("messageCreate", async (msg: TicketMessageLike) => {
      if (!msg.author || msg.author.bot || !msg.content.trim()) return;
      if (!(await options.isTicketChannel(msg))) return;

      const channelId = msg.channelId ?? msg.channel?.id ?? msg.id;
      if (isStaffMember(msg.member, options.staffRoleIds)) {
        await store.profiles.set(PAUSE_SCOPE, channelId, { pausedUntil: Date.now() + pauseMs });
        return;
      }

      const pauseState = await store.profiles.get(PAUSE_SCOPE, channelId);
      if (typeof pauseState?.pausedUntil === "number" && Date.now() < pauseState.pausedUntil) return;

      const reply = await typing(msg.channel ?? {}, () =>
        assistant.respond({
          thread: channelId,
          guildId: msg.guildId ?? undefined,
          user: { id: msg.author!.id, name: msg.author!.globalName ?? msg.author!.username },
          text: msg.content,
        }),
      );

      const chunks = reply.chunks("discord");
      if (chunks.length === 0) return;
      for (let i = 0; i < chunks.length; i++) {
        const payload = i === chunks.length - 1 ? { content: chunks[i], components: [callStaffRow] } : chunks[i];
        await (i === 0 ? msg.reply(payload) : msg.channel?.send ? msg.channel.send(payload) : msg.reply(payload));
      }
    });

    discordClient.on("interactionCreate", async (interaction: TicketInteractionLike) => {
      if (interaction.customId !== CALL_STAFF_CUSTOM_ID) return;
      const pings = options.staffRoleIds.map((id) => `<@&${id}>`).join(" ");
      await interaction.reply({
        content: pings ? `${pings} — a user requested staff assistance in this ticket.` : "Staff have been notified.",
      });
    });
  }

  return { assistant, commands: [], register };
}
