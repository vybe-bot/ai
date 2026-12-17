import { generateText, pruneMessages, type ModelMessage } from "ai";
import { createVybeModels } from "./models.js";
import { defineTool, validateSchemaValue } from "./schema.js";
import type { AIStore, StoredMessage } from "./store/index.js";
import { sqliteStore } from "./store/sqlite.js";
import type {
  AIExecutableToolDefinition,
  AIInputMessage,
  AIMessage,
  AIModelInput,
  AISchemaInput,
} from "./types.js";

const DEFAULT_WINDOW = 30;

export interface AIMemoryAuthor {
  readonly id?: string;
  readonly name?: string;
}

export interface AIMemoryCompactOptions {
  readonly model?: AIModelInput;
  readonly keep?: number;
  readonly summarize?: (messages: readonly ModelMessage[]) => Promise<string>;
}

export interface AIMemoryProfileOptions {
  readonly schema?: AISchemaInput<Record<string, unknown>>;
}

export interface AIMemoryV2Options {
  readonly store?: AIStore;
  readonly thread: string;
  readonly user?: string;
  readonly window?: number;
  readonly maxTokens?: number;
  readonly compact?: boolean | AIMemoryCompactOptions;
  readonly profile?: boolean | AIMemoryProfileOptions;
  readonly persistentDataDir?: string;
}

export interface AIMemoryLoadOptions {
  readonly speakerNames?: boolean;
}

export interface AIMemoryV2 {
  load(options?: AIMemoryLoadOptions): Promise<ModelMessage[]>;
  append(
    messages: readonly AIInputMessage[],
    options?: { readonly author?: AIMemoryAuthor },
  ): Promise<void>;
  clear(): Promise<void>;
  lock<T>(fn: () => Promise<T> | T): Promise<T>;
  profileTool(): AIExecutableToolDefinition<Record<string, unknown>, { ok: true; profile: Record<string, unknown> }>;
  profileText(): Promise<string>;
  readonly thread: string;
  readonly user?: string;
  readonly store: AIStore;
  /** @internal Wait for any background compaction triggered by append(). */
  flushCompaction(): Promise<void>;
}

const threadLocks = new Map<string, Promise<unknown>>();

export function withThreadLock<T>(
  thread: string,
  fn: () => Promise<T> | T,
): Promise<T> {
  const prev = threadLocks.get(thread) ?? Promise.resolve();
  const next = prev.then(
    () => fn(),
    () => fn(),
  );
  const cleanup = next.then(
    () => {
      if (threadLocks.get(thread) === cleanup) {
        threadLocks.delete(thread);
      }
    },
    () => {
      if (threadLocks.get(thread) === cleanup) {
        threadLocks.delete(thread);
      }
    },
  );
  threadLocks.set(thread, cleanup);
  return next;
}

function estimateMessageTokens(msg: ModelMessage): number {
  const raw =
    typeof msg.content === "string"
      ? msg.content
      : JSON.stringify(msg.content);
  return Math.max(1, Math.ceil((raw?.length ?? 0) / 4)) + 4;
}

function toStoredModelMessage(msg: AIInputMessage): ModelMessage {
  if (msg.role === "assistant" && "toolCalls" in msg) {
    const simple = msg as Extract<AIMessage, { role: "assistant" }>;
    if (!simple.toolCalls || simple.toolCalls.length === 0) {
      return { role: "assistant", content: simple.content };
    }
    const parts: Array<
      | { type: "text"; text: string }
      | { type: "tool-call"; toolCallId: string; toolName: string; input: unknown }
    > = [];
    if (simple.content) {
      parts.push({ type: "text", text: simple.content });
    }
    for (const call of simple.toolCalls) {
      parts.push({
        type: "tool-call",
        toolCallId: call.id,
        toolName: call.name,
        input: call.arguments,
      });
    }
    return { role: "assistant", content: parts };
  }
  if (msg.role === "tool" && !Array.isArray(msg.content)) {
    const simple = msg as Extract<AIMessage, { role: "tool" }>;
    return {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: simple.toolCallId,
          toolName: simple.toolName,
          output: { type: "text", value: simple.content },
        },
      ],
    };
  }
  return msg as ModelMessage;
}

function applySpeakerName(msg: ModelMessage, speaker: string): ModelMessage {
  if (msg.role !== "user") return msg;
  const prefix = `${speaker}: `;
  if (typeof msg.content === "string") {
    return {
      ...msg,
      content: msg.content.startsWith(prefix) ? msg.content : `${prefix}${msg.content}`,
    };
  }
  if (Array.isArray(msg.content)) {
    let prefixed = false;
    const nextParts = msg.content.map((part) => {
      if (!prefixed && part.type === "text") {
        prefixed = true;
        return {
          ...part,
          text: part.text.startsWith(prefix) ? part.text : `${prefix}${part.text}`,
        };
      }
      return part;
    });
    if (!prefixed) {
      nextParts.unshift({ type: "text", text: prefix.trimEnd() });
    }
    return { ...msg, content: nextParts };
  }
  return msg;
}

function formatMessagesForSummary(messages: readonly ModelMessage[]): string {
  return messages
    .map((m) => {
      const text =
        typeof m.content === "string" ? m.content : JSON.stringify(m.content);
      return `[${m.role}] ${text}`;
    })
    .join("\n");
}

function trimWithTokenBudget(
  summary: ModelMessage | undefined,
  recent: ModelMessage[],
  maxTokens: number | undefined,
): ModelMessage[] {
  if (!maxTokens || maxTokens <= 0) {
    return summary ? [summary, ...recent] : recent;
  }

  let body = [...recent];
  const sumTokens = summary ? estimateMessageTokens(summary) : 0;
  const countTotal = (msgs: readonly ModelMessage[]) =>
    sumTokens + msgs.reduce((acc, m) => acc + estimateMessageTokens(m), 0);

  if (countTotal(body) > maxTokens && body.length > 2) {
    const pruned = pruneMessages({
      messages: body,
      reasoning: "before-last-message",
      toolCalls: "before-last-2-messages",
      emptyMessages: "remove",
    });
    body = pruned;
  }

  while (body.length > 1 && countTotal(body) > maxTokens) {
    body.shift();
    // Never leave orphaned tool results at the start after shifting an assistant tool-call message.
    while (body.length > 0 && body[0].role === "tool") {
      body.shift();
    }
  }
  while (body.length > 0 && body[0].role === "tool") {
    body.shift();
  }

  if (summary && countTotal(body) <= maxTokens) {
    return [summary, ...body];
  }
  return body;
}

export function createMemoryV2(options: AIMemoryV2Options): AIMemoryV2 {
  const store =
    options.store ??
    sqliteStore({ persistentDataDir: options.persistentDataDir });
  const windowSize = Math.max(1, options.window ?? DEFAULT_WINDOW);
  const compactOpts: AIMemoryCompactOptions | undefined =
    options.compact === true
      ? {}
      : options.compact && typeof options.compact === "object"
        ? options.compact
        : undefined;
  const profileOpts: AIMemoryProfileOptions | undefined =
    options.profile === true
      ? {}
      : options.profile && typeof options.profile === "object"
        ? options.profile
        : undefined;

  const profileId = options.user ?? options.thread;
  let pendingCompaction: Promise<void> = Promise.resolve();

  async function summarizeMessages(
    messages: readonly ModelMessage[],
  ): Promise<string> {
    if (compactOpts?.summarize) {
      return compactOpts.summarize(messages);
    }
    const modelArg = compactOpts?.model ?? "fast";
    const model =
      typeof modelArg === "object" && modelArg !== null
        ? modelArg
        : createVybeModels().model(modelArg);
    const transcript = formatMessagesForSummary(messages);
    const res = await generateText({
      model,
      system:
        "Summarize the older conversation turns concisely, preserving key user facts, decisions, and context. Output plain text only.",
      prompt: transcript,
    });
    return res.text.trim();
  }

  async function compactIfNeeded(): Promise<void> {
    if (!compactOpts) return;

    const plan = await withThreadLock(options.thread, async () => {
      const all = await store.messages.load(options.thread);
      const nonSummary = all.filter((m) => !m.isSummary);
      if (nonSummary.length <= windowSize * 2) {
        return null;
      }

      const keepCount = Math.max(
        1,
        Math.min(compactOpts.keep ?? windowSize, nonSummary.length - 1),
      );
      const splitIndex = all.length - keepCount;
      const toSummarizeRows = all.slice(0, splitIndex);
      const toKeepRows = all.slice(splitIndex);

      if (toSummarizeRows.length === 0) return null;

      return {
        toSummarizeRows,
        toKeepRows,
        snapshotIds: all.map((r) => r.id),
        snapshotLastId: all[all.length - 1]?.id,
        snapshotCount: all.length,
      };
    });

    if (!plan) return;

    const summaryText = await summarizeMessages(
      plan.toSummarizeRows.map((r) => r.message),
    );
    if (!summaryText) return;

    const summaryRow: StoredMessage = {
      message: {
        role: "system",
        content: `Summary of earlier conversation:\n${summaryText}`,
      },
      isSummary: true,
      createdAt: Date.now(),
    };

    await withThreadLock(options.thread, async () => {
      const current = await store.messages.load(options.thread);
      if (current.length === 0) {
        return;
      }

      const prefixMatches =
        current.length >= plan.snapshotCount &&
        plan.snapshotIds.every((id, idx) =>
          id !== undefined ? current[idx]?.id === id : true,
        );

      if (
        !prefixMatches &&
        plan.snapshotLastId !== undefined &&
        !current.some((r) => r.id === plan.snapshotLastId)
      ) {
        return;
      }

      const newlyAppended = prefixMatches
        ? current.slice(plan.snapshotCount)
        : plan.snapshotLastId !== undefined
          ? current.filter(
              (r) => r.id !== undefined && r.id > plan.snapshotLastId!,
            )
          : [];

      await store.messages.replace(options.thread, [
        summaryRow,
        ...plan.toKeepRows,
        ...newlyAppended,
      ]);
    });
  }

  return {
    thread: options.thread,
    user: options.user,
    store,

    async load(loadOpts = {}) {
      const useSpeakerNames =
        loadOpts.speakerNames ??
        Boolean(options.user && options.thread !== options.user);

      const all = await store.messages.load(options.thread);
      let summaryMsg: ModelMessage | undefined;
      const regularRows: StoredMessage[] = [];

      for (const row of all) {
        if (row.isSummary) {
          if (compactOpts) {
            summaryMsg = row.message;
          }
        } else {
          regularRows.push(row);
        }
      }

      const windowed = regularRows.slice(-windowSize);
      // Drop leading orphaned tool messages if the window cut mid-turn.
      while (windowed.length > 0 && windowed[0].message.role === "tool") {
        windowed.shift();
      }

      const rendered = windowed.map((row) => {
        if (useSpeakerNames && row.message.role === "user") {
          const speaker = row.authorName ?? row.authorId;
          if (speaker) {
            return applySpeakerName(row.message, speaker);
          }
        }
        return row.message;
      });

      return trimWithTokenBudget(summaryMsg, rendered, options.maxTokens);
    },

    async append(messages, appendOpts = {}) {
      const stored: StoredMessage[] = [];
      for (const msg of messages) {
        if (msg.role === "system") continue;
        const sdkMsg = toStoredModelMessage(msg);
        const isUser = sdkMsg.role === "user";
        stored.push({
          ...(isUser
            ? {
                authorId: appendOpts.author?.id ?? options.user,
                authorName: appendOpts.author?.name,
              }
            : {}),
          message: sdkMsg,
          createdAt: Date.now(),
        });
      }
      if (stored.length === 0) return;

      await store.messages.append(options.thread, stored);

      if (compactOpts) {
        pendingCompaction = pendingCompaction
          .then(() => compactIfNeeded())
          .catch(() => {
            // Background compaction errors must never break message delivery.
          });
      }
    },

    async clear() {
      await store.messages.clear(options.thread);
    },

    lock(fn) {
      return withThreadLock(options.thread, fn);
    },

    profileTool() {
      const userSchema = profileOpts?.schema;
      const toolSchema: AISchemaInput<Record<string, unknown>> =
        userSchema ?? {
          type: "object",
          properties: {
            updates: {
              type: "object",
              description: "Key-value pairs to merge into the user profile",
              additionalProperties: true,
            },
          },
          required: ["updates"],
        };

      return defineTool({
        description:
          "Save or update persistent facts, preferences, or notes about the current user.",
        schema: toolSchema,
        execute: async (args) => {
          const rawUpdates =
            !userSchema &&
            args &&
            typeof args === "object" &&
            "updates" in args &&
            typeof args.updates === "object" &&
            args.updates !== null
              ? (args.updates as Record<string, unknown>)
              : args;

          const current = (await store.profiles.get("user", profileId)) ?? {};
          const merged = { ...current, ...rawUpdates };
          const validated = userSchema
            ? await validateSchemaValue(userSchema, merged)
            : merged;
          await store.profiles.set("user", profileId, validated);
          return { ok: true as const, profile: validated };
        },
      });
    },

    async profileText() {
      const profile = await store.profiles.get("user", profileId);
      if (!profile || Object.keys(profile).length === 0) {
        return "";
      }
      const lines = Object.entries(profile).map(([k, v]) => {
        const rendered = typeof v === "string" ? v : JSON.stringify(v);
        return `- ${k}: ${rendered}`;
      });
      return `User profile:\n${lines.join("\n")}`;
    },

    async flushCompaction() {
      await pendingCompaction;
    },
  };
}
