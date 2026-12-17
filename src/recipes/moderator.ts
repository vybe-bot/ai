import { randomUUID } from "node:crypto";
import { createAssistant, type Assistant, type AssistantModelConfig } from "../assistant.js";
import { ai } from "../client.js";
import { defineTool } from "../schema.js";
import type { AIStore } from "../store/index.js";
import { memoryStore } from "../store/memory-store.js";
import type { AIClient, AIExecutableToolDefinition } from "../types.js";

export type ModAction = "kick" | "timeout" | "ban";
const MOD_BITS = (1n << 3n) | (1n << 1n) | (1n << 2n) | (1n << 40n);

export interface ModMemberLike {
  readonly id: string;
  readonly roles?: readonly string[] | { readonly cache?: { has?(id: string): boolean; values?(): IterableIterator<{ readonly id: string }> } };
  readonly permissions?: bigint | { has?(perm: string | bigint): boolean; readonly bitfield?: bigint };
  timeout?(durationMs: number, reason?: string): Promise<unknown>;
  kick?(reason?: string): Promise<unknown>;
  ban?(options?: { reason?: string }): Promise<unknown>;
}

export interface ModGuildLike {
  readonly id: string;
  readonly members?: {
    readonly cache?: { get?(id: string): ModMemberLike | undefined };
    fetch?(id: string): Promise<ModMemberLike | null | undefined>;
    kick?(userId: string, reason?: string): Promise<unknown>;
    ban?(userId: string, options?: { reason?: string }): Promise<unknown>;
  };
}

export interface ModMessageLike {
  readonly id: string; readonly content: string; readonly guildId?: string | null; readonly channelId?: string;
  readonly author?: { readonly id: string; readonly username?: string; readonly globalName?: string | null; readonly bot?: boolean } | null;
  readonly guild?: ModGuildLike | null;
  reply(opts: string | { content: string; components?: unknown[] }): Promise<unknown>;
}

export interface ModInteractionLike {
  readonly customId?: string; readonly guildId?: string | null; readonly guild?: ModGuildLike | null; readonly member?: ModMemberLike | null;
  readonly user: { readonly id: string; readonly username?: string; readonly globalName?: string | null };
  reply(opts: string | { content: string; ephemeral?: boolean; components?: unknown[] }): Promise<unknown>;
}

export interface ModDiscordClient {
  on(event: "messageCreate", listener: (message: any) => unknown): unknown;
  on(event: "interactionCreate", listener: (interaction: any) => unknown): unknown;
}

export interface ModeratorOptions {
  readonly store?: AIStore; readonly client?: AIClient; readonly model?: AssistantModelConfig;
  readonly rules: string | readonly string[]; readonly actions?: readonly ModAction[]; readonly modRoleIds?: readonly string[];
}

export interface ModeratorRecipe { readonly assistant: Assistant; readonly commands: readonly []; register(client: ModDiscordClient): void; }

function isModerator(member: ModMemberLike | null | undefined, modRoleIds?: readonly string[]): boolean {
  if (!member) return false;
  if (modRoleIds?.length) {
    if (Array.isArray(member.roles)) return modRoleIds.some((id) => (member.roles as readonly string[]).includes(id));
    const cache = (member.roles as { readonly cache?: { has?(id: string): boolean; values?(): IterableIterator<{ readonly id: string }> } } | undefined)?.cache;
    if (cache?.has) return modRoleIds.some((id) => cache.has!(id));
    return cache?.values ? modRoleIds.some((id) => new Set(Array.from(cache.values!(), (r) => r.id)).has(id)) : false;
  }
  const p = member.permissions;
  if (typeof p === "bigint") return (p & MOD_BITS) !== 0n;
  if (p?.has) return ["Administrator", "KickMembers", "BanMembers", "ModerateMembers"].some((perm) => p.has!(perm));
  return typeof p?.bitfield === "bigint" && (p.bitfield & MOD_BITS) !== 0n;
}

function buildModTools(guild: ModGuildLike | undefined, enabled: ReadonlySet<ModAction>): Record<string, AIExecutableToolDefinition<any, any>> {
  const resolve = async (id: string) => guild?.members?.cache?.get?.(id) ?? (await guild?.members?.fetch?.(id));
  const baseSchema = { type: "object", properties: { userId: { type: "string" }, reason: { type: "string" } }, required: ["userId"] };
  const tools: Record<string, AIExecutableToolDefinition<any, any>> = {};
  if (enabled.has("timeout")) {
    tools.timeout = defineTool({
      description: "Timeout a member for N minutes.", needsApproval: true,
      schema: { type: "object", properties: { userId: { type: "string" }, minutes: { type: "number" }, reason: { type: "string" } }, required: ["userId", "minutes"] },
      execute: async (args) => {
        const { userId, minutes, reason } = args as { userId: string; minutes: number; reason?: string };
        const m = await resolve(userId);
        if (!m?.timeout) return { ok: false, error: "Timeout unsupported." };
        await m.timeout(minutes * 60_000, reason);
        return { ok: true, action: "timeout", userId, minutes };
      },
    });
  }
  const addAction = (name: "kick" | "ban", desc: string, run: (userId: string, reason?: string) => Promise<boolean>) => {
    if (!enabled.has(name)) return;
    tools[name] = defineTool({
      description: desc, schema: baseSchema, needsApproval: true,
      execute: async (args) => {
        const { userId, reason } = args as { userId: string; reason?: string };
        return (await run(userId, reason)) ? { ok: true, action: name, userId } : { ok: false, error: `${name} unsupported.` };
      },
    });
  };
  addAction("kick", "Kick a member from the server.", async (id, r) => {
    const m = await resolve(id);
    return m?.kick ? (await m.kick(r), true) : guild?.members?.kick ? (await guild.members.kick(id, r), true) : false;
  });
  addAction("ban", "Ban a member from the server.", async (id, r) => {
    const m = await resolve(id);
    return guild?.members?.ban ? (await guild.members.ban(id, { reason: r }), true) : m?.ban ? (await m.ban({ reason: r }), true) : false;
  });
  return tools;
}

export function moderator(options: ModeratorOptions): ModeratorRecipe {
  const aiClient = options.client ?? ai;
  const rulesText = Array.isArray(options.rules) ? options.rules.join("\n") : options.rules;
  const enabled = new Set<ModAction>(options.actions ?? ["timeout", "kick", "ban"]);
  const pending = new Map<string, { thread: string; approvalIds: string[]; guildId?: string }>();
  const assistant = createAssistant({ store: options.store ?? memoryStore(), client: aiClient, model: options.model, persona: `You are a Discord server moderator. Rules:\n${rulesText}`, tools: (ctx) => buildModTools(ctx.context?.guild as ModGuildLike | undefined, enabled) });
  const classifyModel = typeof options.model === "object" && options.model !== null && "tier" in options.model ? assistant.model : options.model;
  const buildApprovalReply = (thread: string, guildId: string | undefined, approvals: readonly { readonly id: string; readonly toolName: string; readonly args: Record<string, unknown> }[], prefix: string) => {
    const token = randomUUID().slice(0, 12);
    pending.set(token, { thread, approvalIds: approvals.map((a) => a.id), guildId });
    const summary = approvals.map((a) => `${a.toolName}(${JSON.stringify(a.args)})`).join(", ");
    return { content: `${prefix}: ${summary}`, components: [{ type: 1, components: [{ type: 2, style: 3, label: "Approve", custom_id: `vybeai:mod:approve:${token}` }, { type: 2, style: 4, label: "Deny", custom_id: `vybeai:mod:deny:${token}` }] }] };
  };

  function register(discordClient: ModDiscordClient): void {
    discordClient.on("messageCreate", async (msg: ModMessageLike) => {
      if (!msg.author || msg.author.bot || !msg.content.trim()) return;
      const verdict = await aiClient.classify(msg.content, { safe: "Follows all server rules", violation: "Violates one or more server rules" }, { model: classifyModel, system: `Server moderation rules:\n${rulesText}` });
      if (verdict.label === "safe") return;
      const thread = msg.channelId ?? msg.id, guildId = msg.guildId ?? msg.guild?.id ?? undefined;
      const reply = await assistant.respond({ thread, guildId, user: { id: msg.author.id, name: msg.author.globalName ?? msg.author.username }, context: { guild: msg.guild ?? undefined }, text: `Flagged message from userId=${msg.author.id}: "${msg.content}". Take appropriate moderation action.` });
      if (reply.pendingApprovals.length > 0) await msg.reply(buildApprovalReply(thread, guildId, reply.pendingApprovals, `Moderation approval needed for <@${msg.author.id}>`));
      else if (reply.text) await msg.reply(reply.chunks("discord")[0]);
    });

    discordClient.on("interactionCreate", async (i: ModInteractionLike) => {
      const match = i.customId?.match(/^vybeai:mod:(approve|deny):(.+)$/);
      if (!match) return;
      if (!isModerator(i.member, options.modRoleIds)) return void (await i.reply({ content: "Only moderators can approve or deny moderation actions.", ephemeral: true }));
      const entry = pending.get(match[2]);
      if (!entry) return void (await i.reply({ content: "This moderation request is no longer pending.", ephemeral: true }));
      pending.delete(match[2]);
      const approved = match[1] === "approve", guildId = i.guildId ?? entry.guildId;
      const resumed = await assistant.resume({ thread: entry.thread, guildId, user: { id: i.user.id, name: i.user.globalName ?? i.user.username }, context: { guild: i.guild ?? undefined }, approvals: entry.approvalIds.map((id) => ({ id, approved })) });
      if (resumed.pendingApprovals.length > 0) await i.reply(buildApprovalReply(entry.thread, guildId, resumed.pendingApprovals, "Follow-up moderation approval needed"));
      else await i.reply({ content: resumed.text || (approved ? "Moderation action approved." : "Moderation action denied.") });
    });
  }

  return { assistant, commands: [], register };
}
