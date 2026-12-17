import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { generateText, streamText, ToolLoopAgent } from "./core.js";
import { _resetFallbackStateForTest, createFallbackLanguageModel } from "./fallback.js";
import { _clearModelsCacheForTest, createVybeModels } from "./models.js";
import { resolveAIConfigs } from "./providers.js";

const activeServers: Array<{ close(): Promise<void> }> = [];

async function startServer(
  handler: (
    req: { method: string; url: string; body: unknown },
    res: ServerResponse,
  ) => void,
) {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const rec = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        body,
      };
      requests.push(rec);
      handler(rec, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const srv = {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
  activeServers.push(srv);
  return srv;
}

afterEach(async () => {
  vi.restoreAllMocks();
  _clearModelsCacheForTest();
  _resetFallbackStateForTest();
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

describe("L0 models, fallback, and multi-provider BYOK", () => {
  it("parses AI_PROVIDERS and per-provider keys, preserving resolution order", () => {
    const configs = resolveAIConfigs(
      {},
      {
        AI_PROVIDERS: "gemini, groq",
        AI_API_KEY_GOOGLE: "AIza-test-1",
        AI_API_KEY_GROQ: "gsk-test-2",
        VYBEBOT_AI_BASE_URL: "https://gateway.vybebot.ai/v1",
        VYBEBOT_AI_API_KEY: "vbai_ignored",
      },
    );

    expect(configs).toHaveLength(2);
    expect(configs[0]).toMatchObject({
      provider: "google",
      apiKey: "AIza-test-1",
      model: "gemini-2.5-flash",
    });
    expect(configs[1]).toMatchObject({
      provider: "groq",
      apiKey: "gsk-test-2",
      model: "llama-3.3-70b-versatile",
    });
  });

  it("falls back from vybebot/smart (model_unavailable) to vybebot/fast in generateText", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const srv = await startServer((req, res) => {
      const body = req.body as { model?: string };
      if (body.model === "vybebot/smart") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "'vybebot/smart' is not available right now.",
              code: "model_unavailable",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-fb",
          object: "chat.completion",
          created: 1700000000,
          model: body.model ?? "vybebot/fast",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Fallback succeeded" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
      );
    });

    const vybe = createVybeModels({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_fb_test",
      },
    });

    const result = await generateText({
      model: vybe.model("smart", { fallback: ["fast"] }),
      prompt: "Hello",
      maxRetries: 0,
    });

    expect(result.text).toBe("Fallback succeeded");
    expect(srv.requests.map((r) => (r.body as { model?: string }).model)).toEqual([
      "vybebot/smart",
      "vybebot/fast",
    ]);
    expect(warnSpy).toHaveBeenCalledWith(
      "[@vybebot/ai] fallback from vybebot/smart to vybebot/fast (model_unavailable)",
    );
  });

  it("falls back before stream output, but never after stream has sent text", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const srv = await startServer((req, res) => {
      const body = req.body as { model?: string };
      if (body.model === "vybebot/smart") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Down", code: "upstream_error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "vybebot/fast",
          choices: [{ index: 0, delta: { role: "assistant", content: "Streamed ok" }, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });

    const vybe = createVybeModels({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_stream_fb",
      },
    });

    const stream = streamText({
      model: vybe.model("smart", { fallback: ["fast"] }),
      prompt: "Hello",
      maxRetries: 0,
    });
    expect(await stream.text).toBe("Streamed ok");

    // Verify no fallback happens once text output has started.
    const secondCandidateCalls = vi.fn();
    const fakeStreamModel = createFallbackLanguageModel([
      {
        id: "m1",
        model: {
          specificationVersion: "v4",
          provider: "fake",
          modelId: "m1",
          supportedUrls: {},
          async doGenerate() {
            throw new Error("unused");
          },
          async doStream() {
            let step = 0;
            return {
              stream: new ReadableStream({
                pull(controller) {
                  step++;
                  if (step === 1) {
                    controller.enqueue({ type: "text-start", id: "t1" });
                    controller.enqueue({ type: "text-delta", id: "t1", delta: "partial " });
                  } else {
                    controller.error(new Error("mid-stream failure"));
                  }
                },
              }),
            };
          },
        },
      },
      {
        id: "m2",
        model: {
          specificationVersion: "v4",
          provider: "fake",
          modelId: "m2",
          supportedUrls: {},
          async doGenerate() {
            throw new Error("unused");
          },
          async doStream() {
            secondCandidateCalls();
            throw new Error("should not be called");
          },
        },
      },
    ]);

    const res2 = streamText({ model: fakeStreamModel, prompt: "hi", maxRetries: 0 });
    await expect(res2.text).rejects.toThrow();
    expect(secondCandidateCalls).not.toHaveBeenCalled();
  });

  it("caches GET /v1/models for 5 minutes on gateway and returns provider entry on BYOK", async () => {
    const srv = await startServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              {
                id: "vybebot/fast",
                kind: "chat",
                supportsVision: false,
                supportsTools: true,
                contextWindow: 128000,
                maxOutputTokens: 8192,
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const vybeGw = createVybeModels({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_models_cache",
      },
    });
    const list1 = await vybeGw.models();
    const list2 = await vybeGw.models();
    expect(list1).toEqual([
      {
        id: "vybebot/fast",
        kind: "chat",
        supportsVision: false,
        supportsTools: true,
        contextWindow: 128000,
        maxOutputTokens: 8192,
      },
    ]);
    expect(list2).toEqual(list1);
    expect(srv.requests).toHaveLength(1);

    const vybeByok = createVybeModels({
      env: { AI_PROVIDER: "groq", AI_API_KEY: "gsk_test" },
    });
    const byokList = await vybeByok.models();
    expect(byokList.some((m) => m.id === "llama-3.3-70b-versatile")).toBe(true);
    expect(typeof ToolLoopAgent).toBe("function");
  });

  it("rate-limits fallback warnings to once per (from -> to) pair per 60s", async () => {
    let now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const srv = await startServer((req, res) => {
      const body = req.body as { model?: string };
      if (body.model === "vybebot/smart") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Upstream down", code: "upstream_error" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-rl",
          object: "chat.completion",
          created: 1700000000,
          model: body.model ?? "vybebot/fast",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "OK" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });

    const vybe = createVybeModels({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_warn_rl",
      },
    });
    const model = vybe.model("smart", { fallback: ["fast"] });

    await generateText({ model, prompt: "1", maxRetries: 0 });
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // Within 60s window: suppressed
    now += 30_000;
    await generateText({ model, prompt: "2", maxRetries: 0 });
    expect(warnSpy).toHaveBeenCalledTimes(1);

    // After 60s window: emitted again
    now += 30_001;
    await generateText({ model, prompt: "3", maxRetries: 0 });
    expect(warnSpy).toHaveBeenCalledTimes(2);
  });

  it("skips model_unavailable candidate for 60s and clears cooldown on _resetFallbackStateForTest", async () => {
    let now = 2_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.spyOn(console, "warn").mockImplementation(() => {});

    const srv = await startServer((req, res) => {
      const body = req.body as { model?: string };
      if (body.model === "vybebot/smart") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: {
              message: "'vybebot/smart' is not available right now.",
              code: "model_unavailable",
            },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-skip",
          object: "chat.completion",
          created: 1700000000,
          model: body.model ?? "vybebot/fast",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Fast ok" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
    });

    const vybe = createVybeModels({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_skip_test",
      },
    });
    const model = vybe.model("smart", { fallback: ["fast"] });

    // Call 1: hits vybebot/smart (404 model_unavailable), falls back to vybebot/fast
    const res1 = await generateText({ model, prompt: "first", maxRetries: 0 });
    expect(res1.text).toBe("Fast ok");
    expect(srv.requests.map((r) => (r.body as { model?: string }).model)).toEqual([
      "vybebot/smart",
      "vybebot/fast",
    ]);

    // Call 2 within 60s: skips vybebot/smart entirely and goes straight to vybebot/fast
    srv.requests.length = 0;
    now += 15_000;
    const res2 = await generateText({ model, prompt: "second", maxRetries: 0 });
    expect(res2.text).toBe("Fast ok");
    expect(srv.requests.map((r) => (r.body as { model?: string }).model)).toEqual([
      "vybebot/fast",
    ]);

    // Reset clears cooldown immediately -> tries vybebot/smart again
    _resetFallbackStateForTest();
    srv.requests.length = 0;
    const res3 = await generateText({ model, prompt: "third", maxRetries: 0 });
    expect(res3.text).toBe("Fast ok");
    expect(srv.requests.map((r) => (r.body as { model?: string }).model)).toEqual([
      "vybebot/smart",
      "vybebot/fast",
    ]);

    // After 60s cooldown expires naturally -> tries vybebot/smart again
    srv.requests.length = 0;
    now += 60_001;
    const res4 = await generateText({ model, prompt: "fourth", maxRetries: 0 });
    expect(res4.text).toBe("Fast ok");
    expect(srv.requests.map((r) => (r.body as { model?: string }).model)).toEqual([
      "vybebot/smart",
      "vybebot/fast",
    ]);
  });
});
