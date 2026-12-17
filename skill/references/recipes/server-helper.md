Use when: A Discord server wants a Q&A helper backed by a per-guild knowledge base (`/ask teach`, `/ask forget`, `/ask list`, `/ask question`) that can also inspect live server channels, roles, members, and recent messages.

## How `recipes.serverHelper` works

`recipes.serverHelper(options?)` from `@vybebot/ai/recipes` combines three capabilities:

- **Per-guild knowledge base (`guild:${guildId}`)**: Stores taught docs in `AIStore` and wires `search_knowledge` into the assistant automatically.
- **Slash command `/ask`**:
  - `/ask question <question>`: Answers using the knowledge base and Discord server tools.
  - `/ask teach <title> <text>`: Adds a knowledge entry (requires `adminRoleIds` or Discord `Administrator`/`ManageGuild`).
  - `/ask forget <id>`: Removes an entry by ID (admin only).
  - `/ask list`: Lists up to 20 stored document IDs and titles.
- **Live Discord awareness**: Injects `discordSnapshot(guild, { member })` into the system prompt and attaches read-only `discordTools(guild, { member })` (`list_channels`, `list_roles`, `get_member`, `recent_messages`, `server_info`), filtered so a user only sees channels they have permission to view.
- **Mentions**: Also answers when `@mentioned` in any channel.

### Options (`ServerHelperOptions`)

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `store` | `AIStore` | `memoryStore()` | Pass `sqliteStore()` so taught knowledge persists in SQLite FTS5 + embeddings |
| `adminRoleIds` | `readonly string[]` | `undefined` | Extra role IDs permitted to run `/ask teach` and `/ask forget` |
| `model` | `AssistantModelConfig` | gateway/BYOK default | Model tier, fallback, or L0 model |
| `persona` | `string \| ((ctx) => string)` | Server helper prompt | Base instructions before `discordSnapshot` is appended |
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

const recipe = recipes.serverHelper({
  store: sqliteStore(),
  model: { tier: "smart", fallback: ["fast"] },
  adminRoleIds: process.env.ADMIN_ROLE_ID ? [process.env.ADMIN_ROLE_ID] : [],
  persona:
    "You are the official server helper. Cite channel names clearly and stick to verified server facts.",
});

recipe.register(client);

client.once(Events.ClientReady, async (readyClient) => {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN ?? "");
  await rest.put(Routes.applicationCommands(readyClient.user.id), {
    body: recipe.commands,
  });
  console.log(`Server helper ready as ${readyClient.user.tag}`);
});

await client.login(process.env.DISCORD_TOKEN);
```

## How to customize

- **Bulk-seed docs on startup**: Use `createKnowledge({ store, namespace: \`guild:${guildId}\` }).addMany([...])` with the same `store` passed to `serverHelper`—the `/ask` command and `search_knowledge` share the same `guild:${guildId}` namespace.
- **No embedding model?** If your provider (such as Groq or Anthropic) does not support embeddings, `createKnowledge` automatically marks the namespace keyword-only and uses SQLite FTS5 BM25 search without failing.

## How to eject

When you want to restrict which `discordTools` categories are exposed (for example, disabling `recent_messages` or `members`) or add `guards` and `limits`, eject to `createAssistant` + `discord.attach`:

```ts
// @check
import { Client, GatewayIntentBits } from "discord.js";
import {
  discordSnapshot,
  discordTools,
  sqliteStore,
  type DiscordGuildLike,
  type DiscordMemberLike,
} from "@vybebot/ai";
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
  knowledge: { namespace: (ctx) => `guild:${ctx.guildId ?? "global"}` },
  guards: ["promptInjection", "scrubSystemPrompt"],
  limits: { perMinute: 6, perGuildDaily: 500 },
  persona: (ctx) => {
    const guild = ctx.context?.guild as DiscordGuildLike | undefined;
    const member = ctx.context?.member as DiscordMemberLike | undefined;
    const base = "You are a server FAQ helper. Always search knowledge before guessing.";
    return guild ? `${base}\n\n${discordSnapshot(guild, { member })}` : base;
  },
  tools: (ctx) => {
    const guild = ctx.context?.guild as DiscordGuildLike | undefined;
    const member = ctx.context?.member as DiscordMemberLike | undefined;
    return guild ? discordTools(guild, { member, allow: ["channels", "roles", "info"] }) : {};
  },
});

discord.attach(client, assistant, { reply: "mention", slash: { name: "ask" } });
```

## Pitfalls

- Passing `memoryStore()` (the default) means everything taught with `/ask teach` is wiped when the bot restarts—always pass `sqliteStore()`.
- Forgetting to register `recipe.commands` via Discord REST leaves `/ask` missing from the server's slash-command menu.
- If `member` is omitted when calling `discordTools` directly in a custom setup, `list_channels` returns all cached channels including private staff channels—always pass `{ member }` when responding to regular members.
- `GuildMembers` intent is optional, but without it `get_member` searches only cached members unless `guild.members.fetch` is allowed.

Go lower: [Create Assistant (L3)](../assistant/create-assistant.md) | [Knowledge (L2)](../building-blocks/knowledge.md) | [Discord Adapter (L4)](../assistant/discord-adapter.md)
Go higher: [Skill Overview](../../SKILL.md)
