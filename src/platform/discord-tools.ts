import { defineTool } from "../schema.js";
import type { AIExecutableToolDefinition } from "../types.js";

export type DiscordToolCategory =
  | "channels"
  | "roles"
  | "members"
  | "messages"
  | "info";

export interface DiscordCollectionLike<K, V> {
  values(): IterableIterator<V>;
  get?(key: K): V | undefined;
  readonly size?: number;
}

export type DiscordPermissionsLike =
  | bigint
  | {
      has?(permission: string | bigint): boolean;
      readonly bitfield?: bigint;
    };

export interface DiscordRoleLike {
  readonly id: string;
  readonly name: string;
  readonly position?: number;
  readonly color?: number;
  readonly hoist?: boolean;
  readonly mentionable?: boolean;
  readonly managed?: boolean;
  readonly members?: { readonly size?: number };
}

export interface DiscordUserLike {
  readonly id?: string;
  readonly username?: string;
  readonly globalName?: string | null;
  readonly bot?: boolean;
}

export interface DiscordMemberLike {
  readonly id: string;
  readonly displayName?: string;
  readonly nickname?: string | null;
  readonly joinedAt?: Date | null;
  readonly user?: DiscordUserLike;
  readonly roles?: {
    readonly cache?: DiscordCollectionLike<string, DiscordRoleLike>;
  };
  readonly permissions?: DiscordPermissionsLike;
}

export interface DiscordMessageLike {
  readonly id: string;
  readonly content?: string;
  readonly createdAt?: Date;
  readonly createdTimestamp?: number;
  readonly author?: DiscordUserLike | null;
  readonly member?: { readonly displayName?: string } | null;
}

export interface DiscordChannelLike {
  readonly id: string;
  readonly name: string;
  readonly type?: number | string;
  readonly topic?: string | null;
  readonly parentId?: string | null;
  readonly parent?: { readonly name?: string } | null;
  readonly position?: number;
  permissionsFor?(member: DiscordMemberLike): DiscordPermissionsLike | null | undefined;
  isTextBased?(): boolean;
  readonly messages?: {
    fetch(options?: { readonly limit?: number }): Promise<
      DiscordCollectionLike<string, DiscordMessageLike> | readonly DiscordMessageLike[]
    >;
  };
}

export interface DiscordGuildLike {
  readonly id: string;
  readonly name: string;
  readonly description?: string | null;
  readonly memberCount?: number;
  readonly ownerId?: string;
  readonly channels?: {
    readonly cache?: DiscordCollectionLike<string, DiscordChannelLike>;
  };
  readonly roles?: {
    readonly cache?: DiscordCollectionLike<string, DiscordRoleLike>;
  };
  readonly members?: {
    readonly cache?: DiscordCollectionLike<string, DiscordMemberLike>;
    fetch?(
      idOrOptions:
        | string
        | { readonly user?: string; readonly query?: string; readonly limit?: number },
    ): Promise<
      | DiscordMemberLike
      | DiscordCollectionLike<string, DiscordMemberLike>
      | null
      | undefined
    >;
  };
}

export interface DiscordToolsOptions {
  readonly allow?: readonly DiscordToolCategory[];
  readonly member?: DiscordMemberLike;
}

export interface DiscordSnapshotOptions {
  readonly member?: DiscordMemberLike;
  readonly maxChannels?: number;
  readonly maxRoles?: number;
}

const DEFAULT_ALLOW: readonly DiscordToolCategory[] = [
  "channels",
  "roles",
  "members",
  "messages",
  "info",
];

const VIEW_CHANNEL_BIT = 1n << 10n;
const READ_MESSAGE_HISTORY_BIT = 1n << 16n;
const ADMINISTRATOR_BIT = 1n << 3n;

const CHANNEL_TYPE_NAMES: Readonly<Record<number, string>> = {
  0: "text",
  2: "voice",
  4: "category",
  5: "announcement",
  10: "announcement_thread",
  11: "public_thread",
  12: "private_thread",
  13: "stage",
  14: "directory",
  15: "forum",
  16: "media",
};

function formatChannelType(type: number | string | undefined): string {
  if (typeof type === "string") return type;
  if (typeof type === "number") return CHANNEL_TYPE_NAMES[type] ?? String(type);
  return "unknown";
}

function toArray<K, V>(
  collection: DiscordCollectionLike<K, V> | readonly V[] | undefined,
): V[] {
  if (!collection) return [];
  if (Array.isArray(collection)) return [...collection];
  return Array.from((collection as DiscordCollectionLike<K, V>).values());
}

function canViewChannel(
  channel: DiscordChannelLike,
  member: DiscordMemberLike | undefined,
): boolean {
  if (!member || typeof channel.permissionsFor !== "function") {
    return true;
  }
  const perms = channel.permissionsFor(member);
  if (perms === null || perms === undefined) {
    return false;
  }
  if (typeof perms === "bigint") {
    return (perms & (VIEW_CHANNEL_BIT | ADMINISTRATOR_BIT)) !== 0n;
  }
  if (typeof perms.has === "function") {
    return perms.has("ViewChannel");
  }
  if (typeof perms.bitfield === "bigint") {
    return (perms.bitfield & (VIEW_CHANNEL_BIT | ADMINISTRATOR_BIT)) !== 0n;
  }
  return false;
}

function canReadMessages(
  channel: DiscordChannelLike,
  member: DiscordMemberLike | undefined,
): boolean {
  if (!member) {
    return true;
  }
  if (typeof channel.permissionsFor !== "function") {
    return false;
  }
  const perms = channel.permissionsFor(member);
  if (perms === null || perms === undefined) {
    return false;
  }
  const required = VIEW_CHANNEL_BIT | READ_MESSAGE_HISTORY_BIT;
  if (typeof perms === "bigint") {
    return (perms & ADMINISTRATOR_BIT) !== 0n || (perms & required) === required;
  }
  if (typeof perms.has === "function") {
    return perms.has("ViewChannel") && perms.has("ReadMessageHistory");
  }
  if (typeof perms.bitfield === "bigint") {
    return (
      (perms.bitfield & ADMINISTRATOR_BIT) !== 0n ||
      (perms.bitfield & required) === required
    );
  }
  return false;
}

function serializeMember(member: DiscordMemberLike) {
  const roles = toArray(member.roles?.cache)
    .filter((r) => r.name !== "@everyone")
    .map((r) => ({ id: r.id, name: r.name }));
  return {
    id: member.id,
    displayName:
      member.displayName ??
      member.nickname ??
      member.user?.globalName ??
      member.user?.username ??
      member.id,
    username: member.user?.username ?? null,
    nickname: member.nickname ?? null,
    bot: member.user?.bot ?? false,
    joinedAt: member.joinedAt ? member.joinedAt.toISOString() : null,
    roles,
  };
}

export function discordTools(
  guild: DiscordGuildLike,
  options: DiscordToolsOptions = {},
): Record<string, AIExecutableToolDefinition<any, any>> {
  const allowed = new Set<DiscordToolCategory>(options.allow ?? DEFAULT_ALLOW);
  const member = options.member;
  const tools: Record<string, AIExecutableToolDefinition<any, any>> = {};

  if (allowed.has("channels")) {
    tools.list_channels = defineTool({
      description: "List channels in the Discord server visible to the caller.",
      schema: {
        type: "object",
        properties: {
          type: {
            type: "string",
            description: "Optional channel type filter (e.g. text, voice, forum).",
          },
        },
        additionalProperties: false,
      },
      execute: async (args: { type?: string }) => {
        const channels = toArray(guild.channels?.cache)
          .filter((ch) => canViewChannel(ch, member))
          .map((ch) => ({
            id: ch.id,
            name: ch.name,
            type: formatChannelType(ch.type),
            topic: ch.topic ?? null,
            parentId: ch.parentId ?? null,
            position: ch.position ?? 0,
          }))
          .filter((ch) => !args.type || ch.type === args.type)
          .sort((a, b) => a.position - b.position);

        return { channels };
      },
    });
  }

  if (allowed.has("roles")) {
    tools.list_roles = defineTool({
      description: "List roles in the Discord server ordered by position.",
      schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async () => {
        const roles = toArray(guild.roles?.cache)
          .map((r) => ({
            id: r.id,
            name: r.name,
            position: r.position ?? 0,
            color: r.color ?? 0,
            hoist: r.hoist ?? false,
            mentionable: r.mentionable ?? false,
            managed: r.managed ?? false,
          }))
          .sort((a, b) => b.position - a.position);

        return { roles };
      },
    });
  }

  if (allowed.has("members")) {
    tools.get_member = defineTool({
      description: "Look up a Discord server member by userId or name query.",
      schema: {
        type: "object",
        properties: {
          userId: { type: "string", description: "Discord user ID to fetch." },
          query: {
            type: "string",
            description: "Username or display name substring to search for.",
          },
        },
        additionalProperties: false,
      },
      execute: async (args: { userId?: string; query?: string }) => {
        if (args.userId) {
          let found = guild.members?.cache?.get?.(args.userId);
          if (!found && guild.members?.fetch) {
            try {
              const fetched = await guild.members.fetch(args.userId);
              if (fetched && "id" in fetched) {
                found = fetched as DiscordMemberLike;
              }
            } catch {
              found = undefined;
            }
          }
          return found ? { found: true, member: serializeMember(found) } : { found: false, member: null };
        }

        const q = args.query?.trim().toLowerCase();
        if (!q) {
          return { found: false, member: null, error: "Provide userId or query." };
        }

        const cached = toArray(guild.members?.cache).find((m) => {
          const candidates = [
            m.displayName,
            m.nickname,
            m.user?.username,
            m.user?.globalName,
          ];
          return candidates.some((c) => c && c.toLowerCase().includes(q));
        });
        if (cached) {
          return { found: true, member: serializeMember(cached) };
        }

        if (guild.members?.fetch) {
          try {
            const fetched = await guild.members.fetch({ query: args.query, limit: 5 });
            if (fetched && "id" in fetched) {
              return { found: true, member: serializeMember(fetched as DiscordMemberLike) };
            }
            const first = toArray(fetched as DiscordCollectionLike<string, DiscordMemberLike> | undefined)[0];
            if (first) {
              return { found: true, member: serializeMember(first) };
            }
          } catch {
            // Fall through to not found.
          }
        }

        return { found: false, member: null };
      },
    });
  }

  if (allowed.has("messages")) {
    tools.recent_messages = defineTool({
      description: "Fetch recent messages from a visible Discord channel (up to 50).",
      schema: {
        type: "object",
        properties: {
          channelId: { type: "string", description: "Discord channel ID." },
          limit: {
            type: "number",
            description: "Number of recent messages to fetch (1-50, default 20).",
          },
        },
        required: ["channelId"],
        additionalProperties: false,
      },
      execute: async (args) => {
        const { channelId, limit: rawLimit } = args as {
          channelId: string;
          limit?: number;
        };
        const limit = Math.min(50, Math.max(1, Math.floor(rawLimit ?? 20)));
        const channel = guild.channels?.cache?.get?.(channelId);
        if (!channel) {
          return {
            channelId,
            messages: [],
            error: "Channel not found.",
          };
        }
        if (!canReadMessages(channel, member)) {
          return {
            channelId,
            messages: [],
            error: "Access denied for this channel.",
          };
        }
        if (!channel.messages?.fetch) {
          return {
            channelId,
            messages: [],
            error: "Channel does not support reading messages.",
          };
        }

        const fetched = await channel.messages.fetch({ limit });
        const messages = toArray(fetched).map((m) => ({
          id: m.id,
          authorId: m.author?.id ?? null,
          authorName:
            m.member?.displayName ??
            m.author?.globalName ??
            m.author?.username ??
            null,
          content: m.content ?? "",
          createdAt: m.createdAt
            ? m.createdAt.toISOString()
            : m.createdTimestamp !== undefined
              ? new Date(m.createdTimestamp).toISOString()
              : null,
        }));

        return { channelId, messages };
      },
    });
  }

  if (allowed.has("info")) {
    tools.server_info = defineTool({
      description: "Get summary metadata about the Discord server.",
      schema: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      execute: async () => {
        const channels = toArray(guild.channels?.cache).filter((ch) =>
          canViewChannel(ch, member),
        );
        const roles = toArray(guild.roles?.cache);
        return {
          id: guild.id,
          name: guild.name,
          description: guild.description ?? null,
          memberCount: guild.memberCount ?? null,
          ownerId: guild.ownerId ?? null,
          channelCount: channels.length,
          roleCount: roles.length,
        };
      },
    });
  }

  return tools;
}

export function discordSnapshot(
  guild: DiscordGuildLike,
  options: DiscordSnapshotOptions = {},
): string {
  const maxChannels = options.maxChannels ?? 25;
  const maxRoles = options.maxRoles ?? 20;

  const visibleChannels = toArray(guild.channels?.cache)
    .filter((ch) => canViewChannel(ch, options.member))
    .sort((a, b) => (a.position ?? 0) - (b.position ?? 0));

  const roles = toArray(guild.roles?.cache)
    .filter((r) => r.name !== "@everyone")
    .sort((a, b) => (b.position ?? 0) - (a.position ?? 0));

  const lines: string[] = [
    `Server: ${guild.name} (${guild.id})${
      guild.memberCount !== undefined ? ` | Members: ${guild.memberCount}` : ""
    }`,
  ];

  if (guild.description) {
    lines.push(`Description: ${guild.description}`);
  }

  const channelSample = visibleChannels
    .slice(0, maxChannels)
    .map((ch) => `#${ch.name} (${ch.id}, ${formatChannelType(ch.type)})`)
    .join(", ");
  lines.push(
    `Channels (${visibleChannels.length}): ${channelSample || "none"}${
      visibleChannels.length > maxChannels ? ", ..." : ""
    }`,
  );

  const roleSample = roles
    .slice(0, maxRoles)
    .map((r) => `@${r.name}`)
    .join(", ");
  lines.push(
    `Roles (${roles.length}): ${roleSample || "none"}${
      roles.length > maxRoles ? ", ..." : ""
    }`,
  );

  return lines.join("\n");
}
