Use when: A Discord server wants a dedicated AI chat channel set with `/ai setup` where the bot replies without needing a mention, while still replying on `@mention` in other channels.

## How `recipes.aiChannel` works

`recipes.aiChannel(options?)` from `@vybebot/ai/recipes` creates a `{ assistant, commands, register }` recipe:

- **`/ai setup [channel]`**: Saves `{ channelId }` in `store.profiles` under scope `"recipe:ai-channel"` keyed by `guildId`. Defaults to the current channel if `channel` is omitted.
- **Auto-reply in the configured channel**: Every non-bot message in that channel triggers `assistant.respond({ thread: channelId, ... })` without requiring a mention.
- **Mention fallback everywhere else**: In all other channels, the bot replies when `@mentioned` (stripping the mention prefix).
- **Per-channel memory**: Uses `channelId` as the conversation `thread` so channel participants share context.

### Options (`AIChannelOptions`)

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `store` | `AIStore` | `memoryStore()` | Pass `sqliteStore()` so `/ai setup` and history survive restarts |
| `model` | `AssistantModelConfig` | gateway/BYOK default | Model tier, fallback `{ tier: "smart", fallback: ["fast"] }`, or L0 model |
| `persona` | `string \| ((ctx) => string)` | Helpful Discord assistant | System persona for the bot |
| `setupCommandName` | `string` | `"ai"` | Rename the slash command (e.g. `"chat"` -> `/chat setup`) |
| `client` | `AIClient` | `ai` | Custom `createAI(...)` client |

## Full example

```ts
// @check
import { Client, Events, GatewayIntentBits, REST, Routes } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { recipes } from "@vybebot/ai/recipes";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const recipe = recipes.aiChannel({
  store: sqliteStore(),
  model: { tier: "smart", fallback: ["fast"] },
  persona: "You are a friendly, concise AI assistant for this Discord community.",
});

recipe.register(client);

client.once(Events.ClientReady, async (readyClient) => {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN ?? "");
  await rest.put(Routes.applicationCommands(readyClient.user.id), {
    body: recipe.commands,
  });
  console.log(`AI channel bot ready as ${readyClient.user.tag}`);
});

await client.login(process.env.DISCORD_TOKEN);
```

## How to customize

- **Persistent storage**: Always pass `store: sqliteStore()` (with `PERSISTENT_DATA_DIR` set in production) so the `/ai setup` channel binding is not lost on restart.
- **Custom command name**: Pass `setupCommandName: "bot"` to expose `/bot setup` instead of `/ai setup`.
- **Direct access to `assistant`**: Read `recipe.assistant.knowledge`, `recipe.assistant.memory(channelId)`, or `recipe.assistant.model` without rewriting the recipe.

## How to eject

When you need `guards`, per-user `limits`, `knowledge`, or `hooks`, eject to `createAssistant` + `discord.attach` with a custom `reply` predicate:

```ts
// @check
import { Client, GatewayIntentBits } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { discord } from "@vybebot/ai/discord";

const store = sqliteStore();
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const assistant = createAssistant({
  store,
  model: { tier: "smart", fallback: ["fast"] },
  persona: "You are a helpful Discord assistant.",
  guards: ["promptInjection", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50 },
});

discord.attach(client, assistant, {
  reply: async (msg) => {
    if (!msg.guildId) return true;
    const saved = await store.profiles.get("recipe:ai-channel", msg.guildId);
    if (saved?.channelId === msg.channelId) return true;
    const botId = client.user?.id;
    return Boolean(botId && msg.mentions?.users?.has?.(botId));
  },
});
```

## Pitfalls

- Forgetting `GatewayIntentBits.MessageContent` causes `msg.content` to be empty in guild channels, so the bot ignores every message.
- Omitting `store: sqliteStore()` defaults `recipes.aiChannel` to `memoryStore()`, losing both `/ai setup` channel configuration and conversation history on restart.
- Calling `recipe.register(client)` without registering `recipe.commands` via Discord's REST API means `/ai setup` will not appear in Discord's slash-command picker.
- `recipes.aiChannel` does not restrict who can run `/ai setup`—if you need admin-only setup, eject to `createAssistant` + `discord.attach` and check `member.permissions` in your slash handler.

Go lower: [Create Assistant (L3)](../assistant/create-assistant.md) | [Discord Adapter (L4)](../assistant/discord-adapter.md)
Go higher: [Skill Overview](../../SKILL.md)
