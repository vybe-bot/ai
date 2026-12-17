Use when: Connecting a `createAssistant` instance to a `grammy` Telegram `Bot` with mention/private filtering, `/ask` command handling, typing indicators, message chunking, and inline keyboard approvals.

## `telegram.attach` and `telegram.replyTo`

`@vybebot/ai/telegram` exports `telegram` (`{ attach, replyTo }`), plus named `attachTelegram` and `replyToTelegram`. Both use structural interfaces (`TelegramAdapterBotLike`, `TelegramAdapterContextLike`), so `grammy` `Bot` instances work without hard runtime dependencies.

### `telegram.attach(bot, assistant, options?)`

| Option | Type | Default | Behavior |
| --- | --- | --- | --- |
| `reply` | `"mention" \| "private" \| "always" \| ((ctx) => boolean)` | `"mention"` | `"mention"` replies in private chats, on `@botusername`, or on replies to the bot; `"private"` replies only in `chat.type === "private"`; `"always"` replies to all text messages |
| `command` | `string \| false` | `"ask"` | Registers `bot.command(name, ...)` (prompts if empty, skips duplicate handling in `message:text`) |
| `canApprove` | `(ctx, approvalId) => boolean \| Promise<boolean>` | `undefined` | Guards `vybeai:approve:<id>` / `vybeai:deny:<id>` callback queries; shows alert `"You are not allowed to approve this action."` if `false` |

### Message flow & inline keyboard approvals

1. **Thread & locale**: Uses `String(ctx.chat?.id ?? ctx.from?.id ?? "dm")` as `thread`, and `ctx.from?.language_code` as `locale`.
2. **Typing & chunking**: Calls `typing(ctx, ...)` (`sendChatAction("typing")` loop) while `assistant.respond(...)` runs, then sends `reply.chunks("telegram")` (4096-char Telegram-safe chunks).
3. **Inline keyboard approvals**: When `reply.pendingApprovals` is non-empty, the last chunk includes an `inline_keyboard` with `Approve (<toolName>)` (`vybeai:approve:<id>`) and `Deny` (`vybeai:deny:<id>`) buttons.
4. **Callback resume**: Clicking an approval button runs `canApprove`, calls `assistant.resume(...)`, answers the callback query, and edits the original message via `ctx.editMessageText` (falling back to `ctx.reply` if editing fails or multiple chunks are returned).

## Full example

```ts
// @check
import { Bot } from "grammy";
import { z } from "zod";
import { defineTool, sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { telegram } from "@vybebot/ai/telegram";

const bot = new Bot(process.env.TELEGRAM_BOT_TOKEN ?? "");
const adminIds = new Set((process.env.ADMIN_USER_IDS ?? "").split(",").filter(Boolean));

const assistant = createAssistant({
  store: sqliteStore(),
  model: { tier: "smart", fallback: ["fast"] },
  persona: "You are a concise Telegram group and DM assistant.",
  guards: ["promptInjection", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50 },
  locale: "auto",
  tools: {
    broadcastAnnouncement: defineTool({
      description: "Send an announcement (requires admin approval).",
      schema: z.object({ title: z.string(), body: z.string() }),
      needsApproval: true,
      execute: async ({ title, body }) => ({ sent: true, title, body }),
    }),
  },
});

telegram.attach(bot, assistant, {
  reply: "mention",
  command: "ask",
  canApprove: (ctx) => adminIds.has(String(ctx.from?.id ?? "")),
});

// Optional custom command using telegram.replyTo directly
bot.command("tldr", async (ctx) => {
  await telegram.replyTo(ctx, assistant, {
    text: "Give a 3-bullet summary of our recent conversation.",
  });
});

await bot.start();
```

## Pitfalls

- In Telegram groups with **BotFather privacy mode enabled** (the default), the bot only receives messages that `@mention` it, reply to its messages, or start with `/command`; `"always"` mode will not see plain group messages unless privacy mode is disabled in `@BotFather`.
- `telegram.attach` registers `bot.command(command, ...)` and `bot.on("message:text", ...)` in order—register any custom commands (like `/tldr` above) or let `command: "ask"` handle `/ask`; do not attach a catch-all `bot.on("message:text")` before `telegram.attach` without calling `await next()`.
- Leaving `canApprove` unset allows any group member to tap `Approve` / `Deny` inline buttons.
- Telegram Bot API does not provide a `getHistory` endpoint, so `assistant` remembers only messages seen while the bot was running (stored in `sqliteStore()`).

Go lower: [Create Assistant (L3)](./create-assistant.md) | [Streaming and I/O (L2)](../building-blocks/streaming-and-io.md)
Go higher: [Persona Recipe (L4)](../recipes/persona.md) | [AI Channel Recipe (L4)](../recipes/ai-channel.md)
