Use when: Building a Discord companion or character bot that remembers facts and preferences per user across channels and DMs using persistent user profiles and automatic history compaction.

## How `recipes.persona` works

`recipes.persona(options)` from `@vybebot/ai/recipes` configures `createAssistant` with:

- **`memory: { scope: "user", profile: true, compact: true }`**:
  - **`scope: "user"`**: Shares conversation history per `user.id` across DMs and guild channels.
  - **`profile: true`**: Attaches the `update_user_profile` tool so the character saves facts/preferences the user shares, and injects `profileText()` into the system prompt on every turn.
  - **`compact: true`**: Automatically summarizes older turns in the background once history exceeds `window * 2`, keeping long-running companion chats within context limits.
- **Triggers**: Replies to all non-bot DMs (`!msg.guildId`), replies on `@mention` in guild channels, and exposes a `/chat <message>` slash command (`recipe.commands`).

### Options (`PersonaOptions`)

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `name` | `string` | required | Character name injected into the persona and `/chat` description |
| `personality` | `string` | required | Tone, backstory, and behavioral guidelines for the character |
| `store` | `AIStore` | `memoryStore()` | Pass `sqliteStore()` so user profiles and memories persist across restarts |
| `model` | `AssistantModelConfig` | gateway/BYOK default | Model tier, fallback, or L0 model |
| `client` | `AIClient` | `ai` | Custom `createAI(...)` client |

## Full example

```ts
// @check
import { Client, Events, GatewayIntentBits, Partials, REST, Routes } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { recipes } from "@vybebot/ai/recipes";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

const recipe = recipes.persona({
  store: sqliteStore(),
  model: { tier: "smart", fallback: ["fast"] },
  name: "Nova",
  personality:
    "You are a warm, witty study companion who encourages users, asks thoughtful follow-ups, and keeps replies under 3 short paragraphs.",
});

recipe.register(client);

client.once(Events.ClientReady, async (readyClient) => {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN ?? "");
  await rest.put(Routes.applicationCommands(readyClient.user.id), {
    body: recipe.commands,
  });
  console.log(`Persona bot "${readyClient.user.tag}" is online`);
});

await client.login(process.env.DISCORD_TOKEN);
```

## How to customize

- **Structured profile fields**: If you want strict keys (such as `timezone`, `goals`, `preferredName`) instead of free-form profile JSON, eject to `createAssistant` and pass `profile: { schema: z.object(...) }`.
- **Compaction tuning**: Pass `compact: { keep: 12 }` when ejecting to control how many recent messages remain un-summarized.
- **Read or reset a user's memory**: Call `recipe.assistant.memory(userId, userId)?.clear()` or `profileText()` directly.

## How to eject

Eject to `createAssistant` + `discord.attach` (or `telegram.attach`) when you want a Zod-validated user profile schema, safety `guards`, or rate `limits`:

```ts
// @check
import { Client, GatewayIntentBits, Partials } from "discord.js";
import { z } from "zod";
import { sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { discord } from "@vybebot/ai/discord";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.DirectMessages,
  ],
  partials: [Partials.Channel],
});

const assistant = createAssistant({
  store: sqliteStore(),
  model: { tier: "smart", fallback: ["fast"] },
  persona:
    "You are Nova, a warm companion. Use update_user_profile whenever the user shares their name, interests, or timezone.",
  memory: {
    scope: "user",
    window: 30,
    compact: { keep: 12 },
    profile: {
      schema: z.object({
        preferredName: z.string().optional(),
        timezone: z.string().optional(),
        interests: z.array(z.string()).optional(),
      }),
    },
  },
  guards: ["promptInjection", "moderation", "scrubSystemPrompt"],
  limits: { perMinute: 8, perUserDaily: 80 },
});

discord.attach(client, assistant, {
  reply: "mention",
  slash: { name: "chat", description: "Chat with Nova" },
});
```

## Pitfalls

- Omitting `GatewayIntentBits.DirectMessages` and `Partials.Channel` on `discord.js` `Client` prevents the bot from receiving DM `messageCreate` events.
- Leaving `store` unset defaults to `memoryStore()`, erasing every user's profile and compacted summaries when the process restarts.
- `recipes.persona` shares one conversation thread per user across every server and DM (`scope: "user"`), so avoid using it if users should not carry guild context between unrelated servers.
- Forgetting to register `recipe.commands` via Discord REST leaves `/chat` unregistered.

Go lower: [Create Assistant (L3)](../assistant/create-assistant.md) | [Memory (L2)](../building-blocks/memory.md) | [Discord Adapter (L4)](../assistant/discord-adapter.md)
Go higher: [Skill Overview](../../SKILL.md)
