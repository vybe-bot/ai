Use when: you are defining typed tools (`defineTool`), adding human-in-the-loop approvals in `ai.run()`, exposing read-only Discord/Telegram context, splitting long replies (`splitMessage`), streaming live edits (`streamToMessage`), or keeping typing indicators alive (`typing`).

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
- **`discordSnapshot(guild, { member?, maxChannels?, maxRoles? })`** — Renders a compact multi-line server summary (up to 25 channels and 20 roles by default) suitable for `system`.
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
    model: "fast",
    system,
    messages: [{ role: "user", content: prompt }],
    tools,
  });

  if (first.pendingApprovals.length === 0) {
    return first.text;
  }

  const resumed = await ai.run({
    model: "fast",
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

## Code-fence-aware splitting (`ai.split` / `splitMessage`)

`ai.split(text, target)` (also exported standalone as `splitMessage`) breaks long replies into platform-sized chunks:

- `target: "discord"` (`2000` chars), `"telegram"` (`4096` chars), or any positive integer.
- Prefers paragraph breaks (`\n\n`), then newlines (`\n`), then spaces/tabs, falling back to a hard cut only when necessary.
- Tracks open Markdown fences (```` ```lang ```` or `~~~`), closing an unclosed fence at the end of a chunk and reopening it with the same language tag on the next chunk.

## Live message streaming (`streamToMessage`)

`streamToMessage(stream, options)` consumes any `AsyncIterable<string>` (such as `ai.stream(...)`) and manages rate-limit-safe live edits:

- `send(text)` — Called for the initial message and whenever `splitMessage(fullText, target)` overflows into a new follow-up message. Returns a message handle `TMessage`.
- `edit(message, text)` — Updates each sent message handle as more text arrives.
- `intervalMs` — Minimum delay between edits in milliseconds (default `1200`), with a trailing flush when the stream pauses or finishes.
- `target` — `"discord"` (default), `"telegram"`, or a custom character limit.

Returns `Promise<string>` with the full assembled text.

## Typing indicators (`typing`)

`typing(channelLike, fn)` triggers typing immediately, refreshes it every 7 seconds while `fn()` executes, and clears the interval in `finally`. Any object with `sendTyping()` (Discord), `sendChatAction("typing")`, or `replyWithChatAction("typing")` (grammY) works, and typing API failures are silently ignored.

```ts
// @check
import { ai, splitMessage, streamToMessage, typing } from "@vybebot/ai";
import type { Message } from "discord.js";
import type { Context } from "grammy";

export async function streamToDiscordChannel(
  channel: {
    sendTyping(): Promise<unknown>;
    send(opts: { content: string; allowedMentions: { parse: never[] } }): Promise<Message>;
  },
  prompt: string,
): Promise<string> {
  return typing(channel, async () => {
    const stream = ai.stream({
      model: "fast",
      messages: [{ role: "user", content: prompt }],
    });

    return streamToMessage<Message>(stream, {
      target: "discord",
      intervalMs: 1200,
      send: (text) => channel.send({ content: text, allowedMentions: { parse: [] } }),
      edit: (msg, text) => msg.edit({ content: text, allowedMentions: { parse: [] } }),
    });
  });
}

export async function sendSplitTelegramReply(
  ctx: Context,
  prompt: string,
): Promise<void> {
  const full = await typing(ctx, () => ai.text(prompt, { model: "fast" }));
  for (const chunk of splitMessage(full, "telegram")) {
    await ctx.reply(chunk);
  }
}
```

## Pitfalls

- **Discarding `first.messages` on approval**: Resuming `ai.run()` with only the original user message fails to match the pending tool-approval IDs; always pass `messages: first.messages` when supplying `approvals`.
- **Expecting Telegram history without a cache**: Telegram bots cannot fetch past channel messages from the Bot API. Without `createTelegramMessageCache` (or a message array), `recent_messages` returns an empty list with a note.
- **Omitting `member` in `discordTools` / `discordSnapshot`**: Without `member`, staff-only or private channels are visible to the model. Always pass the invoking `GuildMember` when answering regular member queries, and under `strictFunctionTypes` cast `Guild` / `GuildMember` with `as unknown as DiscordGuildLike` / `DiscordMemberLike`.
- **Mixing JSON Schema `parameters` with unvalidated args**: Plain JSON Schema tools skip Zod runtime parsing inside `execute`; validate untrusted arguments or use Zod / Standard Schema.
- **Streaming without `allowedMentions: { parse: [] }` on Discord**: If the model echoes `@everyone` or `@here` mid-stream, `send` or `edit` can ping the server unless you disable mention parsing in your callbacks.
- **Passing `intervalMs: 0` in production**: Tight edit loops quickly hit Discord (`5` edits / `5s` per channel) and Telegram rate limits. Keep `intervalMs` at `1000`–`1500` ms or higher.
- **Forgetting to handle `streamToMessage` errors**: If `ai.stream()` throws mid-stream after the first message was sent, `streamToMessage` rethrows the mapped `AIError`; handle it with `aiErrorMessage(err)` and edit or send a fallback notice.
- **Expecting `splitMessage("", "discord")` to return `[""]`**: Empty input returns `[]`; guard before calling `channel.send(chunks[0])`.

Go lower: [primitives](./primitives.md) and [API reference](./api-reference.md)
Go higher: [createAssistant](./assistant.md) and [Discord and Telegram adapters](./adapters.md)
