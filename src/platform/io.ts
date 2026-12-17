import { splitMessage } from "../split.js";
import type { AISplitTarget } from "../types.js";

export interface StreamToMessageOptions<TMessage = unknown> {
  readonly send: (text: string) => Promise<TMessage> | TMessage;
  readonly edit: (message: TMessage, text: string) => Promise<unknown> | unknown;
  readonly intervalMs?: number;
  readonly target?: AISplitTarget;
}

export interface TypingTargetLike {
  sendTyping?: () => Promise<unknown> | unknown;
  sendChatAction?: (action: "typing") => Promise<unknown> | unknown;
  replyWithChatAction?: (action: "typing") => Promise<unknown> | unknown;
}

const TYPING_INTERVAL_MS = 7_000;

export async function streamToMessage<TMessage = unknown>(
  stream: AsyncIterable<string>,
  options: StreamToMessageOptions<TMessage>,
): Promise<string> {
  const intervalMs = Math.max(0, options.intervalMs ?? 1200);
  const target: AISplitTarget = options.target ?? "discord";

  const sent: Array<{ handle: TMessage; lastText: string }> = [];
  let fullText = "";
  let lastFlushAt = -Infinity;
  let dirty = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let queue: Promise<void> = Promise.resolve();
  let flushError: unknown;

  function clearScheduledTimer(): void {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  async function syncMessages(): Promise<void> {
    if (!fullText) return;
    const parts = splitMessage(fullText, target);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (i < sent.length) {
        if (sent[i].lastText !== part) {
          await options.edit(sent[i].handle, part);
          sent[i].lastText = part;
        }
      } else {
        const handle = await options.send(part);
        sent.push({ handle, lastText: part });
      }
    }
    lastFlushAt = Date.now();
    dirty = false;
  }

  function enqueueSync(): Promise<void> {
    queue = queue.then(async () => {
      if (flushError !== undefined) return;
      try {
        await syncMessages();
      } catch (err) {
        flushError = err;
      }
    });
    return queue;
  }

  function scheduleTrailingFlush(): void {
    if (timer !== undefined) return;
    const elapsed = Date.now() - lastFlushAt;
    const delay = Math.max(0, intervalMs - elapsed);
    timer = setTimeout(() => {
      timer = undefined;
      if (dirty) {
        void enqueueSync();
      }
    }, delay);
  }

  try {
    for await (const chunk of stream) {
      if (flushError !== undefined) {
        throw flushError;
      }
      if (!chunk) continue;
      fullText += chunk;
      dirty = true;

      if (sent.length === 0) {
        clearScheduledTimer();
        await enqueueSync();
        if (flushError !== undefined) throw flushError;
        continue;
      }

      const elapsed = Date.now() - lastFlushAt;
      if (elapsed >= intervalMs) {
        clearScheduledTimer();
        await enqueueSync();
        if (flushError !== undefined) throw flushError;
      } else {
        scheduleTrailingFlush();
      }
    }

    clearScheduledTimer();
    await queue;
    if (flushError !== undefined) throw flushError;
    if (dirty && fullText.length > 0) {
      await enqueueSync();
      if (flushError !== undefined) throw flushError;
    }
    return fullText;
  } finally {
    clearScheduledTimer();
  }
}

function triggerTyping(target: TypingTargetLike): void {
  try {
    let result: Promise<unknown> | unknown;
    if (typeof target.sendTyping === "function") {
      result = target.sendTyping();
    } else if (typeof target.sendChatAction === "function") {
      result = target.sendChatAction("typing");
    } else if (typeof target.replyWithChatAction === "function") {
      result = target.replyWithChatAction("typing");
    }
    if (result && typeof (result as Promise<unknown>).catch === "function") {
      (result as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Ignore typing errors so the wrapped task is never disrupted.
  }
}

export async function typing<T>(
  channelLike: TypingTargetLike,
  fn: () => Promise<T> | T,
): Promise<T> {
  triggerTyping(channelLike);
  const timer = setInterval(() => {
    triggerTyping(channelLike);
  }, TYPING_INTERVAL_MS);

  try {
    return await fn();
  } finally {
    clearInterval(timer);
  }
}
