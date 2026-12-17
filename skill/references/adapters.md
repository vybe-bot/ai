Use when: Connecting a `createAssistant` instance to a `discord.js` `Client` or a `grammy` Telegram `Bot` with mention/channel filtering, commands, chunked replies, and safe approval buttons.

## Discord adapter (`@vybebot/ai/discord`)

`discord` (`{ attach, replyTo }`), `attachDiscord`, and `replyToDiscord` use structural interfaces (`DiscordClientLike`, `DiscordAdapterMessageLike`), so `discord.js` v14 works directly. `discord.attach(client, assistant, options?)` returns a `() => void` detach function.

| Option | Type | Default | Behavior |
| --- | --- | --- | --- |
| `reply` | `"mention" \| "always" \| ((msg) => boolean \| Promise<boolean>)` | `"mention"` | `"mention"` replies in DMs or on `@mention`; `"always"` replies to all non-bot messages |
| `channels` | `readonly string[]` | `undefined` | Allowlist of channel IDs for `messageCreate` |
| `threads` | `boolean` | `true` | When `channels` is set, also allow threads whose `parentId` is in `channels` |
| `slash` | `{ name?: string; description?: string } \| false` | `{ name: "ask" }` | Handles `/ask` (`"prompt"`, `"question"`, or `"message"` option via `deferReply`/`editReply`) |
| `canApprove` | `(interaction, approvalId) => boolean \| Promise<boolean>` | safe default (below) | Authorizes `vybeai:approve:<id>` and `vybeai:deny:<id>` buttons |
| `allowedMentions` | `DiscordAllowedMentionsLike` | `{ parse: [] }` | Prevents unintended `@everyone`, `@here`, or user/role pings |

On each matching message, `discord.replyTo` ignores bots/self, starts `typing()`, forwards image attachment URLs (`image/*` or image extensions), calls `assistant.respond` with `thread = channelId`, splits with `reply.chunks("discord")`, and attaches up to 5 Approve/Deny ActionRows when `reply.pendingApprovals` is non-empty.

## Telegram adapter (`@vybebot/ai/telegram`)

`telegram` (`{ attach, replyTo }`), `attachTelegram`, and `replyToTelegram` use structural interfaces (`TelegramAdapterBotLike`, `TelegramAdapterContextLike`) compatible with `grammy`.

| Option | Type | Default | Behavior |
| --- | --- | --- | --- |
| `reply` | `"mention" \| "private" \| "always" \| ((ctx) => boolean \| Promise<boolean>)` | `"mention"` | `"mention"` replies in private chats, `@botusername`, or replies to the bot; `"private"` only in private chats |
| `command` | `string \| false` | `"ask"` | Registers `bot.command(name, ...)` (skips duplicate handling in `message:text`) |
| `canApprove` | `(ctx, approvalId) => boolean \| Promise<boolean>` | safe default (below) | Authorizes `vybeai:approve:<id>` / `vybeai:deny:<id>` callback queries |

`telegram.replyTo` sets `thread = String(ctx.chat?.id ?? ctx.from?.id ?? "dm")` and `locale = ctx.from?.language_code`, keeps `typing()` alive, sends 4096-char `reply.chunks("telegram")`, attaches an `inline_keyboard` for `pendingApprovals`, and edits the original message on button tap via `ctx.editMessageText` (falling back to `ctx.reply`).

## Approval authorization (`canApprove`)

Both adapters enforce a **safe default** when `canApprove` is omitted so random group/server members cannot approve privileged tools:

- **Discord default**: Allows only the **original requester** (tracked in-memory for 15 minutes) **or** a member with `ManageGuild` or `Administrator` permissions. Others receive an ephemeral denial (`"Only the requester or a server manager can approve this action."`).
- **Telegram default**: Allows private chats, the **original requester**, **or** a chat `administrator` / `creator` checked via `getChatMember`. Others receive an alert callback (`"Only the requester or a chat admin can approve this action."`).
- **Custom or opt-out**: Pass `canApprove` to enforce custom roles/user IDs, or explicitly pass `canApprove: () => true` to allow anyone in the channel/chat to approve.

## Examples

```ts
// @check
import {
  Client,
  Events,
  GatewayIntentBits,
  PermissionFlagsBits,
  REST,
  Routes,
  SlashCommandBuilder,
} from "discord.js";
import { Bot } from "grammy";
import { z } from "zod";
import { defineTool, sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { discord } from "@vybebot/ai/discord";
import { telegram } from "@vybebot/ai/telegram";

const assistant = createAssistant({
  store: sqliteStore({ path: ":memory:" }),
  model: "fast",
  persona: "You are a concise cross-platform assistant.",
  guards: ["promptInjection", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50 },
  locale: "auto",
  tools: {
    clearChannelNote: defineTool({
      description: "Delete a pinned note by ID (requires approval).",
      schema: z.object({ noteId: z.string() }),
      needsApproval: true,
      execute: async ({ noteId }) => ({ deleted: noteId }),
    }),
  },
});

// 1. Discord wiring (custom ManageMessages approval check; use `() => true` to allow anyone)
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const detachDiscord = discord.attach(client, assistant, {
  reply: "mention",
  channels: process.env.AI_CHANNEL_ID ? [process.env.AI_CHANNEL_ID] : undefined,
  threads: true,
  slash: { name: "ask", description: "Ask the AI assistant" },
  allowedMentions: { parse: [] },
  canApprove: (interaction) => {
    const member = interaction.member as { permissions?: { has?: (p: bigint) => boolean } } | null | undefined;
    return Boolean(member?.permissions?.has?.(PermissionFlagsBits.ManageMessages));
  },
});

client.once(Events.ClientReady, async (readyClient) => {
  const askCmd = new SlashCommandBuilder()
    .setName("ask")
    .setDescription("Ask the AI assistant")
    .addStringOption((opt) => opt.setName("prompt").setDescription("Your question").setRequired(true));
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN ?? "");
  await rest.put(Routes.applicationCommands(readyClient.user.id), { body: [askCmd.toJSON()] });
});

// 2. Telegram wiring (safe default allows requester or chat admin; opt out with `() => true`)
const bot = new Bot(process.env.TELEGRAM_BOT_TOKEN ?? "");
telegram.attach(bot, assistant, {
  reply: "mention",
  command: "ask",
  // Omit `canApprove` for safe requester-or-admin default, or opt out:
  canApprove: () => true,
});

bot.command("tldr", async (ctx) => {
  await telegram.replyTo(ctx, assistant, { text: "Give a 3-bullet summary of recent chat." });
});

process.once("SIGINT", () => detachDiscord());
```

## Pitfalls

- `discord.attach` handles `/ask` interactions, but does **not** register the command with Discord—register `/ask` with a `"prompt"`, `"question"`, or `"message"` string option via `REST`.
- Omitting `GatewayIntentBits.MessageContent` leaves Discord `message.content` empty in guilds, breaking `"mention"` and `"always"` modes.
- In Telegram groups with **BotFather privacy mode enabled** (default), the bot only sees `@mentions`, replies to itself, and `/commands`, so `"always"` mode will not receive plain group text.
- Do not register a catch-all `bot.on("message:text")` before `telegram.attach` without calling `await next()`, and remember Telegram has no `getHistory` API (history only reflects messages seen while running).
- Adapter requester metadata (`approvalMeta`) is kept in-memory; after a restart, Discord `ManageGuild`/`Administrator` or Telegram chat admins can still approve persisted runs, or provide a custom `canApprove`.

Go lower: [Assistant](./assistant.md) | [Tools and I/O](./tools-and-io.md)
Go higher: [Recipes](./recipes.md) | [API Reference](./api-reference.md)
