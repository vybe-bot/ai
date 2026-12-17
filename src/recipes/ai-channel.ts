import { createAssistant, type Assistant, type AssistantContext, type AssistantModelConfig } from "../assistant.js";
import { typing } from "../platform/io.js";
import type { AIStore } from "../store/index.js";
import { memoryStore } from "../store/memory-store.js";
import type { AIClient } from "../types.js";

const PROFILE_SCOPE = "recipe:ai-channel";

export interface AIChannelSlashOption {
  readonly type: number;
  readonly name: string;
  readonly description: string;
  readonly required?: boolean;
  readonly options?: readonly AIChannelSlashOption[];
}

export interface AIChannelCommand {
  readonly name: string;
  readonly description: string;
  readonly options?: readonly AIChannelSlashOption[];
}

export interface AIChannelMessageLike {
  readonly id: string;
  readonly content: string;
  readonly guildId?: string | null;
  readonly channelId?: string;
  readonly author?: { readonly id: string; readonly username?: string; readonly globalName?: string | null; readonly bot?: boolean } | null;
  readonly channel?: { readonly id: string; send?(opts: string | { content: string }): Promise<unknown>; sendTyping?(): Promise<unknown> } | null;
  readonly guild?: { readonly id: string } | null;
  readonly mentions?: { has?(id: string): boolean; readonly users?: { has?(id: string): boolean } } | null;
  reply(opts: string | { content: string }): Promise<unknown>;
}

export interface AIChannelInteractionLike {
  readonly commandName?: string;
  readonly guildId?: string | null;
  readonly channelId?: string | null;
  readonly options?: {
    getSubcommand?(required?: boolean): string | null;
    getChannel?(name: string): { readonly id: string } | null;
    getString?(name: string): string | null;
  };
  reply(opts: string | { content: string; ephemeral?: boolean }): Promise<unknown>;
}

export interface AIChannelDiscordClient {
  readonly user?: { readonly id: string } | null;
  on(event: "messageCreate", listener: (message: any) => unknown): unknown;
  on(event: "interactionCreate", listener: (interaction: any) => unknown): unknown;
}

export interface AIChannelOptions {
  readonly store?: AIStore;
  readonly client?: AIClient;
  readonly model?: AssistantModelConfig;
  readonly persona?: string | ((ctx: AssistantContext) => string | Promise<string>);
  readonly setupCommandName?: string;
}

export interface AIChannelRecipe {
  readonly assistant: Assistant;
  readonly commands: readonly AIChannelCommand[];
  register(client: AIChannelDiscordClient): void;
}

function isBotMentioned(msg: AIChannelMessageLike, botId: string | undefined): boolean {
  if (!botId) return false;
  return Boolean(
    msg.mentions?.has?.(botId) ||
    msg.mentions?.users?.has?.(botId) ||
    msg.content.includes(`<@${botId}>`) ||
    msg.content.includes(`<@!${botId}>`),
  );
}

export function aiChannel(options: AIChannelOptions = {}): AIChannelRecipe {
  const store = options.store ?? memoryStore();
  const cmdName = options.setupCommandName ?? "ai";
  const assistant = createAssistant({
    store,
    client: options.client,
    model: options.model,
    persona: options.persona ?? "You are a helpful AI assistant in a Discord server.",
  });

  const commands: readonly AIChannelCommand[] = [{
    name: cmdName,
    description: "Configure the dedicated AI chat channel",
    options: [{
      type: 1,
      name: "setup",
      description: "Set the channel where the AI replies without a mention",
      options: [{ type: 7, name: "channel", description: "Channel to bind (defaults to current)" }],
    }],
  }];

  function register(discordClient: AIChannelDiscordClient): void {
    discordClient.on("interactionCreate", async (i: AIChannelInteractionLike) => {
      if (i.commandName !== cmdName && i.commandName !== "ai-channel") return;
      const sub = i.options?.getSubcommand?.(false);
      if (sub && sub !== "setup") return;
      if (!i.guildId) return void (await i.reply({ content: "This command can only be used inside a server.", ephemeral: true }));
      const targetId = i.options?.getChannel?.("channel")?.id ?? i.options?.getString?.("channel") ?? i.channelId;
      if (!targetId) return void (await i.reply({ content: "Could not determine target channel.", ephemeral: true }));
      await store.profiles.set(PROFILE_SCOPE, i.guildId, { channelId: targetId });
      await i.reply({ content: `AI channel set to <#${targetId}>.`, ephemeral: true });
    });

    discordClient.on("messageCreate", async (msg: AIChannelMessageLike) => {
      if (!msg.author || msg.author.bot) return;
      const guildId = msg.guildId ?? msg.guild?.id ?? undefined;
      const channelId = msg.channelId ?? msg.channel?.id ?? msg.id;
      const botId = discordClient.user?.id;
      const mentioned = isBotMentioned(msg, botId);
      const profile = guildId ? await store.profiles.get(PROFILE_SCOPE, guildId) : null;
      if (profile?.channelId !== channelId && !mentioned) return;

      const cleaned = (botId ? msg.content.replace(new RegExp(`<@!?${botId}>`, "g"), "") : msg.content).trim();
      const text = cleaned || (mentioned ? "Hello!" : "");
      if (!text) return;

      const reply = await typing(msg.channel ?? {}, () =>
        assistant.respond({
          thread: channelId,
          guildId,
          user: { id: msg.author!.id, name: msg.author!.globalName ?? msg.author!.username },
          text,
        }),
      );
      const chunks = reply.chunks("discord");
      if (chunks.length === 0) return;
      await msg.reply(chunks[0]);
      for (let i = 1; i < chunks.length; i++) {
        await (msg.channel?.send ? msg.channel.send(chunks[i]) : msg.reply(chunks[i]));
      }
    });
  }

  return { assistant, commands, register };
}
