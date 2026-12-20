import type {
  IngestEvent,
  IngestPage,
  IngestSource,
  IngestUpsert,
  SourceContext,
} from "../ingest/types.js";

const VIEW_CHANNEL_BIT = 1n << 10n;
const MESSAGE_CONTENT_BIT = 1n << 15n;
const PRIVATE_THREAD_TYPE = 12;
const IS_CROSSPOST_FLAG = 1 << 1;
const CROSSPOSTED_FLAG = 1 << 0;
const DEFAULT_MAX_MESSAGES = 5_000;
const DEFAULT_MAX_AGE_DAYS = 365;
const PAGE_SIZE = 100;

export type ChannelMatcher = (channel: DiscordSourceChannelLike) => boolean;

export interface DiscordSourceRoleLike {
  readonly id?: string;
}

export interface DiscordPermissionOverwriteLike {
  readonly id?: string;
  readonly allow?: bigint | string | { readonly bitfield?: bigint | string };
  readonly deny?: bigint | string | { readonly bitfield?: bigint | string };
}

export interface DiscordPermissionsCheckLike {
  readonly bitfield?: bigint | string;
  has?(perm: "ViewChannel" | bigint): boolean;
}

export interface DiscordSourceGuildLike {
  readonly id: string;
  readonly roles?: {
    readonly everyone?: DiscordSourceRoleLike;
  };
  readonly channels?: {
    readonly cache?: {
      values(): IterableIterator<DiscordSourceChannelLike>;
      get?(id: string): DiscordSourceChannelLike | undefined;
    };
  };
}

export interface DiscordSourceEmbedFieldLike {
  readonly name?: string;
  readonly value?: string;
}

export interface DiscordSourceEmbedLike {
  readonly title?: string | null;
  readonly description?: string | null;
  readonly fields?: readonly DiscordSourceEmbedFieldLike[];
}

export interface DiscordSourceMessageFlagsLike {
  readonly bitfield?: number | bigint;
  has?(flag: "Crossposted" | "IsCrosspost" | number | bigint): boolean;
}

export interface DiscordSourceMessageLike {
  readonly id: string;
  readonly content?: string;
  readonly embeds?: readonly DiscordSourceEmbedLike[];
  readonly webhookId?: string | null;
  readonly flags?: DiscordSourceMessageFlagsLike | number | bigint | null;
  readonly createdTimestamp?: number;
  readonly editedTimestamp?: number | null;
  readonly guildId?: string | null;
  readonly channelId?: string;
  readonly url?: string;
  readonly author?: {
    readonly id?: string;
    readonly username?: string;
    readonly globalName?: string | null;
    readonly bot?: boolean;
  } | null;
  readonly channel?: DiscordSourceChannelLike | null;
  readonly guild?: DiscordSourceGuildLike | null;
}

export interface DiscordSourceChannelLike {
  readonly id: string;
  readonly type?: number | string;
  readonly name?: string;
  readonly guildId?: string;
  readonly parentId?: string | null;
  readonly guild?: DiscordSourceGuildLike | null;
  readonly isThread?: () => boolean;
  readonly isTextBased?: () => boolean;
  readonly permissionOverwrites?: {
    readonly cache?: {
      get?(id: string): DiscordPermissionOverwriteLike | undefined;
      values?(): IterableIterator<DiscordPermissionOverwriteLike>;
    };
  };
  permissionsFor?(target: any): DiscordPermissionsCheckLike | null;
  readonly messages?: {
    fetch(opts: { limit?: number; before?: string; after?: string }): Promise<
      | { values(): IterableIterator<DiscordSourceMessageLike>; size?: number }
      | readonly DiscordSourceMessageLike[]
    >;
  };
  readonly threads?: {
    fetchActive?(): Promise<{
      readonly threads?: {
        values(): IterableIterator<DiscordSourceChannelLike>;
      };
    }>;
  };
}

export interface DiscordSourceClientLike {
  readonly options?: {
    readonly intents?: unknown;
  };
  readonly guilds?: {
    readonly cache?: {
      values(): IterableIterator<DiscordSourceGuildLike>;
      get?(id: string): DiscordSourceGuildLike | undefined;
    };
  };
  on(event: string, listener: (...args: any[]) => unknown): unknown;
  off?(event: string, listener: (...args: any[]) => unknown): unknown;
  removeListener?(event: string, listener: (...args: any[]) => unknown): unknown;
}

export interface DiscordChannelsOptions {
  readonly id?: string;
  readonly guildId?: string;
  readonly channels: readonly (string | ChannelMatcher)[];
  readonly visibility?: "auto" | string;
  readonly priority?: number;
  readonly backfill?: {
    readonly maxMessages?: number;
    readonly maxAgeDays?: number;
  };
  readonly includeThreads?: boolean;
}

function toBigIntBits(value: unknown): bigint | null {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isFinite(value)) return BigInt(value);
  if (typeof value === "string" && /^\d+$/.test(value)) return BigInt(value);
  if (typeof value === "object" && value !== null && "bitfield" in value) {
    return toBigIntBits((value as { bitfield?: unknown }).bitfield);
  }
  return null;
}

function hasMessageContentIntent(client: DiscordSourceClientLike): boolean {
  const intents = client.options?.intents;
  if (intents === undefined || intents === null) {
    // Allow minimal mocked clients that omit options.intents.
    return true;
  }
  if (
    typeof intents === "object" &&
    "has" in intents &&
    typeof (intents as { has: unknown }).has === "function"
  ) {
    const checker = intents as { has(bit: unknown): boolean };
    try {
      if (checker.has("MessageContent") || checker.has(MESSAGE_CONTENT_BIT)) {
        return true;
      }
      return false;
    } catch {
      // fall through to bitfield check
    }
  }
  if (Array.isArray(intents)) {
    return intents.some(
      (item) =>
        item === "MessageContent" ||
        item === Number(MESSAGE_CONTENT_BIT) ||
        item === MESSAGE_CONTENT_BIT,
    );
  }
  const bits = toBigIntBits(intents);
  if (bits !== null) {
    return (bits & MESSAGE_CONTENT_BIT) !== 0n;
  }
  return true;
}

export function isPrivateThread(channel: DiscordSourceChannelLike): boolean {
  return (
    channel.type === PRIVATE_THREAD_TYPE ||
    channel.type === "GuildPrivateThread" ||
    channel.type === "PrivateThread"
  );
}

function extractMessageText(msg: DiscordSourceMessageLike): string {
  const parts: string[] = [];
  if (msg.content?.trim()) {
    parts.push(msg.content.trim());
  }
  if (Array.isArray(msg.embeds)) {
    for (const embed of msg.embeds) {
      if (embed.title?.trim()) parts.push(embed.title.trim());
      if (embed.description?.trim()) parts.push(embed.description.trim());
      if (Array.isArray(embed.fields)) {
        for (const f of embed.fields) {
          const line = [f.name?.trim(), f.value?.trim()].filter(Boolean).join(": ");
          if (line) parts.push(line);
        }
      }
    }
  }
  return parts.join("\n").trim();
}

function isCrosspostMessage(msg: DiscordSourceMessageLike): boolean {
  const flags = msg.flags;
  if (flags === undefined || flags === null) return false;
  if (typeof flags === "object") {
    if (typeof flags.has === "function") {
      try {
        if (
          flags.has("IsCrosspost") ||
          flags.has("Crossposted") ||
          flags.has(IS_CROSSPOST_FLAG) ||
          flags.has(CROSSPOSTED_FLAG)
        ) {
          return true;
        }
      } catch {
        // fall through to bitfield check
      }
    }
    const bits = toBigIntBits(flags.bitfield);
    return bits !== null && (bits & BigInt(IS_CROSSPOST_FLAG | CROSSPOSTED_FLAG)) !== 0n;
  }
  const bits = toBigIntBits(flags);
  return bits !== null && (bits & BigInt(IS_CROSSPOST_FLAG | CROSSPOSTED_FLAG)) !== 0n;
}

export function resolveChannelVisibility(
  channel: DiscordSourceChannelLike,
  configured: "auto" | string = "auto",
): string {
  if (configured !== "auto") {
    return configured;
  }
  // Private threads inherit their parent channel's permissions in discord.js, so always treat them as staff.
  if (isPrivateThread(channel)) {
    return "staff";
  }
  const guild = channel.guild;
  const everyoneId = guild?.roles?.everyone?.id ?? guild?.id ?? channel.guildId;
  if (!everyoneId) {
    return "staff";
  }

  // Prefer discord.js permissionsFor(@everyone) when available.
  if (typeof channel.permissionsFor === "function") {
    const target = guild?.roles?.everyone ?? everyoneId;
    try {
      const perms = channel.permissionsFor(target);
      if (perms) {
        if (typeof perms.has === "function") {
          return perms.has("ViewChannel") || perms.has(VIEW_CHANNEL_BIT)
            ? "public"
            : "staff";
        }
        const bits = toBigIntBits(perms.bitfield);
        if (bits !== null) {
          return (bits & VIEW_CHANNEL_BIT) !== 0n ? "public" : "staff";
        }
      }
    } catch {
      return "staff";
    }
  }

  // Fallback to explicit @everyone permission overwrite check.
  const cache = channel.permissionOverwrites?.cache;
  const overwrite = cache?.get?.(everyoneId);
  if (overwrite) {
    const denyBits = toBigIntBits(overwrite.deny) ?? 0n;
    if ((denyBits & VIEW_CHANNEL_BIT) !== 0n) {
      return "staff";
    }
    const allowBits = toBigIntBits(overwrite.allow) ?? 0n;
    if ((allowBits & VIEW_CHANNEL_BIT) !== 0n) {
      return "public";
    }
  }

  // Fail closed when permission info is absent or ambiguous.
  return "staff";
}

function matchesChannel(
  channel: DiscordSourceChannelLike,
  matchers: readonly (string | ChannelMatcher)[],
): boolean {
  return matchers.some((matcher) => {
    if (typeof matcher === "function") {
      return matcher(channel);
    }
    return channel.id === matcher || channel.name === matcher;
  });
}

function extractMessagesArray(fetched: unknown): DiscordSourceMessageLike[] {
  if (!fetched) return [];
  if (Array.isArray(fetched)) {
    return fetched as DiscordSourceMessageLike[];
  }
  if (
    typeof fetched === "object" &&
    "values" in fetched &&
    typeof (fetched as { values: unknown }).values === "function"
  ) {
    return Array.from(
      (fetched as { values(): IterableIterator<DiscordSourceMessageLike> }).values(),
    );
  }
  return [];
}

function getRetryAfterMs(error: unknown): number | null {
  if (!error || typeof error !== "object") return null;
  const e = error as Record<string, unknown>;
  const status = e.status ?? e.httpStatus ?? e.code;
  const rawRetry =
    e.retryAfterMs ??
    e.retryAfter ??
    e.retry_after ??
    (typeof e.rawError === "object" && e.rawError !== null
      ? (e.rawError as Record<string, unknown>).retry_after
      : undefined);

  if (status === 429 || rawRetry !== undefined) {
    if (typeof rawRetry === "number" && Number.isFinite(rawRetry)) {
      // Discord rawError.retry_after is in seconds; retryAfterMs is in ms.
      return "retryAfterMs" in e ? rawRetry : rawRetry < 1000 ? rawRetry * 1000 : rawRetry;
    }
    return 1_000;
  }
  return null;
}

function buildJumpUrl(
  guildId: string | undefined,
  channelId: string,
  messageId: string,
): string | undefined {
  if (!guildId) return undefined;
  return `https://discord.com/channels/${guildId}/${channelId}/${messageId}`;
}

export function discordChannels(
  client: DiscordSourceClientLike,
  options: DiscordChannelsOptions,
): IngestSource {
  const defaultId =
    options.id ??
    `discord:${options.channels
      .map((c) => (typeof c === "string" ? c : "fn"))
      .join(",")}`;
  const visibilitySetting = options.visibility ?? "auto";
  const priority = options.priority;
  const maxMessages = Math.max(
    1,
    Math.floor(options.backfill?.maxMessages ?? DEFAULT_MAX_MESSAGES),
  );
  const maxAgeDays = Math.max(
    1,
    options.backfill?.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS,
  );
  const includeThreads = options.includeThreads ?? true;

  let loggedMissingIntent = false;
  const lastVisibilityByChannel = new Map<string, string>();

  function checkIntentOnce(ctx: SourceContext): boolean {
    if (hasMessageContentIntent(client)) {
      return true;
    }
    if (!loggedMissingIntent) {
      loggedMissingIntent = true;
      ctx.log.error(
        `source=${defaultId} is missing the MessageContent intent. Enable GatewayIntentBits.MessageContent (and GuildMessages) to index Discord channels. Staying idle.`,
      );
    }
    return false;
  }

  function isTargetChannel(
    channel: DiscordSourceChannelLike | null | undefined,
    guildId?: string | null,
  ): boolean {
    if (!channel) return false;
    const effectiveGuildId = guildId ?? channel.guildId ?? channel.guild?.id;
    if (options.guildId && effectiveGuildId !== options.guildId) {
      return false;
    }
    if (matchesChannel(channel, options.channels)) {
      return true;
    }
    if (
      includeThreads &&
      channel.parentId &&
      (typeof channel.isThread === "function" ? channel.isThread() : true)
    ) {
      const parent = channel.guild?.channels?.cache?.get?.(channel.parentId);
      if (parent && matchesChannel(parent, options.channels)) {
        return true;
      }
      if (options.channels.some((m) => m === channel.parentId)) {
        return true;
      }
    }
    return false;
  }

  function toUpsert(
    msg: DiscordSourceMessageLike,
    channel: DiscordSourceChannelLike,
  ): IngestUpsert | null {
    const text = extractMessageText(msg);
    const guildId = msg.guildId ?? channel.guildId ?? channel.guild?.id ?? undefined;
    const isThread =
      typeof channel.isThread === "function"
        ? channel.isThread()
        : Boolean(channel.parentId);
    const parentChannelId =
      isThread && channel.parentId ? channel.parentId : undefined;
    const visibility = resolveChannelVisibility(channel, visibilitySetting);
    lastVisibilityByChannel.set(channel.id, visibility);
    const channelId = channel.id;
    const timestamp = msg.editedTimestamp ?? msg.createdTimestamp ?? Date.now();
    const url = msg.url ?? buildJumpUrl(guildId, channelId, msg.id);
    const isWebhook = Boolean(msg.webhookId);
    const isCrosspost = isCrosspostMessage(msg);

    return {
      op: "upsert",
      id: msg.id,
      text,
      metadata: {
        source: defaultId,
        visibility,
        timestamp,
        ...(priority !== undefined ? { priority } : {}),
        ...(guildId ? { guildId } : {}),
        channelId,
        ...(parentChannelId ? { parentChannelId } : {}),
        ...(channel.name ? { channelName: channel.name } : {}),
        ...(isThread ? { threadId: channelId } : {}),
        ...(isPrivateThread(channel) ? { isPrivateThread: true } : {}),
        ...(msg.author?.id ? { authorId: msg.author.id } : {}),
        ...(msg.author?.globalName ?? msg.author?.username
          ? { authorName: msg.author?.globalName ?? msg.author?.username }
          : {}),
        authorIsBot: Boolean(msg.author?.bot),
        ...(isWebhook ? { authorIsWebhook: true } : {}),
        ...(isCrosspost ? { isCrosspost: true } : {}),
        ...(url ? { url } : {}),
      },
    };
  }

  function findChannelById(id: string): DiscordSourceChannelLike | undefined {
    const guildsCache = client.guilds?.cache;
    if (!guildsCache) return undefined;
    for (const guild of guildsCache.values()) {
      const found = guild.channels?.cache?.get?.(id);
      if (found) return found;
    }
    return undefined;
  }

  async function rerouteChannelAndChildren(
    ctx: SourceContext,
    channel: DiscordSourceChannelLike,
    nextVis: string,
  ): Promise<void> {
    await ctx.reroute?.({ channelId: channel.id }, { visibility: nextVis });
    await ctx.reroute?.({ parentChannelId: channel.id }, (doc) => {
      // Never promote a private thread when its parent becomes public.
      if (doc.metadata?.isPrivateThread === true) {
        return { visibility: "staff" };
      }
      // When a parent becomes staff-only, all of its child threads must be staff-only.
      if (nextVis === "staff") {
        return { visibility: "staff" };
      }
      const threadId =
        typeof doc.metadata?.threadId === "string"
          ? doc.metadata.threadId
          : undefined;
      if (!threadId) return null;
      const threadCh = findChannelById(threadId);
      if (!threadCh) {
        // Unknown/uncached thread: fail closed on promotion.
        return null;
      }
      if (isPrivateThread(threadCh)) {
        return { visibility: "staff" };
      }
      return { visibility: resolveChannelVisibility(threadCh, visibilitySetting) };
    });
  }

  function collectTargetChannels(): DiscordSourceChannelLike[] {
    const guildsCache = client.guilds?.cache;
    if (!guildsCache) return [];
    const results: DiscordSourceChannelLike[] = [];
    for (const guild of guildsCache.values()) {
      if (options.guildId && guild.id !== options.guildId) continue;
      const chCache = guild.channels?.cache;
      if (!chCache) continue;
      for (const ch of chCache.values()) {
        if (!ch.messages?.fetch) continue;
        if (matchesChannel(ch, options.channels)) {
          results.push(ch);
        }
      }
    }
    return results;
  }

  async function fetchPageWithBackoff(
    ctx: SourceContext,
    channel: DiscordSourceChannelLike,
    cursorOpts: { before?: string; after?: string },
  ): Promise<DiscordSourceMessageLike[]> {
    const maxRetries = 5;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      if (ctx.signal.aborted) return [];
      try {
        const fetched = await channel.messages!.fetch({
          limit: PAGE_SIZE,
          ...(cursorOpts.before ? { before: cursorOpts.before } : {}),
          ...(cursorOpts.after ? { after: cursorOpts.after } : {}),
        });
        return extractMessagesArray(fetched);
      } catch (error) {
        const retryMs = getRetryAfterMs(error);
        if (retryMs !== null && attempt < maxRetries) {
          await ctx.backoff(retryMs);
          continue;
        }
        throw error;
      }
    }
    return [];
  }

  function isNewerSnowflake(a: string, b: string): boolean {
    try {
      return BigInt(a) > BigInt(b);
    } catch {
      return a > b;
    }
  }

  return {
    id: defaultId,

    async *backfill(
      ctx: SourceContext,
      cursor: string | null,
    ): AsyncIterable<IngestPage> {
      if (!checkIntentOnce(ctx)) {
        return;
      }

      const channels = collectTargetChannels();
      if (includeThreads) {
        for (const ch of [...channels]) {
          if (typeof ch.threads?.fetchActive === "function") {
            try {
              const active = await ch.threads.fetchActive();
              if (active?.threads) {
                for (const th of active.threads.values()) {
                  if (th.messages?.fetch) {
                    channels.push(th);
                  }
                }
              }
            } catch {
              // Best-effort active thread discovery
            }
          }
        }
      }

      let startIdx = 0;
      let startBefore: string | undefined;
      if (cursor) {
        try {
          const parsed = JSON.parse(cursor) as {
            channelId?: string;
            before?: string;
          };
          const idx = channels.findIndex((c) => c.id === parsed.channelId);
          if (idx >= 0) {
            startIdx = idx;
            startBefore = parsed.before;
          }
        } catch {
          // ignore malformed cursor
        }
      }

      const cutoffMs = Date.now() - maxAgeDays * 86_400_000;
      let totalFetched = 0;

      // Always reconcile stored visibility & run offline catch-up for EVERY selected channel
      // (including channels before the saved historical pagination cursor).
      for (let i = 0; i < channels.length; i++) {
        if (ctx.signal.aborted) break;
        const channel = channels[i];
        const currentVis = resolveChannelVisibility(channel, visibilitySetting);
        const persistedVis = await ctx.getMeta?.(`vis:${channel.id}`);
        if (persistedVis !== currentVis && visibilitySetting === "auto") {
          try {
            await rerouteChannelAndChildren(ctx, channel, currentVis);
            await ctx.setMeta?.(`vis:${channel.id}`, currentVis);
            lastVisibilityByChannel.set(channel.id, currentVis);
          } catch {
            // Keep persistedVis stale so the next restart/update retries reconciliation.
          }
        } else {
          lastVisibilityByChannel.set(channel.id, currentVis);
          if (persistedVis === null) {
            await ctx.setMeta?.(`vis:${channel.id}`, currentVis);
          }
        }

        const savedLastSeen = await ctx.getMeta?.(`last_seen:${channel.id}`);
        if (savedLastSeen && totalFetched < maxMessages) {
          let after = savedLastSeen;
          let newestSeen = savedLastSeen;
          while (!ctx.signal.aborted && totalFetched < maxMessages) {
            const missed = await fetchPageWithBackoff(ctx, channel, { after });
            if (missed.length === 0) break;
            const orderedAsc = [...missed].sort(
              (a, b) => (a.createdTimestamp ?? 0) - (b.createdTimestamp ?? 0),
            );
            const catchupEvents: IngestEvent[] = [];
            for (const msg of orderedAsc) {
              if (totalFetched >= maxMessages) break;
              const upsert = toUpsert(msg, channel);
              if (upsert) catchupEvents.push(upsert);
              if (isNewerSnowflake(msg.id, newestSeen)) newestSeen = msg.id;
              totalFetched++;
            }
            if (catchupEvents.length > 0) {
              // Yield catch-up without overwriting the historical pagination cursor.
              yield {
                events: catchupEvents,
                cursor: cursor ?? "",
              };
              await ctx.setMeta?.(`last_seen:${channel.id}`, newestSeen);
            }
            const lastProcessed = catchupEvents[catchupEvents.length - 1]?.id;
            after = lastProcessed ?? after;
            if (missed.length < PAGE_SIZE || catchupEvents.length < missed.length) break;
          }
        }
      }

      // Historical pagination resumes at `startIdx` / `startBefore`.
      for (let i = startIdx; i < channels.length; i++) {
        if (ctx.signal.aborted || totalFetched >= maxMessages) break;
        const channel = channels[i];
        const backfillDone = (await ctx.getMeta?.(`backfill_done:${channel.id}`)) === "1";
        if (backfillDone) {
          continue;
        }

        const savedLastSeen = await ctx.getMeta?.(`last_seen:${channel.id}`);
        let before = i === startIdx ? startBefore : undefined;
        let newestInChannel = savedLastSeen ?? null;
        let reachedEnd = false;

        while (!ctx.signal.aborted && totalFetched < maxMessages) {
          const msgs = await fetchPageWithBackoff(ctx, channel, { before });
          if (msgs.length === 0) {
            reachedEnd = true;
            break;
          }

          // Sort newest -> oldest for deterministic cursor advancement.
          const ordered = [...msgs].sort(
            (a, b) => (b.createdTimestamp ?? 0) - (a.createdTimestamp ?? 0),
          );
          const events: IngestEvent[] = [];
          let hitCutoff = false;
          let lastProcessedId: string | undefined;

          for (const msg of ordered) {
            if (totalFetched >= maxMessages) break;
            const ts = msg.createdTimestamp ?? Date.now();
            if (ts < cutoffMs) {
              hitCutoff = true;
              break;
            }
            const upsert = toUpsert(msg, channel);
            if (upsert) {
              events.push(upsert);
            }
            lastProcessedId = msg.id;
            if (!newestInChannel || isNewerSnowflake(msg.id, newestInChannel)) {
              newestInChannel = msg.id;
            }
            totalFetched++;
          }

          // Advance cursor strictly past the last PROCESSED message (not oldest fetched if maxMessages stopped mid-page).
          if (lastProcessedId) {
            before = lastProcessedId;
          }
          const nextCursor = JSON.stringify({
            channelId: channel.id,
            before,
          });

          if (events.length > 0) {
            yield { events, cursor: nextCursor };
            if (newestInChannel) {
              await ctx.setMeta?.(`last_seen:${channel.id}`, newestInChannel);
            }
          }
          const stoppedEarly = totalFetched >= maxMessages && !hitCutoff && events.length < ordered.length;
          if (hitCutoff || (!stoppedEarly && msgs.length < PAGE_SIZE) || !before) {
            reachedEnd = true;
            break;
          }
        }
        if (reachedEnd && !ctx.signal.aborted) {
          await ctx.setMeta?.(`backfill_done:${channel.id}`, "1");
        }
      }
    },

    watch(
      ctx: SourceContext,
      emit: (event: IngestEvent, onCommit?: () => Promise<void> | void) => void,
    ): () => void {
      if (!checkIntentOnce(ctx)) {
        return () => {};
      }

      const onMessageCreate = (msg: DiscordSourceMessageLike) => {
        const ch = msg.channel;
        if (!isTargetChannel(ch, msg.guildId)) return;
        const upsert = toUpsert(msg, ch!);
        if (upsert) {
          const chId = ch!.id;
          const msgId = msg.id;
          // Persist last_seen ONLY after the engine acknowledges the durable write.
          emit(upsert, async () => {
            const current = await ctx.getMeta?.(`last_seen:${chId}`);
            if (!current || isNewerSnowflake(msgId, current)) {
              await ctx.setMeta?.(`last_seen:${chId}`, msgId);
            }
          });
        }
      };

      const onMessageUpdate = (
        _oldMsg: DiscordSourceMessageLike,
        newMsg: DiscordSourceMessageLike,
      ) => {
        const ch = newMsg.channel;
        if (!isTargetChannel(ch, newMsg.guildId)) return;
        const upsert = toUpsert(newMsg, ch!);
        if (upsert) emit(upsert);
      };

      const onMessageDelete = (msg: DiscordSourceMessageLike) => {
        const ch = msg.channel;
        if (ch && !isTargetChannel(ch, msg.guildId)) return;
        emit({
          op: "delete",
          id: msg.id,
          metadata: {
            source: defaultId,
            ...(msg.guildId ? { guildId: msg.guildId } : {}),
            ...(msg.channelId ?? ch?.id ? { channelId: msg.channelId ?? ch?.id } : {}),
          },
        });
      };

      const onMessageDeleteBulk = (
        messages:
          | { values(): IterableIterator<DiscordSourceMessageLike> }
          | readonly DiscordSourceMessageLike[],
        channel?: DiscordSourceChannelLike,
      ) => {
        if (channel && !isTargetChannel(channel, channel.guildId)) return;
        const list = extractMessagesArray(messages);
        for (const msg of list) {
          emit({
            op: "delete",
            id: msg.id,
            metadata: {
              source: defaultId,
              ...(msg.guildId ?? channel?.guildId
                ? { guildId: msg.guildId ?? channel?.guildId }
                : {}),
              ...(msg.channelId ?? channel?.id
                ? { channelId: msg.channelId ?? channel?.id }
                : {}),
            },
          });
        }
      };

      const onChannelDelete = (channel: DiscordSourceChannelLike) => {
        if (!isTargetChannel(channel, channel.guildId)) return;
        lastVisibilityByChannel.delete(channel.id);
        void ctx.removeWhere?.({ channelId: channel.id });
        void ctx.removeWhere?.({ parentChannelId: channel.id });
        void ctx.setMeta?.(`last_seen:${channel.id}`, null);
      };

      const onThreadDelete = (thread: DiscordSourceChannelLike) => {
        if (!isTargetChannel(thread, thread.guildId)) return;
        lastVisibilityByChannel.delete(thread.id);
        void ctx.removeWhere?.({ threadId: thread.id });
        void ctx.setMeta?.(`last_seen:${thread.id}`, null);
      };

      const onChannelUpdate = (
        oldChannel: DiscordSourceChannelLike,
        newChannel: DiscordSourceChannelLike,
      ) => {
        if (!isTargetChannel(newChannel, newChannel.guildId)) return;
        if (visibilitySetting !== "auto") return;
        const prevVis =
          lastVisibilityByChannel.get(newChannel.id) ??
          resolveChannelVisibility(oldChannel, visibilitySetting);
        const nextVis = resolveChannelVisibility(newChannel, visibilitySetting);
        if (prevVis !== nextVis) {
          void rerouteChannelAndChildren(ctx, newChannel, nextVis)
            .then(async () => {
              lastVisibilityByChannel.set(newChannel.id, nextVis);
              await ctx.setMeta?.(`vis:${newChannel.id}`, nextVis);
            })
            .catch(() => {
              // Do NOT advance cached/persisted visibility if reroute failed; next restart/update retries.
            });
        }
      };

      client.on("messageCreate", onMessageCreate);
      client.on("messageUpdate", onMessageUpdate);
      client.on("messageDelete", onMessageDelete);
      client.on("messageDeleteBulk", onMessageDeleteBulk);
      client.on("channelDelete", onChannelDelete);
      client.on("threadDelete", onThreadDelete);
      client.on("channelUpdate", onChannelUpdate);

      const unbind = (event: string, listener: (...args: any[]) => unknown) => {
        if (typeof client.off === "function") {
          client.off(event, listener);
        } else if (typeof client.removeListener === "function") {
          client.removeListener(event, listener);
        }
      };

      return () => {
        unbind("messageCreate", onMessageCreate);
        unbind("messageUpdate", onMessageUpdate);
        unbind("messageDelete", onMessageDelete);
        unbind("messageDeleteBulk", onMessageDeleteBulk);
        unbind("channelDelete", onChannelDelete);
        unbind("threadDelete", onThreadDelete);
        unbind("channelUpdate", onChannelUpdate);
      };
    },
  };
}
