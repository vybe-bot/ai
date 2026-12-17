import { Client, GatewayIntentBits } from "discord.js";
import { sqliteStore } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { discord } from "@vybebot/ai/discord";
import { recipes } from "@vybebot/ai/recipes";

const store = sqliteStore();

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

// Option 1: Ready-made recipe (e.g. AI Channel or Server Helper)
const channelBot = recipes.aiChannel({ store });
channelBot.register(client);

const helperBot = recipes.serverHelper({ store });
helperBot.register(client);

// Option 2: Custom assistant attached directly via discord.attach
const customAssistant = createAssistant({
  persona: "You are a concise, friendly Discord helper.",
  model: { tier: "smart", fallback: ["fast"] },
  store,
  memory: { scope: "channel", window: 30, profile: true },
  guards: ["promptInjection", "scrubSystemPrompt"],
  limits: { perMinute: 6, perUserDaily: 50 },
});

discord.attach(client, customAssistant, {
  reply: "mention",
  slash: { name: "ask" },
});

export { channelBot, customAssistant, helperBot, client };
