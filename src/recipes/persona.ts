import { createAssistant, type Assistant, type AssistantModelConfig } from "../assistant.js";
import { typing } from "../platform/io.js";
import type { AIStore } from "../store/index.js";
import { memoryStore } from "../store/memory-store.js";
import type { AIClient } from "../types.js";

export interface PersonaCommand {
  readonly name: string;
  readonly description: string;
  readonly options?: readonly { readonly type: number; readonly name: string; readonly description: string; readonly required?: boolean }[];
}

export interface PersonaMessageLike {
  readonly id: string;
  readonly content: string;
  readonly guildId?: string | null;
  readonly channelId?: string;
  readonly author?: { readonly id: string; readonly username?: string; readonly globalName?: string | null; readonly bot?: boolean } | null;
  readonly channel?: { readonly id: string; send?(opts: string | { content: string }): Promise<unknown>; sendTyping?(): Promise<unknown> } | null;
  readonly mentions?: { has?(id: string): boolean; readonly users?: { has?(id: string): boolean } } | null;
  reply(opts: string | { content: string }): Promise<unknown>;
}

export interface PersonaInteractionLike {
  readonly commandName?: string;
  readonly guildId?: string | null;
  readonly channelId?: string | null;
  readonly user: { readonly id: string; readonly username?: string; readonly globalName?: string | null };
  readonly options?: { getString?(name: string): string | null };
  reply(opts: string | { content: string; ephemeral?: boolean }): Promise<unknown>;
}

export interface PersonaDiscordClient {
  readonly user?: { readonly id: string } | null;
  on(event: "messageCreate", listener: (message: any) => unknown): unknown;
  on(event: "interactionCreate", listener: (interaction: any) => unknown): unknown;
}

export interface PersonaOptions {
  readonly store?: AIStore;
  readonly client?: AIClient;
  readonly model?: AssistantModelConfig;
  readonly name: string;
  readonly personality: string;
}

export interface PersonaRecipe {
  readonly assistant: Assistant;
  readonly commands: readonly PersonaCommand[];
  register(client: PersonaDiscordClient): void;
}

export function persona(options: PersonaOptions): PersonaRecipe {
  const assistant = createAssistant({
    store: options.store ?? memoryStore(),
    client: options.client,
    model: options.model,
    persona: `You are ${options.name}. ${options.personality}\n\nRemember preferences and facts the user shares with you using update_user_profile.`,
    memory: { scope: "user", profile: true, compact: true },
  });

  const commands: readonly PersonaCommand[] = [
    {
      name: "chat",
      description: `Chat with ${options.name}`,
      options: [{ type: 3, name: "message", description: "What would you like to say?", required: true }],
    },
  ];

  function register(discordClient: PersonaDiscordClient): void {
    discordClient.on("messageCreate", async (msg: PersonaMessageLike) => {
      if (!msg.author || msg.author.bot) return;
      const botId = discordClient.user?.id;
      const mentioned = Boolean(
        botId && (msg.mentions?.has?.(botId) || msg.mentions?.users?.has?.(botId) || msg.content.includes(`<@${botId}>`) || msg.content.includes(`<@!${botId}>`)),
      );
      if (msg.guildId && !mentioned) return;

      const text = (botId ? msg.content.replace(new RegExp(`<@!?${botId}>`, "g"), "").trim() : msg.content.trim()) || (mentioned ? "Hi!" : "");
      if (!text) return;

      const reply = await typing(msg.channel ?? {}, () =>
        assistant.respond({
          thread: msg.channelId ?? msg.author!.id,
          guildId: msg.guildId ?? undefined,
          user: { id: msg.author!.id, name: msg.author!.globalName ?? msg.author!.username },
          text,
        }),
      );
      const chunks = reply.chunks("discord");
      if (chunks.length > 0) await msg.reply(chunks[0]);
    });

    discordClient.on("interactionCreate", async (i: PersonaInteractionLike) => {
      if (i.commandName !== "chat") return;
      const text = i.options?.getString?.("message")?.trim() ?? "";
      if (!text) {
        await i.reply({ content: "Please provide a message.", ephemeral: true });
        return;
      }
      const reply = await assistant.respond({
        thread: i.channelId ?? i.user.id,
        guildId: i.guildId ?? undefined,
        user: { id: i.user.id, name: i.user.globalName ?? i.user.username },
        text,
      });
      await i.reply(reply.chunks("discord")[0] ?? reply.text);
    });
  }

  return { assistant, commands, register };
}
