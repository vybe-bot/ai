Use when: You want a turnkey Discord bot feature from `@vybebot/ai/recipes` (`aiChannel`, `ticketSupport`, `serverHelper`, `moderator`, or `persona`) with minimal boilerplate.

All five recipes return `{ assistant, commands, register(client) }`. Pass `sqliteStore()` so settings, pause timers, knowledge, and profiles survive restarts, and register `recipe.commands` via Discord's REST API whenever non-empty.

## `recipes.aiChannel(options?)`

Creates a dedicated AI chat channel configured via `/ai setup [channel]` (saved in `store.profiles` under `"recipe:ai-channel"` per guild). Replies to every non-bot message in that channel and falls back to `@mention` in all other channels, sharing per-channel thread history.

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `store` | `AIStore` | `memoryStore()` | Use `sqliteStore()` to persist channel binding and history |
| `model` | `AssistantModelConfig` | gateway/BYOK default | Tier (`"fast"` / `{ tier: "fast" }`) or L0 `LanguageModel` |
| `persona` | `string \| ((ctx) => string)` | Helpful Discord assistant | System instructions |
| `setupCommandName` | `string` | `"ai"` | Rename `/ai setup` (e.g. `"chat"` -> `/chat setup`) |
| `client` | `AIClient` | `ai` | Custom `createAI(...)` client |

## `recipes.ticketSupport(options)`

Auto-replies in private support ticket channels, pauses for `pauseMinutes` in `"recipe:ticket-pause"` whenever a member with a role in `staffRoleIds` speaks (or when the **Call Staff** button / `escalate_to_staff` tool fires), and attaches a `"Call Staff"` button (`CALL_STAFF_CUSTOM_ID = "vybeai:call-staff"`) that pings `staffRoleIds`.

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `isTicketChannel` | `(msg) => boolean \| Promise<boolean>` | required | Match ticket channels (e.g. `parentId` or `"ticket-"` prefix) |
| `staffRoleIds` | `readonly string[]` | required | Role IDs that pause the bot and get pinged on escalation |
| `pauseMinutes` | `number` | `15` | Minutes the AI stays quiet after staff speak or escalation (`0` disables) |
| `knowledge` | `Knowledge \| Ingestor` | `undefined` | Only an `Ingestor` splits `<guild>:public` vs `<guild>:staff` for non-staff vs staff requests; a plain `Knowledge` instance is searched directly even for non-staff requests. Staff messages pause the recipe instead of triggering search (pausing is not an access control). |
| `onClose` | `(ticket) => Promise<void> \| void` | `undefined` | Hook called by `recipe.closeTicket(ticket)` (pair with `ticketSource.close`) |
| `escalateTool` | `boolean` | `true` | Exposes `escalate_to_staff` tool so the model can ping staff and pause |
| `store` | `AIStore` | `memoryStore()` | Persist pause timers and ticket thread history |
| `model` / `persona` / `client` | — | gateway / support prompt / `ai` | Model config, prompt, or custom client |

## `recipes.serverHelper(options?)`

Provides a per-guild Q&A helper backed by `createKnowledge` (`guild:${guildId}`) with `/ask question`, `/ask teach`, `/ask forget`, and `/ask list` (teaching/forgetting requires `adminRoleIds` or Discord `Administrator`/`ManageGuild`), `@mention` replies, plus `discordSnapshot` and permission-filtered `discordTools` (`list_channels`, `list_roles`, `get_member`, `recent_messages`, `server_info`).

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `store` | `AIStore` | `memoryStore()` | Persist FTS5 knowledge docs and embeddings |
| `ingest` | `Ingestor` | `undefined` | Reuse a `@vybebot/ai/ingest` ingestor instead of manual `/ask teach` only |
| `adminRoleIds` | `readonly string[]` | `undefined` | Extra role IDs permitted to run `/ask teach` and `/ask forget` |
| `model` / `persona` / `client` | — | gateway / helper prompt / `ai` | Model config, base prompt, or custom client |

## `recipes.moderator(options)`

Two-stage moderation pipeline: `ai.classify` checks every non-bot message against `rules` (`safe` vs `violation`); only `"violation"` triggers `assistant.respond` to propose approval-gated `timeout`, `kick`, or `ban` tools with **Approve** / **Deny** buttons restricted to `modRoleIds` (or Discord `Administrator`, `KickMembers`, `BanMembers`, `ModerateMembers`).

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `rules` | `string \| readonly string[]` | required | Server rules checked by `ai.classify` and the moderator |
| `actions` | `readonly ("timeout" \| "kick" \| "ban")[]` | `["timeout", "kick", "ban"]` | Restrict which moderation tools can be proposed |
| `modRoleIds` | `readonly string[]` | `undefined` | Role IDs allowed to click Approve/Deny |
| `store` / `model` / `client` | — | `memoryStore()` / gateway / `ai` | Store, model (`"fast"` recommended), or custom client |

## `recipes.persona(options)`

Builds a companion/character bot using `memory: { scope: "user", profile: true, compact: true }` so facts and preferences persist per user across DMs and guild `@mention`s, plus a `/chat <message>` slash command.

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `name` | `string` | required | Character name injected into persona and `/chat` |
| `personality` | `string` | required | Tone, backstory, and behavioral guidelines |
| `store` / `model` / `client` | — | `memoryStore()` / gateway / `ai` | Use `sqliteStore()` to persist user profiles and summaries |

## Example

```ts
// @check
import { Client, Events, GatewayIntentBits, REST, Routes } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { recipes } from "@vybebot/ai/recipes";

const store = sqliteStore();
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const aiChan = recipes.aiChannel({
  store,
  model: { tier: "fast" },
  persona: "You are a concise, friendly community assistant.",
});

const mod = recipes.moderator({
  store,
  model: "fast",
  rules: ["No phishing or scam links.", "No harassment or slurs."],
  actions: ["timeout"],
  modRoleIds: process.env.MOD_ROLE_ID ? [process.env.MOD_ROLE_ID] : [],
});

aiChan.register(client);
mod.register(client);

client.once(Events.ClientReady, async (readyClient) => {
  const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN ?? "");
  await rest.put(Routes.applicationCommands(readyClient.user.id), {
    body: [...aiChan.commands],
  });
});
```

## Customization and ejecting

- **Customize via `recipe.assistant`**: Read `recipe.assistant.knowledge`, `recipe.assistant.memory(thread, user)`, or `recipe.assistant.model` directly. For `serverHelper`, bulk-seed docs with `createKnowledge({ store, namespace: \`guild:${guildId}\` }).addMany([...])` sharing the same `store`.
- **Tune built-in options**: Adjust `setupCommandName`, `pauseMinutes` (`0` disables staff auto-pause), `actions` (e.g. `["timeout"]` to forbid `kick`/`ban`), `adminRoleIds`, or `modRoleIds` without ejecting.
- **Channel matching in `ticketSupport`**: Prefer checking `channel.parentId === TICKET_CATEGORY_ID` over `channel.name?.startsWith("ticket-")` if users or staff rename ticket channels.
- **Escalate button ID**: `CALL_STAFF_CUSTOM_ID` (`"vybeai:call-staff"`) is exported from `@vybebot/ai/recipes` if you eject `ticketSupport` and reuse its button handler pattern.
- **Combine recipes carefully**: Only push `commands` from recipes that expose slash commands (`aiChannel`, `serverHelper`, `persona`) into your REST registration array (`ticketSupport` and `moderator` have empty `commands: []`).
- **How to eject**: When you need custom `guards`, per-user `limits`, `knowledge` inside `ticketSupport`, structured Zod `profile` schemas in `persona`, or staff/channel exemptions in `moderator`, copy `node_modules/@vybebot/ai/dist/recipes/<name>.js` (or `src/recipes/<name>.ts` from `@vybebot/ai` source: `ai-channel`, `ticket-support`, `server-helper`, `moderator`, `persona`) into your bot source and adapt it on top of `createAssistant` + `discord.attach` (`@vybebot/ai/discord`).

## Pitfalls

- Missing `GatewayIntentBits.MessageContent` leaves `msg.content` empty in guilds, silently breaking `aiChannel`, `ticketSupport`, `serverHelper`, and `moderator`. `persona` DMs also require `GatewayIntentBits.DirectMessages` + `Partials.Channel`; `moderator` benefits from `GatewayIntentBits.GuildMembers` (without it `get_member` in `serverHelper` only searches cached members).
- Leaving `store` unset defaults to `memoryStore()`, wiping `/ai setup` bindings, ticket `pausedUntil` timers, `/ask teach` docs, and user profiles on restart.
- Calling `recipe.register(client)` without uploading `recipe.commands` via Discord `REST` leaves `/ai`, `/ask`, or `/chat` absent from the slash picker.
- `recipes.aiChannel` allows anyone to run `/ai setup`; `recipes.moderator` classifies all non-bot messages unless ejected to filter staff/channels first; `recipes.moderator` approval tokens live in memory and expire on restart.
- Ensure the bot's Discord role sits above target members and holds `ModerateMembers`/`KickMembers`/`BanMembers` (for `moderator`) or role-mention perms (for `ticketSupport` `"Call Staff"`).
- `recipes.persona` shares one conversation thread per user across all servers and DMs (`scope: "user"`); avoid it if guild context must stay isolated per server.

Go lower: [Assistant](./assistant.md) | [Adapters](./adapters.md) | [Ingestion](./ingestion.md) | [Memory and Knowledge](./memory-and-knowledge.md) | [Tools and I/O](./tools-and-io.md) | [Safety and Limits](./safety-and-limits.md)
Go higher: [API Reference](./api-reference.md)
