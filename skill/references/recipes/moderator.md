Use when: Adding AI-assisted Discord moderation that classifies messages against server rules with `ai.classify` and proposes approval-gated `timeout`, `kick`, or `ban` actions for human moderators to approve or deny.

## How `recipes.moderator` works

`recipes.moderator(options)` from `@vybebot/ai/recipes` runs a two-stage pipeline so no moderation action ever executes without human confirmation:

1. **Fast classification (`ai.classify`)**: Every non-bot message is classified into `safe` or `violation` against your `rules`. Safe messages return immediately with zero assistant turns.
2. **Approval-gated proposal**: When `ai.classify` returns `"violation"`, `assistant.respond(...)` runs with `timeout`, `kick`, and `ban` tools—each configured with `needsApproval: true`.
3. **Moderator buttons**: The recipe replies with **Approve** and **Deny** buttons (`vybeai:mod:approve:<token>` / `vybeai:mod:deny:<token>`).
4. **Role-checked resume**: Clicking a button checks `modRoleIds` (or Discord `Administrator`, `KickMembers`, `BanMembers`, `ModerateMembers` permissions), then calls `assistant.resume(...)` to execute or cancel the action.

### Options (`ModeratorOptions`)

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `rules` | `string \| readonly string[]` | required | Server rules passed to both `ai.classify` and the moderator assistant |
| `actions` | `readonly ("timeout" \| "kick" \| "ban")[]` | `["timeout", "kick", "ban"]` | Restrict which moderation tools the AI can propose |
| `modRoleIds` | `readonly string[]` | `undefined` | Role IDs allowed to click Approve/Deny (falls back to Discord mod permissions) |
| `store` | `AIStore` | `memoryStore()` | Pass `sqliteStore()` for persistent moderation thread logs |
| `model` | `AssistantModelConfig` | gateway/BYOK default | Model tier, fallback, or L0 model |
| `client` | `AIClient` | `ai` | Custom `createAI(...)` client |

## Full example

```ts
// @check
import { Client, Events, GatewayIntentBits } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { recipes } from "@vybebot/ai/recipes";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
});

const recipe = recipes.moderator({
  store: sqliteStore(),
  model: { tier: "fast" },
  rules: [
    "No phishing, crypto scams, or malicious links.",
    "No harassment, slurs, or targeted abuse.",
    "No repeated spam or unsolicited mass promotions.",
  ],
  actions: ["timeout", "kick"],
  modRoleIds: process.env.MOD_ROLE_ID ? [process.env.MOD_ROLE_ID] : [],
});

recipe.register(client);

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Moderator recipe active as ${readyClient.user.tag}`);
});

await client.login(process.env.DISCORD_TOKEN);
```

## How to customize

- **Restrict destructive actions**: Pass `actions: ["timeout"]` so the assistant can never propose `kick` or `ban`.
- **Keep classification fast**: Pass `model: { tier: "fast" }` (or `model: "fast"`) because `ai.classify` runs on every non-bot message.

## How to eject

When you need to skip staff channels, log flagged events to a `#mod-log` channel, or customize the moderation tools, eject to `ai.classify` + `createAssistant` + `defineTool({ needsApproval: true })`:

```ts
// @check
import { Client, Events, GatewayIntentBits, PermissionFlagsBits } from "discord.js";
import { z } from "zod";
import { ai, defineTool, sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { discord } from "@vybebot/ai/discord";

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
});

const assistant = createAssistant({
  store: sqliteStore(),
  model: { tier: "smart", fallback: ["fast"] },
  persona: "You are a server moderator. Propose a timeout only when a message clearly breaks rules.",
  tools: (ctx) => ({
    timeout: defineTool({
      description: "Timeout a member for N minutes.",
      needsApproval: true,
      schema: z.object({ userId: z.string(), minutes: z.number().min(1).max(10080), reason: z.string() }),
      execute: async ({ userId, minutes, reason }) => {
        const guild = client.guilds.cache.get(ctx.guildId ?? "");
        const member = await guild?.members.fetch(userId);
        if (!member) return { ok: false };
        await member.timeout(minutes * 60_000, reason);
        return { ok: true, userId, minutes };
      },
    }),
  }),
});

discord.attach(client, assistant, {
  reply: () => false,
  canApprove: (interaction) => {
    const member = interaction.member as
      | { permissions?: { has?: (p: bigint) => boolean } }
      | null
      | undefined;
    return Boolean(member?.permissions?.has?.(PermissionFlagsBits.ModerateMembers));
  },
});

client.on(Events.MessageCreate, async (msg) => {
  if (msg.author.bot || !msg.guild || !msg.content.trim()) return;
  if (msg.member?.permissions.has(PermissionFlagsBits.ModerateMembers)) return;
  const verdict = await ai.classify(msg.content, { safe: "Follows rules", violation: "Breaks rules" });
  if (verdict.label === "violation") {
    await discord.replyTo(msg, assistant, { text: `Review flagged message from ${msg.author.id}: ${msg.content}` });
  }
});
```

## Pitfalls

- Running `recipes.moderator` without `GatewayIntentBits.MessageContent` leaves `msg.content` empty, so nothing is ever classified.
- Ensure the bot's Discord role sits above target members' highest role and has **Moderate Members**, **Kick Members**, or **Ban Members** permissions, or approved executions will fail with a Discord permissions error.
- `recipes.moderator` classifies every non-bot message in all visible channels—if you want to exempt staff or specific channels, eject to `ai.classify` + `createAssistant` and filter before classifying.
- Pending approval tokens in `recipes.moderator` are kept in memory, so restarting the bot clears unclicked approval buttons.

Go lower: [Create Assistant (L3)](../assistant/create-assistant.md) | [Tools and Approvals (L2)](../building-blocks/tools-and-approvals.md) | [Object and Classify (L1)](../primitives/object-and-classify.md)
Go higher: [Skill Overview](../../SKILL.md)
