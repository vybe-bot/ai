Use when: Connecting a `createAssistant` instance to a `discord.js` `Client` with automatic mention/channel filtering, typing indicators, image attachment forwarding, slash command support, chunked replies, and approval buttons.

## `discord.attach` and `discord.replyTo`

`@vybebot/ai/discord` exports `discord` (`{ attach, replyTo }`), plus named `attachDiscord` and `replyToDiscord`. Both use small structural interfaces (`DiscordClientLike`, `DiscordAdapterMessageLike`), so `discord.js` v14 works directly without hard coupling.

### `discord.attach(client, assistant, options?)`

Returns a `() => void` detach function that removes its `messageCreate` and `interactionCreate` listeners.

| Option | Type | Default | Behavior |
| --- | --- | --- | --- |
| `reply` | `"mention" \| "always" \| ((msg) => boolean)` | `"mention"` | `"mention"` replies in DMs or when `@mentioned`; `"always"` replies to all non-bot messages; predicate enables custom rules |
| `channels` | `readonly string[]` | `undefined` | Allowlist of channel IDs for `messageCreate` |
| `threads` | `boolean` | `true` | When `channels` is set, also allow threads whose `parentId` is in `channels` |
| `slash` | `{ name?: string; description?: string } \| false` | `{ name: "ask" }` | Handles `/ask` (reads `"prompt"`, `"question"`, or `"message"` option, calls `deferReply`, `editReply`, `followUp`) |
| `canApprove` | `(interaction, approvalId) => boolean \| Promise<boolean>` | `undefined` | Guards `vybeai:approve:<id>` and `vybeai:deny:<id>` buttons; replies ephemeral denial when `false` |
| `allowedMentions` | `DiscordAllowedMentionsLike` | `{ parse: [] }` | Prevents accidental `@everyone`, `@here`, or user/role pings in AI replies |

### What happens on each message

1. Ignores bot authors and the bot's own user ID.
2. Applies `channels` / `threads` and `reply` filters.
3. Calls `discord.replyTo(message, assistant)` which keeps typing alive (`typing()`), extracts image attachment URLs (`image/*` or image file extensions), calls `assistant.respond(...)` with `thread = channelId`, splits text via `reply.chunks("discord")`, and attaches up to 5 Approve/Deny ActionRows on the final chunk if `reply.pendingApprovals` is non-empty.
4. On approval button click, verifies `canApprove`, calls `assistant.resume(...)`, updates the message (or sends `followUp` chunks), and handles chained approvals if another tool pauses.

## Full example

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
import { z } from "zod";
import { defineTool, sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { discord } from "@vybebot/ai/discord";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const assistant = createAssistant({
  store: sqliteStore(),
  model: { tier: "smart", fallback: ["fast"] },
  persona: "You are a helpful Discord assistant. Be concise.",
  guards: ["promptInjection", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50 },
  tools: {
    clearChannelNote: defineTool({
      description: "Delete a pinned note by ID (requires moderator approval).",
      schema: z.object({ noteId: z.string() }),
      needsApproval: true,
      execute: async ({ noteId }) => ({ deleted: noteId }),
    }),
  },
});

const detach = discord.attach(client, assistant, {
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
  const askCommand = new SlashCommandBuilder()
    .setName("ask")
    .setDescription("Ask the AI assistant")
    .addStringOption((opt) =>
      opt.setName("prompt").setDescription("Your question").setRequired(true),
    );
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN ?? "");
  await rest.put(Routes.applicationCommands(readyClient.user.id), {
    body: [askCommand.toJSON()],
  });
});

// Use discord.replyTo directly inside custom event listeners if needed
client.on(Events.MessageCreate, async (message) => {
  if (message.author.bot || message.content !== "!summary") return;
  await discord.replyTo(message, assistant, {
    text: "Summarize the recent discussion in this channel.",
  });
});

process.once("SIGINT", () => detach());
```

## Pitfalls

- `discord.attach` listens for `/ask` interactions, but it does **not** register the slash command with Discord—register a `/ask` command with a `"prompt"`, `"question"`, or `"message"` string option via `REST` or `client.application.commands`.
- Forgetting `GatewayIntentBits.MessageContent` causes `message.content` to be `""` in guild channels, making `"mention"` and `"always"` modes fail silently.
- Leaving `canApprove` unset allows **anyone** in the channel to click Approve/Deny buttons on `needsApproval` tools.
- `allowedMentions` defaults to `{ parse: [] }`; if you intentionally want the bot to ping a role or replied user, pass `{ allowedMentions: { parse: ["roles"], repliedUser: true } }`.

Go lower: [Create Assistant (L3)](./create-assistant.md) | [Streaming and I/O (L2)](../building-blocks/streaming-and-io.md)
Go higher: [AI Channel Recipe (L4)](../recipes/ai-channel.md) | [Server Helper Recipe (L4)](../recipes/server-helper.md)
