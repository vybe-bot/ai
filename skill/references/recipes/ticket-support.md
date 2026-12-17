Use when: Auto-answering user questions in private Discord support ticket channels, pausing automatically when staff step in, and providing a "Call Staff" escalation button.

## How `recipes.ticketSupport` works

`recipes.ticketSupport(options)` from `@vybebot/ai/recipes` wires `messageCreate` and `interactionCreate` on your Discord client:

1. **Ticket matching**: For every non-bot message, calls `isTicketChannel(msg)`. Non-ticket channels are ignored.
2. **Staff pause**: If `msg.member` has any role in `staffRoleIds`, the recipe saves `{ pausedUntil: Date.now() + pauseMs }` in `store.profiles` under scope `"recipe:ticket-pause"` for that `channelId` and stays silent.
3. **Auto-reply**: While `Date.now() < pausedUntil`, user messages are skipped so human staff can handle the ticket undisturbed. Once the pause expires, the bot resumes replying.
4. **Call Staff button**: Every AI reply attaches a `"Call Staff"` button (`custom_id: CALL_STAFF_CUSTOM_ID`, `"vybeai:call-staff"`) on the last chunk. Clicking it replies in the ticket channel pinging every role in `staffRoleIds`.

### Options (`TicketSupportOptions`)

| Option | Type | Default | Purpose |
| --- | --- | --- | --- |
| `isTicketChannel` | `(msg) => boolean \| Promise<boolean>` | required | Return `true` for ticket channels (by name prefix, category `parentId`, or DB) |
| `staffRoleIds` | `readonly string[]` | required | Role IDs that pause the bot when speaking and get pinged by Call Staff |
| `pauseMinutes` | `number` | `15` | Minutes the AI stays silent after a staff member sends a message |
| `store` | `AIStore` | `memoryStore()` | Pass `sqliteStore()` to persist pause timers and ticket history |
| `model` | `AssistantModelConfig` | gateway/BYOK default | Model tier, fallback, or L0 model |
| `persona` | `string \| ((ctx) => string)` | Support assistant prompt | Customize tone, escalation rules, or product context |

## Full example

```ts
// @check
import { ChannelType, Client, Events, GatewayIntentBits } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { recipes } from "@vybebot/ai/recipes";

const STAFF_ROLE_IDS = [process.env.STAFF_ROLE_ID ?? "123456789012345678"];
const TICKET_CATEGORY_ID = process.env.TICKET_CATEGORY_ID;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const recipe = recipes.ticketSupport({
  store: sqliteStore(),
  model: { tier: "smart", fallback: ["fast"] },
  staffRoleIds: STAFF_ROLE_IDS,
  pauseMinutes: 15,
  persona:
    "You are a Tier-1 support assistant inside a private Discord ticket. Ask clarifying questions, give concise steps, and advise clicking Call Staff for account or billing actions.",
  isTicketChannel: (msg) => {
    if (TICKET_CATEGORY_ID && msg.channel && "parentId" in msg.channel) {
      return msg.channel.parentId === TICKET_CATEGORY_ID;
    }
    return msg.channel?.name?.startsWith("ticket-") ?? false;
  },
});

recipe.register(client);

client.once(Events.ClientReady, (readyClient) => {
  console.log(`Ticket support ready (${readyClient.user.tag}), type=${ChannelType.GuildText}`);
});

await client.login(process.env.DISCORD_TOKEN);
```

## How to customize

- **FAQ knowledge inside tickets**: The recipe exposes `recipe.assistant`, or you can eject to `createAssistant` with `knowledge` so the bot cites your support docs before escalating.
- **Category vs. prefix matching**: Checking `parentId` against your ticket category ID is safer than checking `channel.name?.startsWith("ticket-")` if users or staff rename channels.
- **Disable auto-pause**: Pass `pauseMinutes: 0` if you want the bot to keep answering even after staff speak (not recommended for live handoffs).

## How to eject

When you need a knowledge base, localized error handling, or custom button behavior (such as closing or claiming tickets), eject to `createAssistant` + `discord.replyTo`:

```ts
// @check
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, Client, Events, GatewayIntentBits } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { CALL_STAFF_CUSTOM_ID } from "@vybebot/ai/recipes";

const store = sqliteStore();
const staffRoleIds = ["123456789012345678"];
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
  knowledge: { namespace: (ctx) => `tickets:${ctx.guildId ?? "global"}` },
  guards: ["promptInjection", "redactSecrets"],
  persona: "You are a support assistant. Use search_knowledge before answering.",
});

client.on(Events.MessageCreate, async (msg) => {
  if (msg.author.bot || !msg.content.trim()) return;
  if (!("name" in msg.channel) || !msg.channel.name?.startsWith("ticket-")) return;
  if (msg.member?.roles.cache.some((r) => staffRoleIds.includes(r.id))) {
    await store.profiles.set("recipe:ticket-pause", msg.channelId, {
      pausedUntil: Date.now() + 15 * 60_000,
    });
    return;
  }
  const pause = await store.profiles.get("recipe:ticket-pause", msg.channelId);
  if (typeof pause?.pausedUntil === "number" && Date.now() < pause.pausedUntil) return;

  const reply = await assistant.respond({
    thread: msg.channelId,
    guildId: msg.guildId ?? undefined,
    user: { id: msg.author.id, name: msg.author.displayName },
    text: msg.content,
    locale: msg.guild?.preferredLocale ?? undefined,
  });
  const chunks = reply.chunks("discord");
  if (chunks.length === 0) return;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(CALL_STAFF_CUSTOM_ID).setLabel("Call Staff").setStyle(ButtonStyle.Secondary),
  );
  await msg.reply({ content: chunks[chunks.length - 1], components: [row] });
});
```

## Pitfalls

- Forgetting `GatewayIntentBits.Guilds` or `GatewayIntentBits.MessageContent` leaves `msg.member.roles` or `msg.content` incomplete, breaking staff-pause detection.
- Leaving `store` unset uses `memoryStore()`, which clears active `pausedUntil` timers on every bot restart.
- `recipes.ticketSupport` does not auto-enable `knowledge`; eject to `createAssistant` if the bot needs to search support documentation.
- Role pings in the `"Call Staff"` response require the bot to have permission to mention roles in that ticket channel (`<@&roleId>`).

Go lower: [Create Assistant (L3)](../assistant/create-assistant.md) | [Discord Adapter (L4)](../assistant/discord-adapter.md) | [Knowledge (L2)](../building-blocks/knowledge.md)
Go higher: [Skill Overview](../../SKILL.md)
