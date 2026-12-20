Use when: Building a knowledge base that automatically gathers and stays in sync with Discord channels, closed support tickets, web pages, or external data sources using `@vybebot/ai/ingest`.

`createIngestor` runs inside the bot process on the existing `AIStore` (`sqliteStore()`), handling backfill cursors, live edits/deletes, batching, retries, priority-aware eviction, keyword-only recovery, and public/staff namespace separation.

## User request → level

| User asks | Agent writes | Level |
| --- | --- | --- |
| "Only learn from #announcements and #faq" | `discordChannels(client, { channels: [...] })` | Options |
| "Weight FAQ above general chat; only look back 3 months" | `priority`, `backfill: { maxAgeDays: 90 }` | Options |
| "Don't learn from new members" / "only messages with a checkmark" | Inline step: `(evs) => evs.filter(...)` | Custom step |
| "Tag billing topics so they can be searched apart" | `tag((e) => ({ topic: ... }))` | Custom step |
| "Staff answers count more than user messages" | `tag` setting `priority` by author role | Custom step |
| "Also learn from Notion / our site / GitHub releases / our database" | A custom `IngestSource` (~20 lines) | Custom source |
| "VIP-channel knowledge only for VIP members" | A router to a `vip` namespace, plus a search rule by role | Router |
| "One knowledge base shared across my servers" | `route: (e) => \`shared:${e.metadata?.visibility ?? "public"}\`` | Router |

Never hand-write backfill loops, cursor persistence, delete sync, eviction, or search fusion.

## Defaults to keep unless asked otherwise

- `visibility: "auto"` on `discordChannels` (`public` if `@everyone` can view the channel, `staff` otherwise; private threads type `12` always route to `staff`; missing permission info fails closed to `staff`; re-routed automatically on `channelUpdate` including child threads via `parentChannelId`).
- `dropBots()` and `minLength(20)` in `steps` (`dropBots()` keeps webhook and crosspost messages by default so announcement channels aren't dropped; `discordChannels` also indexes embed titles, descriptions, and fields).
- `summarizeTickets()` when `tickets()` is a source (anonymizes personal details before storing and falls back to raw transcript if AI is unavailable or budget is spent). Use `tickets({ visibility: "staff" })` if raw transcripts must never be searchable by other members.
- `priority: 10` for FAQ, rules, and announcements; `priority: -5` for general chat.
- Requires `GatewayIntentBits.GuildMessages` and `GatewayIntentBits.MessageContent`. If `MessageContent` is missing, only the Discord source logs one clear error and stays idle while `tickets`, `webPage`, and custom sources keep running.

## Built-in sources and steps

- **Sources**: `discordChannels(client, options)` (`@vybebot/ai/discord`), `tickets(options)` (`close`, `reopen`), `webPage(url, options)` (`poll` with `ETag`/`Last-Modified` and heading split).
- **Steps**: `dropBots()`, `minLength(n = 20)`, `dropCommands(prefixes?)`, `groupByThread({ windowMin = 10 })`, `redactPII()`, `dropPromptInjection()`, `summarizeTickets({ model? })`, `tag(fn)`.
- **Ingestor methods**: `start()`, `stop()`, `push(sourceId, events)`, `resync(sourceId, { fromScratch? })`, `reembed(namespace?, { force? })`, `knowledge(namespace)`, `status()`.

## Example: Discord + tickets + web + custom source + `/kb status`

```ts
// @check
import { Client, Events, GatewayIntentBits } from "discord.js";
import { ai, sqliteStore } from "@vybebot/ai";
import { discordChannels } from "@vybebot/ai/discord";
import {
  createIngestor,
  dropBots,
  groupByThread,
  minLength,
  redactPII,
  summarizeTickets,
  tag,
  tickets,
  webPage,
  type IngestSource,
} from "@vybebot/ai/ingest";
import { ticketSupport } from "@vybebot/ai/recipes";

const GUILD_ID = "YOUR_GUILD_ID";
const store = sqliteStore();
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const changelog: IngestSource = {
  id: "github:releases",
  poll: {
    every: "6h",
    async run() {
      const res = await fetch("https://api.github.com/repos/acme/app/releases?per_page=10");
      const releases = (await res.json()) as Array<{
        id: number;
        name: string;
        body?: string;
        published_at: string;
        html_url: string;
      }>;
      return releases.map((r) => ({
        op: "upsert" as const,
        id: String(r.id),
        title: r.name,
        text: r.body ?? "",
        metadata: {
          source: "github:releases",
          visibility: "public",
          guildId: GUILD_ID,
          timestamp: Date.parse(r.published_at),
          url: r.html_url,
        },
      }));
    },
  },
};

const ticketSource = tickets({ visibility: "staff", priority: 5 });

export const ingestor = createIngestor({
  store,
  client: ai,
  sources: [
    discordChannels(client, { channels: ["announcements", "faq", "rules"], priority: 10 }),
    discordChannels(client, { channels: ["general", "help"], priority: -5, backfill: { maxAgeDays: 90 } }),
    ticketSource,
    webPage("https://example.com/faq", { every: "1d", guildId: GUILD_ID, priority: 10 }),
    changelog,
  ],
  steps: [
    dropBots(),
    minLength(20),
    redactPII(),
    groupByThread({ windowMin: 10 }),
    tag((e) => (e.text.includes("billing") ? { topic: "billing" } : undefined)),
    summarizeTickets(),
  ],
});

export const support = ticketSupport({
  store,
  staffRoleIds: ["STAFF_ROLE_ID"],
  isTicketChannel: (m) => m.channel?.name?.startsWith("ticket-") ?? false,
  knowledge: ingestor,
  onClose: (t) => ticketSource.close(t),
});

export function formatKbStatus(): string {
  const s = ingestor.status();
  const srcLines = s.sources.map((src) => `${src.id}: ${src.phase} (backfilled=${src.backfilled})`);
  const nsLines = s.namespaces.map(
    (ns) => `${ns.name}: ${ns.documents} docs, ${ns.bytes} B${ns.keywordOnly ? " [keyword-only]" : ""}`,
  );
  return [`Pending: ${s.pending}`, ...srcLines, ...nsLines].join("\n");
}

client.once(Events.ClientReady, () => void ingestor.start());
support.register(client);
```

## Custom step template

```ts
// @check
import type { IngestStep } from "@vybebot/ai/ingest";

export const onlyTopic: IngestStep = (events) =>
  events.filter((ev) => ev.op === "delete" || ev.text.length >= 20);
```

Always pass `ev.op === "delete"` through in custom filter/transform steps so deleted Discord content is removed from the knowledge base.

## Pitfalls

- Setting `visibility: "public"` on staff-only channels leaks private content to non-staff users; keep `"auto"` unless explicitly asked.
- Dropping `op === "delete"` events inside custom steps violates privacy/deletion expectations.
- Forgetting `ingestor.stop()` on graceful shutdown can leave the final buffered batch unflushed.

Go lower: [Memory and Knowledge](./memory-and-knowledge.md) | [Safety and Limits](./safety-and-limits.md)
Go higher: [Recipes](./recipes.md) | [Troubleshooting](./troubleshooting.md) | [API Reference](./api-reference.md)
