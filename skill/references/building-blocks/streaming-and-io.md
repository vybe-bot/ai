Use when: you are splitting long AI replies for Discord/Telegram without breaking Markdown code fences, streaming live edits to a chat message, or keeping a typing indicator alive (`@vybebot/ai`).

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
  const full = await typing(ctx, () => ai.text(prompt));
  for (const chunk of splitMessage(full, "telegram")) {
    await ctx.reply(chunk);
  }
}
```

## Pitfalls

- **Streaming without `allowedMentions: { parse: [] }` on Discord**: If the model echoes `@everyone` or `@here` mid-stream, `send` or `edit` can ping the server unless you disable mention parsing in your callbacks.
- **Passing `intervalMs: 0` in production**: Tight edit loops quickly hit Discord (`5` edits / `5s` per channel) and Telegram rate limits. Keep `intervalMs` at `1000`–`1500` ms or higher.
- **Forgetting to swallow `streamToMessage` errors on stream failure**: If the underlying `ai.stream()` throws mid-stream (after the first message was already sent), `streamToMessage` rethrows the mapped `AIError`; handle it with `aiErrorMessage(err)` and edit or send a fallback notice.
- **Expecting `splitMessage("", "discord")` to return `[""]`**: Empty input returns `[]`; guard before calling `channel.send(chunks[0])`.

Go lower: [chat, stream, and run](../primitives/chat-stream-run.md)
Go higher: [Discord adapter](../assistant/discord-adapter.md) and [Telegram adapter](../assistant/telegram-adapter.md)
