import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const project = mkdtempSync(join(tmpdir(), "vybebot-ai-consumer-"));
const npmCli = process.env.npm_execpath;
if (!npmCli) throw new Error("Run the consumer test with npm run test:pack");

function run(args, cwd) {
  const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
  assert.equal(result.status, 0, result.error?.message);
}

try {
  const packed = spawnSync(
    process.execPath,
    [npmCli, "pack", "--pack-destination", project],
    {
      cwd: process.cwd(),
      stdio: "inherit",
    },
  );
  assert.equal(packed.status, 0, packed.error?.message);
  const filename = readdirSync(project).find((file) => file.endsWith(".tgz"));
  assert.ok(filename, "Expected npm pack to produce a .tgz archive");

  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  run(
    [npmCli, "install", "--omit=optional", "--no-audit", "--no-fund", "./" + filename],
    project,
  );

  // ESM consumer test with an in-process fake OpenAI-compatible gateway server.
  run(
    [
      "--input-type=module",
      "-e",
      `
      import assert from "node:assert/strict";
      import { createServer } from "node:http";
      import { mkdtempSync } from "node:fs";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import {
        ai,
        budget,
        createAI,
        createKnowledge,
        createMemory,
        defineTool,
        discordSnapshot,
        discordTools,
        getAIConfig,
        guards,
        isAIUnavailable,
        aiErrorMessage,
        AI_UNAVAILABLE_MESSAGE,
        AIConfigError,
        AIRequestError,
        memoryStore,
        sqliteStore,
        streamToMessage,
        telegramTools,
        typing,
      } from "@vybebot/ai";

      assert.equal(typeof guards.promptInjection, "function");
      assert.equal(typeof budget, "function");
      assert.equal(typeof discordTools, "function");
      assert.equal(typeof discordSnapshot, "function");
      assert.equal(typeof telegramTools, "function");
      assert.equal(typeof streamToMessage, "function");
      assert.equal(typeof typing, "function");
      assert.equal(ai.credits(), null);

      assert.equal(typeof memoryStore, "function");
      assert.equal(typeof sqliteStore, "function");
      const v2mem = createMemory({ store: memoryStore(), thread: "t1", user: "u1" });
      await v2mem.append([{ role: "user", content: "hi" }], { author: { id: "u1", name: "User" } });
      assert.equal((await v2mem.load()).length, 1);

      const kb = createKnowledge({ store: memoryStore(), namespace: "pack-kb", embeddings: false });
      await kb.add({ title: "Docs", text: "VybeBot supports Discord and Telegram bots." });
      const hits = await kb.search("Discord");
      assert.equal(hits.length, 1);

      assert.equal(typeof defineTool, "function");
      import { vybe, createVybeModels } from "@vybebot/ai/models";
      import { generateText, streamText, Output, ToolLoopAgent, wrapLanguageModel } from "@vybebot/ai/core";
      import { createAssistant } from "@vybebot/ai/assistant";
      import {
        createIngestor,
        dropBots,
        minLength,
        groupByThread,
        redactPII,
        summarizeTickets,
        tickets,
        webPage,
      } from "@vybebot/ai/ingest";
      import { discord, discordChannels } from "@vybebot/ai/discord";
      import { telegram } from "@vybebot/ai/telegram";
      import { recipes } from "@vybebot/ai/recipes";

      assert.equal(typeof createAssistant, "function");
      assert.equal(typeof createIngestor, "function");
      assert.equal(typeof dropBots, "function");
      assert.equal(typeof minLength, "function");
      assert.equal(typeof groupByThread, "function");
      assert.equal(typeof redactPII, "function");
      assert.equal(typeof summarizeTickets, "function");
      assert.equal(typeof tickets, "function");
      assert.equal(typeof webPage, "function");
      assert.equal(typeof discordChannels, "function");
      assert.equal(typeof discord.attach, "function");
      assert.equal(typeof discord.replyTo, "function");
      assert.equal(typeof telegram.attach, "function");
      assert.equal(typeof telegram.replyTo, "function");
      assert.equal(typeof recipes.aiChannel, "function");
      assert.equal(typeof recipes.ticketSupport, "function");
      assert.equal(typeof recipes.serverHelper, "function");
      assert.equal(typeof recipes.moderator, "function");
      assert.equal(typeof recipes.persona, "function");

      assert.equal(typeof vybe.model, "function");
      assert.equal(typeof createVybeModels, "function");
      assert.equal(typeof generateText, "function");
      assert.equal(typeof streamText, "function");
      assert.equal(typeof Output, "object");
      assert.equal(typeof ToolLoopAgent, "function");
      assert.equal(typeof wrapLanguageModel, "function");

      assert.match(AI_UNAVAILABLE_MESSAGE, /AI is unavailable right now/i);
      assert.equal(isAIUnavailable(new AIConfigError("missing")), false);
      assert.equal(isAIUnavailable(new AIRequestError("bad")), false);
      assert.match(aiErrorMessage(new AIConfigError("missing"), { audience: "owner" }), /not configured/i);
      assert.deepEqual(ai.split("hello world", "discord"), ["hello world"]);
      assert.equal(ai.cooldown.allow("u1", { perMinute: 2 }), true);

      const mem = ai.memory("packed-conv", {
        persistentDataDir: mkdtempSync(join(tmpdir(), "vybebot-ai-pack-mem-")),
        system: "Be concise.",
      });
      assert.equal(mem.with("hi").length, 2);
      mem.save("hello!");
      assert.equal(mem.messages().length, 2);
      mem.close();

      let seenIdempotencyKey = null;
      const server = createServer((req, res) => {
        seenIdempotencyKey = req.headers["idempotency-key"];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          id: "chatcmpl-pack",
          object: "chat.completion",
          created: 1700000000,
          model: "vybebot/fast",
          choices: [{ index: 0, message: { role: "assistant", content: "packed ok" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }));
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const { port } = server.address();
      try {
        const env = {
          VYBEBOT_AI_BASE_URL: "http://127.0.0.1:" + port + "/v1",
          VYBEBOT_AI_API_KEY: "vbai_pack_test",
        };
        const cfg = getAIConfig({ env });
        assert.equal(cfg.provider, "vybebot");
        assert.equal(cfg.model, "vybebot/fast");

        const client = createAI({ env });
        const reply = await client.text("ping");
        assert.equal(reply, "packed ok");
        assert.equal(typeof seenIdempotencyKey, "string");
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
      `,
    ],
    project,
  );

  // CJS compatibility test (Node >= 22.13 require(esm)).
  run(
    [
      "--input-type=commonjs",
      "-e",
      `
      const assert = require("node:assert/strict");
      const { ai, createAI, splitMessage, isAIUnavailable } = require("@vybebot/ai");
      const { vybe } = require("@vybebot/ai/models");
      const { generateText } = require("@vybebot/ai/core");
      const { createAssistant } = require("@vybebot/ai/assistant");
      const { createIngestor, tickets, webPage } = require("@vybebot/ai/ingest");
      const { discord, discordChannels } = require("@vybebot/ai/discord");
      const { telegram } = require("@vybebot/ai/telegram");
      const { recipes } = require("@vybebot/ai/recipes");
      assert.equal(typeof ai.chat, "function");
      assert.equal(typeof createAI, "function");
      assert.equal(typeof isAIUnavailable, "function");
      assert.equal(typeof vybe.model, "function");
      assert.equal(typeof generateText, "function");
      assert.equal(typeof createAssistant, "function");
      assert.equal(typeof createIngestor, "function");
      assert.equal(typeof tickets, "function");
      assert.equal(typeof webPage, "function");
      assert.equal(typeof discordChannels, "function");
      assert.equal(typeof discord.attach, "function");
      assert.equal(typeof telegram.attach, "function");
      assert.equal(typeof recipes.aiChannel, "function");
      assert.deepEqual(splitMessage("hello", "telegram"), ["hello"]);
      `,
    ],
    project,
  );
} finally {
  rmSync(project, { recursive: true, force: true });
}
