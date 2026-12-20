import { isAIUnavailable } from "../errors.js";
import { detectPromptInjection } from "../guards/prompt-injection.js";
import { redactSecretText } from "../guards/redact-secrets.js";
import type { AIStore } from "../store/index.js";
import type { AIModelInput } from "../types.js";
import type {
  IngestDelete,
  IngestEvent,
  IngestMeta,
  IngestStep,
  IngestUpsert,
} from "./types.js";

const MENTION_PATTERN = /<@!?\d+>|<@&\d+>|<#\d+>/g;
const GROUP_KEY_PREFIX = "ingest:grp:";
const GROUP_MEMBER_PREFIX = "ingest:grpmem:";
const GROUP_CHAN_PREFIX = "ingest:grpchan:";
const GROUP_LAST_PREFIX = "ingest:grplast:";

interface GroupMember {
  readonly id: string;
  readonly text: string;
  readonly authorName?: string;
  readonly timestamp: number;
}

interface GroupState {
  readonly id: string;
  readonly title?: string;
  readonly metadata: IngestMeta;
  readonly members: GroupMember[];
  readonly lastTimestamp: number;
}

async function deleteMetaKey(
  meta: NonNullable<AIStore["meta"]>,
  key: string,
): Promise<void> {
  if (typeof meta.delete === "function") {
    await meta.delete(key);
  } else {
    await meta.set(key, "");
  }
}

export interface DropBotsOptions {
  /** Keep webhook messages (common in announcement channels). Default true. */
  readonly keepWebhooks?: boolean;
  /** Keep crossposted messages from followed announcement channels. Default true. */
  readonly keepCrossposts?: boolean;
}

export function dropBots(options: DropBotsOptions = {}): IngestStep {
  const keepWebhooks = options.keepWebhooks ?? true;
  const keepCrossposts = options.keepCrossposts ?? true;
  return (events) =>
    events.filter((event) => {
      if (event.op === "delete") return true;
      if (event.metadata.authorIsBot !== true) return true;
      if (keepWebhooks && event.metadata.authorIsWebhook === true) return true;
      if (keepCrossposts && event.metadata.isCrosspost === true) return true;
      return false;
    });
}

export function minLength(n = 20): IngestStep {
  const threshold = Math.max(0, Math.floor(n));
  return (events) =>
    events.filter((event) => {
      if (event.op === "delete") return true;
      const cleaned = event.text.replace(MENTION_PATTERN, "").trim();
      return cleaned.length >= threshold;
    });
}

export function dropCommands(prefixes: readonly string[] = ["/", "!"]): IngestStep {
  return (events) =>
    events.filter((event) => {
      if (event.op === "delete") return true;
      const trimmed = event.text.trimStart();
      return !prefixes.some((p) => p.length > 0 && trimmed.startsWith(p));
    });
}

export function redactPII(): IngestStep {
  return (events) =>
    events.map((event) => {
      if (event.op === "delete") return event;
      const nextText = redactSecretText(event.text);
      const nextTitle =
        event.title !== undefined ? redactSecretText(event.title) : undefined;
      if (nextText === event.text && nextTitle === event.title) {
        return event;
      }
      return {
        ...event,
        text: nextText,
        ...(nextTitle !== undefined ? { title: nextTitle } : {}),
      };
    });
}

export function dropPromptInjection(): IngestStep {
  return (events) =>
    events.filter((event) => {
      if (event.op === "delete") return true;
      const reasons = detectPromptInjection(
        `${event.title ?? ""}\n${event.text}`,
      );
      return reasons.length === 0;
    });
}

export function tag(
  fn: (event: IngestUpsert) => Partial<IngestMeta> | undefined | null,
): IngestStep {
  return (events) =>
    events.map((event) => {
      if (event.op === "delete") return event;
      const patch = fn(event);
      if (!patch || Object.keys(patch).length === 0) return event;
      return {
        ...event,
        metadata: {
          ...event.metadata,
          ...patch,
        },
      };
    });
}

export interface GroupByThreadOptions {
  readonly windowMin?: number;
}

function formatGroupText(members: readonly GroupMember[]): string {
  const ordered = [...members].sort((a, b) => {
    if (a.timestamp !== b.timestamp) return a.timestamp - b.timestamp;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return ordered
    .map((m) => (m.authorName ? `${m.authorName}: ${m.text}` : m.text))
    .join("\n");
}

function isGroupable(event: IngestUpsert): boolean {
  return (
    typeof event.metadata.threadId === "string" ||
    typeof event.metadata.channelId === "string"
  );
}

function groupScopeKey(meta: IngestMeta): string {
  if (typeof meta.threadId === "string" && meta.threadId.length > 0) {
    return meta.threadId;
  }
  return String(meta.channelId);
}

function groupChannelKey(meta: IngestMeta): string {
  if (typeof meta.threadId === "string" && meta.threadId.length > 0) {
    return meta.threadId;
  }
  return String(meta.channelId);
}

export async function cleanupGroupIndexes(
  store: AIStore,
  sourceId: string,
  channelId: string,
): Promise<void> {
  if (!store.meta) return;
  const chanKey = `${GROUP_CHAN_PREFIX}${sourceId}:${channelId}`;
  const raw = await store.meta.get(chanKey);
  if (!raw) return;
  let groupIds: string[] = [];
  try {
    groupIds = JSON.parse(raw) as string[];
  } catch {
    groupIds = [];
  }
  for (const gid of groupIds) {
    const grpKey = `${GROUP_KEY_PREFIX}${sourceId}:${gid}`;
    const grpRaw = await store.meta.get(grpKey);
    if (grpRaw) {
      try {
        const state = JSON.parse(grpRaw) as GroupState;
        for (const m of state.members) {
          await deleteMetaKey(store.meta, `${GROUP_MEMBER_PREFIX}${sourceId}:${m.id}`);
        }
      } catch {
        // ignore corrupt state
      }
      await deleteMetaKey(store.meta, grpKey);
    }
  }
  await deleteMetaKey(store.meta, `${GROUP_LAST_PREFIX}${sourceId}:${channelId}`);
  await deleteMetaKey(store.meta, chanKey);
}

async function trackGroupInChannel(
  meta: NonNullable<AIStore["meta"]>,
  sourceId: string,
  channelKey: string,
  groupId: string,
): Promise<void> {
  const key = `${GROUP_CHAN_PREFIX}${sourceId}:${channelKey}`;
  const raw = await meta.get(key);
  let ids: string[] = [];
  if (raw) {
    try {
      ids = JSON.parse(raw) as string[];
    } catch {
      ids = [];
    }
  }
  if (!ids.includes(groupId)) {
    ids.push(groupId);
    await meta.set(key, JSON.stringify(ids));
  }
}

async function untrackGroupInChannel(
  meta: NonNullable<AIStore["meta"]>,
  sourceId: string,
  channelKey: string,
  groupId: string,
): Promise<void> {
  const key = `${GROUP_CHAN_PREFIX}${sourceId}:${channelKey}`;
  const raw = await meta.get(key);
  if (!raw) return;
  let ids: string[] = [];
  try {
    ids = JSON.parse(raw) as string[];
  } catch {
    return;
  }
  const next = ids.filter((id) => id !== groupId);
  if (next.length > 0) {
    await meta.set(key, JSON.stringify(next));
  } else {
    await deleteMetaKey(meta, key);
  }
}

export function groupByThread(options: GroupByThreadOptions = {}): IngestStep {
  const windowMs = Math.max(0, options.windowMin ?? 10) * 60_000;

  return async (events, ctx) => {
    const metaStore = ctx.store.meta;
    if (!metaStore) {
      return events;
    }

    const out: IngestEvent[] = [];
    const touchedGroups = new Map<string, IngestEvent>();

    const recordOutput = (ev: IngestEvent) => {
      const key = `${ev.op === "upsert" ? ev.metadata.source : (ev.metadata?.source ?? "")}:${ev.id}`;
      touchedGroups.set(key, ev);
    };

    for (const event of events) {
      const sourceId = event.metadata?.source ?? "default";

      if (event.op === "delete") {
        const memberKey = `${GROUP_MEMBER_PREFIX}${sourceId}:${event.id}`;
        const groupId = await metaStore.get(memberKey);
        if (!groupId) {
          out.push(event);
          continue;
        }
        const grpKey = `${GROUP_KEY_PREFIX}${sourceId}:${groupId}`;
        const raw = await metaStore.get(grpKey);
        await deleteMetaKey(metaStore, memberKey);
        if (!raw) {
          out.push(event);
          continue;
        }
        let state: GroupState;
        try {
          state = JSON.parse(raw) as GroupState;
        } catch {
          out.push(event);
          continue;
        }
        const remaining = state.members.filter((m) => m.id !== event.id);
        if (remaining.length === 0) {
          await deleteMetaKey(metaStore, grpKey);
          const chanKey = groupChannelKey(state.metadata);
          await untrackGroupInChannel(metaStore, sourceId, chanKey, groupId);
          if (typeof state.metadata.parentChannelId === "string") {
            await untrackGroupInChannel(
              metaStore,
              sourceId,
              state.metadata.parentChannelId,
              groupId,
            );
          }
          const lastKey = `${GROUP_LAST_PREFIX}${sourceId}:${groupScopeKey(state.metadata)}`;
          if ((await metaStore.get(lastKey)) === groupId) {
            await deleteMetaKey(metaStore, lastKey);
          }
          const del: IngestDelete = {
            op: "delete",
            id: groupId,
            metadata: state.metadata,
          };
          recordOutput(del);
        } else {
          const nextState: GroupState = {
            ...state,
            members: remaining,
            lastTimestamp: remaining.reduce(
              (max, m) => Math.max(max, m.timestamp),
              0,
            ),
          };
          await metaStore.set(grpKey, JSON.stringify(nextState));
          recordOutput({
            op: "upsert",
            id: groupId,
            ...(nextState.title !== undefined ? { title: nextState.title } : {}),
            text: formatGroupText(remaining),
            metadata: {
              ...nextState.metadata,
              timestamp: nextState.lastTimestamp,
            },
          });
        }
        continue;
      }

      if (!isGroupable(event)) {
        out.push(event);
        continue;
      }

      const memberKey = `${GROUP_MEMBER_PREFIX}${sourceId}:${event.id}`;
      const existingGroupId = await metaStore.get(memberKey);
      const authorName =
        typeof event.metadata.authorName === "string"
          ? event.metadata.authorName
          : undefined;
      const member: GroupMember = {
        id: event.id,
        text: event.text,
        ...(authorName ? { authorName } : {}),
        timestamp: event.metadata.timestamp,
      };

      if (existingGroupId) {
        const grpKey = `${GROUP_KEY_PREFIX}${sourceId}:${existingGroupId}`;
        const raw = await metaStore.get(grpKey);
        if (raw) {
          const state = JSON.parse(raw) as GroupState;
          const idx = state.members.findIndex((m) => m.id === event.id);
          const nextMembers =
            idx >= 0
              ? state.members.map((m, i) => (i === idx ? member : m))
              : [...state.members, member];
          const nextPriority = Math.max(
            state.metadata.priority ?? 0,
            event.metadata.priority ?? 0,
          );
          const nextState: GroupState = {
            ...state,
            members: nextMembers,
            metadata: {
              ...state.metadata,
              ...event.metadata,
              priority: nextPriority,
            },
            lastTimestamp: nextMembers.reduce(
              (max, m) => Math.max(max, m.timestamp),
              0,
            ),
          };
          await metaStore.set(grpKey, JSON.stringify(nextState));
          recordOutput({
            op: "upsert",
            id: existingGroupId,
            ...(nextState.title !== undefined ? { title: nextState.title } : {}),
            text: formatGroupText(nextMembers),
            metadata: {
              ...nextState.metadata,
              timestamp: nextState.lastTimestamp,
            },
          });
          continue;
        }
      }

      const scopeKey = groupScopeKey(event.metadata);
      const chanKey = groupChannelKey(event.metadata);
      const lastKey = `${GROUP_LAST_PREFIX}${sourceId}:${scopeKey}`;
      const isThread =
        typeof event.metadata.threadId === "string" &&
        event.metadata.threadId.length > 0;
      const lastGroupId = await metaStore.get(lastKey);

      let joinedGroup = false;
      if (lastGroupId) {
        const grpKey = `${GROUP_KEY_PREFIX}${sourceId}:${lastGroupId}`;
        const raw = await metaStore.get(grpKey);
        if (raw) {
          const state = JSON.parse(raw) as GroupState;
          const withinWindow =
            isThread ||
            Math.abs(event.metadata.timestamp - state.lastTimestamp) <= windowMs;
          if (withinWindow) {
            const nextMembers = [...state.members, member];
            const nextLast = Math.max(
              state.lastTimestamp,
              event.metadata.timestamp,
            );
            const nextPriority = Math.max(
              state.metadata.priority ?? 0,
              event.metadata.priority ?? 0,
            );
            const nextState: GroupState = {
              ...state,
              members: nextMembers,
              metadata: {
                ...state.metadata,
                priority: nextPriority,
                visibility: event.metadata.visibility,
              },
              lastTimestamp: nextLast,
            };
            await metaStore.set(grpKey, JSON.stringify(nextState));
            await metaStore.set(memberKey, lastGroupId);
            recordOutput({
              op: "upsert",
              id: lastGroupId,
              ...(nextState.title !== undefined ? { title: nextState.title } : {}),
              text: formatGroupText(nextMembers),
              metadata: {
                ...nextState.metadata,
                timestamp: nextLast,
              },
            });
            joinedGroup = true;
          }
        }
      }

      if (!joinedGroup) {
        const newGroupId = `group:${scopeKey}:${event.id}`;
        const newState: GroupState = {
          id: newGroupId,
          ...(event.title !== undefined ? { title: event.title } : {}),
          metadata: { ...event.metadata },
          members: [member],
          lastTimestamp: event.metadata.timestamp,
        };
        await metaStore.set(
          `${GROUP_KEY_PREFIX}${sourceId}:${newGroupId}`,
          JSON.stringify(newState),
        );
        await metaStore.set(memberKey, newGroupId);
        await metaStore.set(lastKey, newGroupId);
        await trackGroupInChannel(metaStore, sourceId, chanKey, newGroupId);
        if (
          typeof event.metadata.parentChannelId === "string" &&
          event.metadata.parentChannelId !== chanKey
        ) {
          await trackGroupInChannel(
            metaStore,
            sourceId,
            event.metadata.parentChannelId,
            newGroupId,
          );
        }
        recordOutput({
          op: "upsert",
          id: newGroupId,
          ...(newState.title !== undefined ? { title: newState.title } : {}),
          text: formatGroupText(newState.members),
          metadata: newState.metadata,
        });
      }
    }

    return [...out, ...touchedGroups.values()];
  };
}

export interface SummarizeTicketsOptions {
  readonly model?: AIModelInput;
  readonly prompt?: string;
}

const DEFAULT_TICKET_SUMMARY_PROMPT =
  "Summarize this resolved support ticket into a concise, anonymized, searchable knowledge base entry with three short sections:\nQuestion:\nAnswer:\nResolution:\nRemove all personal details, emails, phone numbers, usernames, account or order IDs, tokens, and user-specific private information so the entry is safe to share with other users. Do not invent details that are not in the transcript.";

export function summarizeTickets(
  options: SummarizeTicketsOptions = {},
): IngestStep {
  return async (events, ctx) => {
    if (!ctx.ai) {
      return events;
    }

    const result: IngestEvent[] = [];
    for (const event of events) {
      if (event.op === "delete" || event.metadata.source !== "ticket") {
        result.push(event);
        continue;
      }

      const guild =
        typeof event.metadata.guildId === "string"
          ? event.metadata.guildId
          : undefined;

      if (ctx.budget) {
        const check = await ctx.budget.check(guild ? { guild } : {});
        if (!check.ok) {
          ctx.log.warn(
            `Budget spent for guild "${guild ?? "global"}"; storing raw ticket transcript.`,
          );
          result.push(event);
          continue;
        }
      }

      try {
        const chat = await ctx.ai.chat({
          ...(options.model !== undefined ? { model: options.model } : { model: "fast" }),
          system: options.prompt ?? DEFAULT_TICKET_SUMMARY_PROMPT,
          messages: [{ role: "user", content: event.text }],
        });
        if (ctx.budget && chat.usage) {
          await ctx.budget.record({
            ...(guild ? { guild } : {}),
            usage: chat.usage,
          });
        }
        const summary = chat.text.trim();
        result.push(summary ? { ...event, text: summary } : event);
      } catch (error) {
        if (isAIUnavailable(error)) {
          ctx.log.warn(
            "AI unavailable while summarizing ticket; storing raw transcript.",
          );
          result.push(event);
          continue;
        }
        ctx.log.warn(
          `Ticket summarization failed; storing raw transcript: ${error instanceof Error ? error.message : String(error)}`,
        );
        result.push(event);
      }
    }
    return result;
  };
}
