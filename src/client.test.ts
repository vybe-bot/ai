import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createAI } from "./client.js";
import {
  AIAuthError,
  AIConfigError,
  AIInsufficientCreditsError,
  AIRateLimitError,
  AIRequestError,
  isAIUnavailable,
} from "./errors.js";
import { createMemory, _closeCachedMemoryDatabasesForTest } from "./memory.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SDK_VERSION } from "./version.js";

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: unknown;
}

type ServerHandler = (
  req: RecordedRequest,
  res: ServerResponse,
  attempt: number,
) => void;

async function startFakeServer(handler: ServerHandler) {
  const requests: RecordedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown = undefined;
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          body = raw;
        }
      }
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      };
      requests.push(recorded);
      handler(recorded, res, requests.length);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseURL: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
) {
  res.writeHead(status, {
    "content-type": "application/json",
    ...headers,
  });
  res.end(JSON.stringify(payload));
}

function chatCompletionResponse(content: string, model = "vybebot/fast") {
  return {
    id: "chatcmpl-test-1",
    object: "chat.completion",
    created: 1700000000,
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
    },
  };
}

const activeServers: Array<{ close(): Promise<void> }> = [];

afterEach(async () => {
  while (activeServers.length > 0) {
    await activeServers.pop()!.close();
  }
});

describe("createAI client (fake server)", () => {
  it("supports chat(), text(), and embed() (single and batch)", async () => {
    const srv = await startFakeServer((req, res) => {
      if (req.url === "/v1/chat/completions") {
        sendJson(res, 200, chatCompletionResponse("Hello from VybeBot!"));
        return;
      }
      if (req.url === "/v1/embeddings") {
        const body = req.body as { input: string | string[] };
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        sendJson(res, 200, {
          object: "list",
          data: inputs.map((_, index) => ({
            object: "embedding",
            index,
            embedding: [0.1 * (index + 1), 0.2 * (index + 1)],
          })),
          model: "vybebot/embed",
          usage: { prompt_tokens: 5, total_tokens: 5 },
        });
        return;
      }
      sendJson(res, 404, { error: { message: "Not found" } });
    });
    activeServers.push(srv);

    const client = createAI({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_test_key",
      },
    });

    const chatRes = await client.chat({
      messages: [{ role: "user", content: "Say hi" }],
    });
    expect(chatRes.text).toBe("Hello from VybeBot!");
    expect(chatRes.usage).toMatchObject({
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    });

    const textRes = await client.text("Short prompt");
    expect(textRes).toBe("Hello from VybeBot!");

    const singleVec = await client.embed("hello");
    expect(singleVec).toEqual([0.1, 0.2]);

    const batchVecs = await client.embed(["a", "b"]);
    expect(batchVecs).toEqual([
      [0.1, 0.2],
      [0.2, 0.4],
    ]);
  });

  it("streams text deltas and resolves final text and usage", async () => {
    const srv = await startFakeServer((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const chunks = [
        {
          id: "chatcmpl-stream-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "vybebot/fast",
          choices: [{ index: 0, delta: { role: "assistant", content: "Hello " }, finish_reason: null }],
        },
        {
          id: "chatcmpl-stream-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "vybebot/fast",
          choices: [{ index: 0, delta: { content: "world!" }, finish_reason: null }],
        },
        {
          id: "chatcmpl-stream-1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "vybebot/fast",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        },
      ];
      for (const chunk of chunks) {
        res.write(`data: ${JSON.stringify(chunk)}\n\n`);
      }
      res.write("data: [DONE]\n\n");
      res.end();
    });
    activeServers.push(srv);

    const client = createAI({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_stream",
      },
    });

    const stream = client.stream({
      messages: [{ role: "user", content: "Stream please" }],
    });

    const deltas: string[] = [];
    for await (const delta of stream) {
      deltas.push(delta);
    }

    expect(deltas.join("")).toBe("Hello world!");
    expect(await stream.text).toBe("Hello world!");
    expect(await stream.usage).toMatchObject({
      inputTokens: 10,
      outputTokens: 4,
      totalTokens: 14,
    });
  });

  it("reuses the exact same Idempotency-Key across AI SDK retries and honors Retry-After", async () => {
    let callCount = 0;
    const srv = await startFakeServer((_req, res) => {
      callCount++;
      if (callCount === 1) {
        sendJson(
          res,
          429,
          { error: { message: "Rate limited", code: "rate_limited" } },
          { "Retry-After": "0.05", "X-Request-Id": "req-retry-1" },
        );
        return;
      }
      if (callCount === 2) {
        sendJson(
          res,
          503,
          { error: { message: "Temporary error", code: "upstream_error" } },
          { "X-Request-Id": "req-retry-2" },
        );
        return;
      }
      sendJson(res, 200, chatCompletionResponse("Recovered after retries"));
    });
    activeServers.push(srv);

    const client = createAI({
      maxRetries: 2,
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_retry_key",
      },
    });

    const start = Date.now();
    const reply1 = await client.text("First call");
    const elapsed = Date.now() - start;

    expect(reply1).toBe("Recovered after retries");
    expect(elapsed).toBeGreaterThanOrEqual(40);
    expect(srv.requests).toHaveLength(3);

    const keys = srv.requests.map((r) => r.headers["idempotency-key"]);
    expect(typeof keys[0]).toBe("string");
    expect(keys[0]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
    );
    // All 3 attempts of the first logical call must share the exact same Idempotency-Key.
    expect(keys[1]).toBe(keys[0]);
    expect(keys[2]).toBe(keys[0]);

    // A second logical call must get a brand new Idempotency-Key.
    const reply2 = await client.text("Second call");
    expect(reply2).toBe("Recovered after retries");
    expect(srv.requests).toHaveLength(4);
    expect(srv.requests[3].headers["idempotency-key"]).not.toBe(keys[0]);
  });

  it("runs a multi-step tool loop and respects maxSteps", async () => {
    let step = 0;
    const srv = await startFakeServer((_req, res) => {
      step++;
      if (step === 1) {
        sendJson(res, 200, {
          id: "chatcmpl-tool-1",
          object: "chat.completion",
          created: 1700000000,
          model: "vybebot/fast",
          choices: [
            {
              index: 0,
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "call_weather_1",
                    type: "function",
                    function: {
                      name: "getWeather",
                      arguments: JSON.stringify({ city: "Cairo" }),
                    },
                  },
                ],
              },
              finish_reason: "tool_calls",
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 10, total_tokens: 25 },
        });
        return;
      }
      sendJson(res, 200, chatCompletionResponse("It is 28C and sunny in Cairo."));
    });
    activeServers.push(srv);

    const client = createAI({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_tools",
      },
    });

    const executedArgs: unknown[] = [];
    const result = await client.run({
      messages: [{ role: "user", content: "What is the weather in Cairo?" }],
      maxSteps: 4,
      tools: {
        getWeather: {
          description: "Get the weather for a city",
          parameters: {
            type: "object",
            properties: { city: { type: "string" } },
            required: ["city"],
          },
          execute: async (args) => {
            executedArgs.push(args);
            return { tempC: 28, condition: "sunny" };
          },
        },
      },
    });

    expect(executedArgs).toEqual([{ city: "Cairo" }]);
    expect(result.text).toBe("It is 28C and sunny in Cairo.");
    expect(result.steps).toHaveLength(2);
    expect(result.steps[0].toolCalls[0]).toEqual({
      id: "call_weather_1",
      name: "getWeather",
      arguments: { city: "Cairo" },
    });
    expect(result.steps[0].toolResults[0]).toEqual({
      id: "call_weather_1",
      name: "getWeather",
      result: { tempC: 28, condition: "sunny" },
    });
    expect(result.usage.totalTokens).toBe(45);
    // Each step in a multi-step tool loop sends a distinct request body, so each
    // step must carry its own Idempotency-Key to avoid gateway 409 conflicts.
    expect(srv.requests).toHaveLength(2);
    const step1Key = srv.requests[0].headers["idempotency-key"];
    const step2Key = srv.requests[1].headers["idempotency-key"];
    expect(typeof step1Key).toBe("string");
    expect(typeof step2Key).toBe("string");
    expect(step2Key).not.toBe(step1Key);
  });

  it("stops tool loop when maxSteps is reached", async () => {
    const srv = await startFakeServer((_req, res) => {
      sendJson(res, 200, {
        id: "chatcmpl-loop",
        object: "chat.completion",
        created: 1700000000,
        model: "vybebot/fast",
        choices: [
          {
            index: 0,
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                {
                  id: "call_ping",
                  type: "function",
                  function: { name: "ping", arguments: "{}" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
      });
    });
    activeServers.push(srv);

    const client = createAI({
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_loop",
      },
    });

    let calls = 0;
    const res = await client.run({
      messages: [{ role: "user", content: "Loop forever" }],
      maxSteps: 2,
      tools: {
        ping: {
          parameters: { type: "object", properties: {} },
          execute: () => {
            calls++;
            return "pong";
          },
        },
      },
    });

    expect(res.steps).toHaveLength(2);
    expect(calls).toBe(2);
    expect(srv.requests).toHaveLength(2);
  });

  it("maps gateway HTTP errors (402, 429, 403) to typed errors with requestId", async () => {
    const srv = await startFakeServer((req, res) => {
      const body = req.body as { model?: string };
      if (body.model === "trigger-402") {
        sendJson(
          res,
          402,
          { error: { message: "Insufficient credits", code: "insufficient_credits" } },
          { "X-Request-Id": "req-402" },
        );
        return;
      }
      if (body.model === "trigger-429") {
        sendJson(
          res,
          429,
          { error: { message: "Too fast", code: "rate_limited" } },
          { "X-Request-Id": "req-429", "Retry-After": "3" },
        );
        return;
      }
      sendJson(
        res,
        403,
        { error: { message: "Key suspended", code: "key_suspended" } },
        { "X-Request-Id": "req-403" },
      );
    });
    activeServers.push(srv);

    const client = createAI({
      maxRetries: 0,
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_errors",
      },
    });

    await expect(client.text("hi", { model: "trigger-402" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AIInsufficientCreditsError &&
        err.status === 402 &&
        err.code === "insufficient_credits" &&
        err.requestId === "req-402" &&
        isAIUnavailable(err),
    );

    await expect(client.text("hi", { model: "trigger-429" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AIRateLimitError &&
        err.status === 429 &&
        err.requestId === "req-429" &&
        err.retryAfterMs === 3000 &&
        isAIUnavailable(err),
    );

    await expect(client.text("hi", { model: "trigger-403" })).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof AIAuthError &&
        err.status === 403 &&
        err.code === "key_suspended" &&
        err.requestId === "req-403" &&
        isAIUnavailable(err),
    );
  });

  it("throws a clear AIConfigError when calling embed() on anthropic", async () => {
    const client = createAI({
      provider: "anthropic",
      apiKey: "sk-ant-test",
    });

    await expect(client.embed("hello")).rejects.toThrowError(AIConfigError);
    await expect(client.embed("hello")).rejects.toThrow(/does not support embeddings/i);
  });

  it("hoists system messages from messages and memory({ system }) in chat, stream, and run", async () => {
    const srv = await startFakeServer((_req, res) => {
      sendJson(res, 200, chatCompletionResponse("Hoisted ok"));
    });
    activeServers.push(srv);

    const dir = mkdtempSync(join(tmpdir(), "vybebot-ai-hoist-"));
    try {
      const client = createAI({
        onError: false,
        env: {
          VYBEBOT_AI_BASE_URL: srv.baseURL,
          VYBEBOT_AI_API_KEY: "vbai_hoist",
        },
      });
      const memory = client.memory("conv-hoist", {
        persistentDataDir: dir,
        system: "From memory",
      });

      const chatRes = await client.chat({
        messages: memory.with("Hello"),
        system: "Explicit system",
      });
      expect(chatRes.text).toBe("Hoisted ok");

      const body1 = srv.requests[0].body as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(body1.messages[0]).toEqual({
        role: "system",
        content: "From memory\n\nExplicit system",
      });
      expect(body1.messages.filter((m) => m.role === "system")).toHaveLength(1);
      expect(body1.messages[1]).toEqual({ role: "user", content: "Hello" });

      // Also verify run() and stream() hoist system messages and send X-VybeBot-SDK header.
      await client.run({
        messages: [
          { role: "system", content: "Sys A" },
          { role: "user", content: "Hi" },
        ],
        system: "Sys B",
      });
      const body2 = srv.requests[1].body as {
        messages: Array<{ role: string; content: string }>;
      };
      expect(body2.messages[0]).toEqual({
        role: "system",
        content: "Sys A\n\nSys B",
      });
      expect(srv.requests[0].headers["x-vybebot-sdk"]).toBe(`@vybebot/ai/${SDK_VERSION}`);
      expect(srv.requests[1].headers["x-vybebot-sdk"]).toBe(`@vybebot/ai/${SDK_VERSION}`);
    } finally {
      _closeCachedMemoryDatabasesForTest();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("hoists system messages in stream() and invokes custom onError handler", async () => {
    const srv = await startFakeServer((req, res) => {
      const body = req.body as { model?: string };
      if (body.model === "trigger-400") {
        sendJson(res, 400, {
          error: { message: "Bad field", code: "unsupported_feature" },
        });
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({
          id: "c1",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "vybebot/fast",
          choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        })}\n\n`,
      );
      res.write("data: [DONE]\n\n");
      res.end();
    });
    activeServers.push(srv);

    const onError = vi.fn();
    const client = createAI({
      maxRetries: 0,
      onError,
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_stream_hoist",
      },
    });

    const stream = client.stream({
      messages: [
        { role: "system", content: "S1" },
        { role: "user", content: "U1" },
      ],
      system: "S2",
    });
    expect(await stream.text).toBe("ok");
    const streamBody = srv.requests[0].body as {
      messages: Array<{ role: string; content: string }>;
    };
    expect(streamBody.messages[0]).toEqual({ role: "system", content: "S1\n\nS2" });

    await expect(client.text("hi", { model: "trigger-400" })).rejects.toBeInstanceOf(
      AIRequestError,
    );
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0]?.[0].reason).toBe("bad_request");
    expect(onError.mock.calls[0]?.[1]).toEqual({ model: "trigger-400" });
  });

  it("captures X-VybeBot-Credits-Remaining header into client.credits()", async () => {
    const srv = await startFakeServer((_req, res) => {
      sendJson(res, 200, chatCompletionResponse("Credits ok"), {
        "X-VybeBot-Credits-Remaining": "42.75",
      });
    });
    activeServers.push(srv);

    const client = createAI({
      onError: false,
      env: {
        VYBEBOT_AI_BASE_URL: srv.baseURL,
        VYBEBOT_AI_API_KEY: "vbai_credits",
      },
    });
    expect(client.credits()).toBeNull();
    await client.text("hi");
    expect(client.credits()).toBe(42.75);
  });
});
