import { createAssistant, type Assistant, type AssistantContext, type AssistantModelConfig } from "../assistant.js";
import type { Ingestor } from "../ingest/types.js";
import { createKnowledge, type Knowledge } from "../knowledge.js";
import { discordSnapshot, discordTools, type DiscordGuildLike, type DiscordMemberLike } from "../platform/discord-tools.js";
import type { AIStore } from "../store/index.js";
import { memoryStore } from "../store/memory-store.js";
import type { AIClient } from "../types.js";

const ADMIN_BITS = (1n << 3n) | (1n << 5n); // Administrator | ManageGuild

export interface ServerHelperCommand {
  readonly name: string;
  readonly description: string;
  readonly options?: readonly Record<string, unknown>[];
}
export interface ServerHelperInteractionLike {
  readonly commandName?: string;
  readonly guildId?: string | null;
  readonly channelId?: string | null;
  readonly guild?: DiscordGuildLike | null;
  readonly member?: DiscordMemberLike | null;
  readonly user: { readonly id: string; readonly username?: string; readonly globalName?: string | null };
  readonly options?: { getSubcommand?(required?: boolean): string | null; getString?(name: string): string | null };
  reply(opts: string | { content: string; ephemeral?: boolean }): Promise<unknown>;
  deferReply?(opts?: { ephemeral?: boolean }): Promise<unknown>;
  editReply?(opts: string | { content: string }): Promise<unknown>;
}
export interface ServerHelperMessageLike {
  readonly id: string;
  readonly content: string;
  readonly guildId?: string | null;
  readonly channelId?: string;
  readonly author?: { readonly id: string; readonly username?: string; readonly globalName?: string | null; readonly bot?: boolean } | null;
  readonly guild?: DiscordGuildLike | null;
  readonly member?: DiscordMemberLike | null;
  readonly mentions?: { has?(id: string): boolean; readonly users?: { has?(id: string): boolean } } | null;
  reply(opts: string | { content: string }): Promise<unknown>;
}
export interface ServerHelperDiscordClient {
  readonly user?: { readonly id: string } | null;
  on(event: "interactionCreate", listener: (interaction: any) => unknown): unknown;
  on(event: "messageCreate", listener: (message: any) => unknown): unknown;
}
export interface ServerHelperOptions {
  readonly store?: AIStore;
  readonly client?: AIClient;
  readonly model?: AssistantModelConfig;
  readonly persona?: string | ((ctx: AssistantContext) => string | Promise<string>);
  readonly adminRoleIds?: readonly string[];
  readonly ingest?: Ingestor;
}
export interface ServerHelperRecipe {
  readonly assistant: Assistant;
  readonly commands: readonly ServerHelperCommand[];
  register(client: ServerHelperDiscordClient): void;
}

function isAdmin(member: DiscordMemberLike | null | undefined, adminRoleIds?: readonly string[]): boolean {
  if (!member) return false;
  if (adminRoleIds?.length && member.roles?.cache) {
    const ids = new Set(Array.from(member.roles.cache.values(), (r) => r.id));
    if (adminRoleIds.some((id) => ids.has(id))) return true;
  }
  const p = member.permissions;
  if (typeof p === "bigint") return (p & ADMIN_BITS) !== 0n;
  if (p?.has) return p.has("Administrator") || p.has("ManageGuild");
  return typeof p?.bitfield === "bigint" && (p.bitfield & ADMIN_BITS) !== 0n;
}

export function serverHelper(options: ServerHelperOptions = {}): ServerHelperRecipe {
  const store = options.store ?? memoryStore();
  const kbCache = new Map<string, Knowledge>();
  const kbFor = (guildId: string) =>
    options.ingest
      ? options.ingest.knowledge(`${guildId}:public`)
      : (kbCache.get(guildId) ?? kbCache.set(guildId, createKnowledge({ store, namespace: `guild:${guildId}` })).get(guildId)!);
  const assistant = createAssistant({
    store,
    client: options.client,
    model: options.model,
    knowledge: options.ingest ?? { store, namespace: (ctx) => `guild:${ctx.guildId ?? "global"}` },
    persona: async (ctx) => {
      const base = typeof options.persona === "function"
        ? await options.persona(ctx)
        : options.persona ?? "You are a knowledgeable Discord server helper. Answer questions using the server knowledge base and server info.";
      const guild = ctx.context?.guild as DiscordGuildLike | undefined;
      return guild ? `${base}\n\n${discordSnapshot(guild, { member: ctx.context?.member as DiscordMemberLike | undefined })}` : base;
    },
    tools: (ctx) => {
      const guild = ctx.context?.guild as DiscordGuildLike | undefined;
      const member = ctx.context?.member as DiscordMemberLike | undefined;
      return guild ? discordTools(guild, { member, allow: member ? ["channels", "roles", "members", "messages", "info"] : ["channels", "roles", "members", "info"] }) : {};
    },
  });

  const commands: readonly ServerHelperCommand[] = [{
    name: "ask",
    description: "Ask a server question or manage the server knowledge base",
    options: [
      { type: 1, name: "question", description: "Ask the server helper", options: [{ type: 3, name: "question", description: "Your question", required: true }] },
      { type: 1, name: "teach", description: "Teach a server fact (admin)", options: [{ type: 3, name: "title", description: "Topic title", required: true }, { type: 3, name: "text", description: "Knowledge text", required: true }] },
      { type: 1, name: "forget", description: "Remove a knowledge entry (admin)", options: [{ type: 3, name: "id", description: "Document ID", required: true }] },
      { type: 1, name: "list", description: "List knowledge entries for this server" },
    ],
  }];

  function register(discordClient: ServerHelperDiscordClient): void {
    discordClient.on("interactionCreate", async (i: ServerHelperInteractionLike) => {
      if (i.commandName !== "ask") return;
      const guildId = i.guildId ?? i.guild?.id ?? "global";
      const sub = i.options?.getSubcommand?.(false) ?? "question";
      const kb = kbFor(guildId);

      if (sub === "teach" || sub === "forget") {
        if (!isAdmin(i.member, options.adminRoleIds)) return void (await i.reply({ content: "Only server admins can teach or forget server knowledge.", ephemeral: true }));
        if (sub === "teach") {
          const id = await kb.add({ title: i.options?.getString?.("title") ?? undefined, text: i.options?.getString?.("text") ?? "" });
          return void (await i.reply({ content: `Saved knowledge entry \`${id}\`.`, ephemeral: true }));
        }
        const docId = i.options?.getString?.("id") ?? "";
        return void (await i.reply({ content: (await kb.remove(docId)) ? `Forgot entry \`${docId}\`.` : `Entry \`${docId}\` not found.`, ephemeral: true }));
      }
      if (sub === "list") {
        const docs = await kb.list({ limit: 20 });
        return void (await i.reply({ content: docs.length ? docs.map((d) => `- \`${d.id}\`: ${d.title ?? "Untitled"}`).join("\n") : "No knowledge entries yet.", ephemeral: true }));
      }
      const question = i.options?.getString?.("question")?.trim() ?? "";
      if (!question) return void (await i.reply({ content: "Please provide a question.", ephemeral: true }));
      if (i.deferReply && i.editReply) await i.deferReply();
      const res = await assistant.respond({ thread: i.channelId ?? guildId, guildId, user: { id: i.user.id, name: i.user.globalName ?? i.user.username }, text: question, context: { guild: i.guild ?? undefined, member: i.member ?? undefined } });
      await (i.editReply ? i.editReply(res.chunks("discord")[0] ?? res.text) : i.reply(res.chunks("discord")[0] ?? res.text));
    });

    discordClient.on("messageCreate", async (msg: ServerHelperMessageLike) => {
      const botId = discordClient.user?.id;
      if (!msg.author || msg.author.bot || !botId) return;
      if (!msg.mentions?.has?.(botId) && !msg.mentions?.users?.has?.(botId) && !msg.content.includes(`<@${botId}>`) && !msg.content.includes(`<@!${botId}>`)) return;
      const text = msg.content.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim();
      if (!text) return;
      const res = await assistant.respond({ thread: msg.channelId ?? msg.id, guildId: msg.guildId ?? msg.guild?.id ?? undefined, user: { id: msg.author.id, name: msg.author.globalName ?? msg.author.username }, text, context: { guild: msg.guild ?? undefined, member: msg.member ?? undefined } });
      if (res.text) await msg.reply(res.chunks("discord")[0]);
    });
  }

  return { assistant, commands, register };
}
