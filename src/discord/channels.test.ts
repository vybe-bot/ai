import { describe, expect, it, vi } from "vitest";
import { createIngestor } from "../ingest/index.js";
import { memoryStore } from "../store/memory-store.js";
import {
  discordChannels,
  resolveChannelVisibility,
  type DiscordSourceChannelLike,
  type DiscordSourceClientLike,
} from "./channels.js";

function makeFakeClient(opts: {
  intents?: unknown;
  channels: DiscordSourceChannelLike[];
}) {
  const listeners = new Map<string, Array<(...args: any[]) => unknown>>();
  const guild = {
    id: "g1",
    roles: { everyone: { id: "g1" } },
    channels: {
      cache: {
        values: () => opts.channels.values(),
        get: (id: string) => opts.channels.find((c) => c.id === id),
      },
    },
  };
  for (const ch of opts.channels) {
    (ch as { guild?: unknown }).guild = guild;
  }
  const client: DiscordSourceClientLike = {
    options: { intents: opts.intents },
    guilds: {
      cache: {
        values: () => [guild].values(),
        get: (id) => (id === "g1" ? guild : undefined),
      },
    },
    on(event, fn) {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
    },
    off(event, fn) {
      const list = listeners.get(event) ?? [];
      listeners.set(
        event,
        list.filter((l) => l !== fn),
      );
    },
  };
  return {
    client,
    emit(event: string, ...args: unknown[]) {
      for (const fn of listeners.get(event) ?? []) {
        fn(...args);
      }
    },
  };
}

describe("discordChannels source", () => {
  it("logs one clear error and stays idle when MessageContent intent is missing", async () => {
    const errorLog = vi.fn();
    const { client } = makeFakeClient({
      intents: 1 << 9, // GuildMessages only, missing MessageContent (1 << 15)
      channels: [
        {
          id: "c1",
          name: "faq",
          guildId: "g1",
          messages: {
            fetch: vi.fn(async () => []),
          },
        },
      ],
    });

    const store = memoryStore();
    const ingestor = createIngestor({
      store,
      sources: [discordChannels(client, { channels: ["faq"] })],
      logger: { info: () => {}, warn: () => {}, error: errorLog },
      knowledge: { embeddings: false },
    });

    await ingestor.start();
    await new Promise((r) => setTimeout(r, 30));
    await ingestor.stop();

    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0][0]).toMatch(/MessageContent/i);
  });

  it("handles 429 rate limits via ctx.backoff and classifies auto visibility safely", async () => {
    let attempts = 0;
    const publicCh: DiscordSourceChannelLike = {
      id: "pub",
      name: "announcements",
      guildId: "g1",
      permissionsFor: () => ({ has: (p) => p === "ViewChannel" }),
      messages: {
        fetch: vi.fn(async () => {
          attempts++;
          if (attempts === 1) {
            throw { status: 429, retryAfterMs: 5 };
          }
          return [
            {
              id: "m1",
              content: "Welcome to our server announcements!",
              createdTimestamp: Date.now(),
              guildId: "g1",
              channelId: "pub",
              author: { id: "u1", username: "Admin", bot: false },
            },
          ];
        }),
      },
    };
    const staffCh: DiscordSourceChannelLike = {
      id: "stf",
      name: "staff-chat",
      guildId: "g1",
      permissionsFor: () => ({ has: () => false }),
      messages: {
        fetch: vi.fn(async () => [
          {
            id: "m2",
            content: "Internal staff escalation procedure",
            createdTimestamp: Date.now(),
            guildId: "g1",
            channelId: "stf",
            author: { id: "u1", username: "Mod", bot: false },
          },
        ]),
      },
    };

    const { client, emit } = makeFakeClient({
      intents: (1 << 9) | (1 << 15),
      channels: [publicCh, staffCh],
    });

    expect(resolveChannelVisibility(publicCh, "auto")).toBe("public");
    expect(resolveChannelVisibility(staffCh, "auto")).toBe("staff");

    const store = memoryStore();
    const ingestor = createIngestor({
      store,
      sources: [
        discordChannels(client, { channels: ["announcements", "staff-chat"] }),
      ],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });

    await ingestor.start();
    await new Promise((r) => setTimeout(r, 80));

    expect(attempts).toBe(2);
    expect(await ingestor.knowledge("g1:public").count()).toBe(1);
    expect(await ingestor.knowledge("g1:staff").count()).toBe(1);

    // Flip public channel to private -> document moves from public to staff.
    const privateVersion: DiscordSourceChannelLike = {
      ...publicCh,
      permissionsFor: () => ({ has: () => false }),
    };
    emit("channelUpdate", publicCh, privateVersion);
    await new Promise((r) => setTimeout(r, 80));

    expect(await ingestor.knowledge("g1:public").count()).toBe(0);
    expect(await ingestor.knowledge("g1:staff").count()).toBe(2);

    // channelDelete removes documents for that channel.
    emit("channelDelete", privateVersion);
    await new Promise((r) => setTimeout(r, 50));
    expect(await ingestor.knowledge("g1:staff").count()).toBe(1);

    await ingestor.stop();
  });

  it("always classifies private threads (type 12) as staff, fails closed on missing perms, and re-routes/deletes threads with parent", async () => {
    const parentPub: DiscordSourceChannelLike = {
      id: "parent-1",
      name: "support",
      guildId: "g1",
      permissionsFor: () => ({ has: (p) => p === "ViewChannel" }),
      messages: { fetch: vi.fn(async () => []) },
    };
    const privThread: DiscordSourceChannelLike = {
      id: "priv-th-1",
      type: 12,
      name: "private-ticket",
      guildId: "g1",
      parentId: "parent-1",
      isThread: () => true,
      permissionsFor: () => ({ has: (p) => p === "ViewChannel" }), // mirrors discord.js parent perm leak
      messages: { fetch: vi.fn(async () => []) },
    };
    const pubThread: DiscordSourceChannelLike = {
      id: "pub-th-1",
      type: 11,
      name: "public-thread",
      guildId: "g1",
      parentId: "parent-1",
      isThread: () => true,
      permissionsFor: () => ({ has: (p) => p === "ViewChannel" }),
      messages: { fetch: vi.fn(async () => []) },
    };
    const unknownPerms: DiscordSourceChannelLike = {
      id: "unk-1",
      name: "unknown",
      guildId: "g1",
    };

    expect(resolveChannelVisibility(privThread, "auto")).toBe("staff");
    expect(resolveChannelVisibility(pubThread, "auto")).toBe("public");
    expect(resolveChannelVisibility(unknownPerms, "auto")).toBe("staff");

    const { client, emit } = makeFakeClient({
      intents: (1 << 9) | (1 << 15),
      channels: [parentPub, privThread, pubThread],
    });
    const store = memoryStore();
    const ingestor = createIngestor({
      store,
      sources: [discordChannels(client, { channels: ["support"] })],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });
    await ingestor.start();

    emit("messageCreate", {
      id: "m-priv",
      content: "Secret ticket details",
      guildId: "g1",
      channel: privThread,
      author: { id: "u1", bot: false },
      createdTimestamp: Date.now(),
    });
    emit("messageCreate", {
      id: "m-pub-embed",
      content: "",
      embeds: [{ title: "Release 2.0", description: "Now live!", fields: [{ name: "Tag", value: "v2" }] }],
      webhookId: "wh-1",
      guildId: "g1",
      channel: pubThread,
      author: { id: "b1", bot: true },
      createdTimestamp: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 60));

    expect(await ingestor.knowledge("g1:staff").count()).toBe(1);
    expect(await ingestor.knowledge("g1:public").count()).toBe(1);
    const pubHits = await ingestor.knowledge("g1:public").search("Release", { topK: 1 });
    expect(pubHits[0].text).toContain("Now live!");
    expect(pubHits[0].text).toContain("Tag: v2");
    expect(pubHits[0].metadata?.parentChannelId).toBe("parent-1");
    expect(pubHits[0].metadata?.authorIsWebhook).toBe(true);

    // Flip parent channel public -> private: child thread doc re-routes to staff.
    const parentPriv: DiscordSourceChannelLike = {
      ...parentPub,
      permissionsFor: () => ({ has: () => false }),
    };
    emit("channelUpdate", parentPub, parentPriv);
    await new Promise((r) => setTimeout(r, 80));
    expect(await ingestor.knowledge("g1:public").count()).toBe(0);
    expect(await ingestor.knowledge("g1:staff").count()).toBe(2);

    // Flip parent back private -> public: private thread MUST stay in staff!
    emit("channelUpdate", parentPriv, parentPub);
    await new Promise((r) => setTimeout(r, 80));
    expect(await ingestor.knowledge("g1:public").count()).toBe(1);
    expect(await ingestor.knowledge("g1:staff").count()).toBe(1);

    // Flip parent back to private before delete.
    emit("channelUpdate", parentPub, parentPriv);
    await new Promise((r) => setTimeout(r, 80));
    expect(await ingestor.knowledge("g1:staff").count()).toBe(2);

    // Delete parent channel: both child thread docs are removed via parentChannelId.
    emit("channelDelete", parentPriv);
    await new Promise((r) => setTimeout(r, 80));
    expect(await ingestor.knowledge("g1:staff").count()).toBe(0);

    await ingestor.stop();
  });

  it("reconciles offline visibility changes even after backfill_done and catches up earlier channels before cursor", async () => {
    let chAPublic = true;
    let restart = false;
    const chA: DiscordSourceChannelLike = {
      id: "ch-a",
      name: "alpha",
      guildId: "g1",
      permissionsFor: () => ({ has: (p) => chAPublic && p === "ViewChannel" }),
      messages: {
        fetch: vi.fn(async (opts: { before?: string; after?: string }) => {
          if (!restart && !opts.after) {
            return [
              {
                id: "10",
                content: "Alpha initial public message",
                createdTimestamp: Date.now() - 5000,
                guildId: "g1",
                channelId: "ch-a",
                author: { id: "u1", bot: false },
              },
            ];
          }
          if (restart && opts.after === "10") {
            return [
              {
                id: "11",
                content: "Alpha message sent while offline",
                createdTimestamp: Date.now() - 1000,
                guildId: "g1",
                channelId: "ch-a",
                author: { id: "u1", bot: false },
              },
            ];
          }
          return [];
        }),
      },
    };
    const chB: DiscordSourceChannelLike = {
      id: "ch-b",
      name: "beta",
      guildId: "g1",
      permissionsFor: () => ({ has: (p) => p === "ViewChannel" }),
      messages: {
        fetch: vi.fn(async () =>
          !restart
            ? [
                {
                  id: "20",
                  content: "Beta initial public message",
                  createdTimestamp: Date.now() - 4000,
                  guildId: "g1",
                  channelId: "ch-b",
                  author: { id: "u1", bot: false },
                },
              ]
            : [],
        ),
      },
    };

    const { client } = makeFakeClient({
      intents: (1 << 9) | (1 << 15),
      channels: [chA, chB],
    });
    const store = memoryStore();

    const ing1 = createIngestor({
      store,
      sources: [discordChannels(client, { channels: ["alpha", "beta"] })],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });
    await ing1.start();
    await new Promise((r) => setTimeout(r, 80));
    await ing1.stop();
    expect(await ing1.knowledge("g1:public").count()).toBe(2);

    // While offline: alpha goes private AND receives a new message; saved cursor points to ch-b!
    chAPublic = false;
    restart = true;
    const ing2 = createIngestor({
      store,
      sources: [discordChannels(client, { channels: ["alpha", "beta"] })],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });
    await ing2.start();
    await new Promise((r) => setTimeout(r, 100));
    await ing2.stop();

    expect(await ing2.knowledge("g1:public").count()).toBe(1); // beta only
    expect(await ing2.knowledge("g1:staff").count()).toBe(2); // alpha initial (moved) + alpha offline
  });

  it("catches up missed messages on restart via after: lastSeenId", async () => {
    const fetchCalls: Array<{ before?: string; after?: string }> = [];
    let restart = false;
    const ch: DiscordSourceChannelLike = {
      id: "ann-1",
      name: "announcements",
      guildId: "g1",
      permissionsFor: () => ({ has: (p) => p === "ViewChannel" }),
      messages: {
        fetch: vi.fn(async (opts: { before?: string; after?: string }) => {
          fetchCalls.push({ before: opts.before, after: opts.after });
          if (!restart) {
            return [
              {
                id: "100",
                content: "First announcement before restart",
                createdTimestamp: Date.now() - 2_000,
                guildId: "g1",
                channelId: "ann-1",
                author: { id: "u1", bot: false },
              },
            ];
          }
          if (opts.after === "100") {
            return [
              {
                id: "101",
                content: "Missed announcement while bot was offline",
                createdTimestamp: Date.now() - 1_000,
                guildId: "g1",
                channelId: "ann-1",
                author: { id: "u1", bot: false },
              },
            ];
          }
          return [];
        }),
      },
    };
    const { client } = makeFakeClient({
      intents: (1 << 9) | (1 << 15),
      channels: [ch],
    });
    const store = memoryStore();

    const ing1 = createIngestor({
      store,
      sources: [discordChannels(client, { channels: ["announcements"] })],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });
    await ing1.start();
    await new Promise((r) => setTimeout(r, 60));
    await ing1.stop();
    expect(await ing1.knowledge("g1:public").count()).toBe(1);

    restart = true;
    const ing2 = createIngestor({
      store,
      sources: [discordChannels(client, { channels: ["announcements"] })],
      knowledge: { embeddings: false },
      batch: { maxEvents: 10, maxWaitMs: 5 },
    });
    await ing2.start();
    await new Promise((r) => setTimeout(r, 60));
    await ing2.stop();

    expect(fetchCalls.some((c) => c.after === "100")).toBe(true);
    expect(await ing2.knowledge("g1:public").count()).toBe(2);
  });
});
