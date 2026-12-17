Use when: you are defining typed tools with Zod or JSON Schema, adding human-in-the-loop tool approvals in `ai.run()`, or exposing read-only Discord/Telegram server context to a model (`@vybebot/ai`).

## Defining tools with `defineTool`

`defineTool` builds a type-safe tool for `ai.chat` and `ai.run`:

- **Schemas**: Pass either a Standard Schema (`zod` 3.24+ / 4, Valibot, ArkType) or a plain JSON Schema object under `schema` (or `parameters`). With a Standard Schema, `execute(args)` is inferred automatically and arguments are validated before execution.
- **Approval gating**: Set `needsApproval: true` or `(args) => boolean | Promise<boolean>` to pause execution and ask a human before running sensitive actions.

## Resuming `ai.run()` after `pendingApprovals`

When a tool requires approval, `ai.run()` stops before executing it and returns:

- `pendingApprovals`: `Array<{ id: string; toolName: string; args: Record<string, unknown> }>`
- `messages`: The `ModelMessage[]` transcript up to the approval request.

To resume, call `ai.run()` again with the same `tools`/`system`, passing `messages: first.messages` and `approvals: [{ id, approved, reason? }]`.

## Built-in read-only platform tools

- **`discordTools(guild, { allow?, member? })`** — Returns read-only tools (`list_channels`, `list_roles`, `get_member`, `recent_messages`, `server_info`). Structurally typed on `DiscordGuildLike` so any `discord.js` v14 `Guild` fits without runtime coupling. Passing `member` restricts `list_channels`, `recent_messages`, and `server_info` to channels that member can view.
- **`discordSnapshot(guild, { member?, maxChannels?, maxRoles? })`** — Renders a compact multi-line server summary (channels up to 25, roles up to 20) suitable for `system`.
- **`telegramTools(ctx, { allow?, messages? })`** — Returns `chat_info`, `get_member`, and `recent_messages` for grammY `Context` objects.
- **`createTelegramMessageCache(maxPerChat = 100)`** — In-memory per-chat ring buffer (`record`, `list`, `clear`). Telegram's Bot API has no chat-history endpoint for bots, so record incoming updates as they arrive (or via `recordTelegramMessage(cache, ctx)`) and pass `{ messages: cache }` to `telegramTools`.

```ts
// @check
import {
  ai,
  createTelegramMessageCache,
  defineTool,
  discordSnapshot,
  discordTools,
  telegramTools,
  type DiscordGuildLike,
  type DiscordMemberLike,
} from "@vybebot/ai";
import type { Guild, GuildMember } from "discord.js";
import type { Context } from "grammy";
import { z } from "zod";

const timeoutTool = defineTool({
  description: "Timeout a member for a number of minutes.",
  schema: z.object({
    userId: z.string(),
    minutes: z.number().int().min(1).max(60),
    reason: z.string(),
  }),
  needsApproval: (args) => args.minutes > 5,
  execute: async ({ userId, minutes, reason }) => ({
    applied: true,
    userId,
    minutes,
    reason,
  }),
});

export async function runDiscordModeration(
  guild: Guild,
  caller: GuildMember,
  prompt: string,
  approveAll: boolean,
): Promise<string> {
  const guildLike = guild as unknown as DiscordGuildLike;
  const memberLike = caller as unknown as DiscordMemberLike;
  const tools = {
    ...discordTools(guildLike, { allow: ["members", "info"], member: memberLike }),
    timeout_member: timeoutTool,
  };
  const system = `You assist moderators.\n\n${discordSnapshot(guildLike, { member: memberLike })}`;

  const first = await ai.run({
    system,
    messages: [{ role: "user", content: prompt }],
    tools,
  });

  if (first.pendingApprovals.length === 0) {
    return first.text;
  }

  const resumed = await ai.run({
    system,
    messages: first.messages,
    tools,
    approvals: first.pendingApprovals.map((req) => ({
      id: req.id,
      approved: approveAll,
      reason: approveAll ? "Approved by moderator" : "Denied by moderator",
    })),
  });

  return resumed.text;
}

const tgCache = createTelegramMessageCache(100);

export function wireTelegramContext(ctx: Context) {
  tgCache.record(ctx);
  return telegramTools(ctx, {
    allow: ["chat", "messages"],
    messages: tgCache,
  });
}
```

## Pitfalls

- **Discarding `first.messages` on approval**: Resuming `ai.run()` with only the original user message fails to match the pending tool-approval IDs; always pass `messages: first.messages` when supplying `approvals`.
- **Expecting Telegram history without a cache**: Telegram bots cannot fetch past channel messages from the Bot API. Without `createTelegramMessageCache` (or a message array), `recent_messages` returns an empty list with a note.
- **Omitting `member` in `discordTools` / `discordSnapshot`**: Without `member`, staff-only or private channels are visible to the model. Always pass the invoking `GuildMember` when answering regular member queries. Under `strictFunctionTypes`, cast `discord.js` `Guild` / `GuildMember` with `as unknown as DiscordGuildLike` / `DiscordMemberLike` because `permissionsFor` and `permissions.has` use narrower parameter types.
- **Mixing JSON Schema `parameters` with unvalidated args**: Plain JSON Schema tools skip Zod runtime parsing inside `execute`; validate untrusted arguments or use Zod / Standard Schema.

Go lower: [chat, stream, and run](../primitives/chat-stream-run.md)
Go higher: [createAssistant](../assistant/create-assistant.md)
