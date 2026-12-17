import { randomUUID } from "node:crypto";
import {
  embed,
  embedMany,
  generateText,
  jsonSchema,
  Output,
  stepCountIs,
  streamText,
  tool,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from "ai";
import { createCooldown } from "./cooldown.js";
import {
  AIConfigError,
  defaultAIErrorHandler,
  getGlobalAIErrorHandler,
  mapAISDKError,
  type AIError,
} from "./errors.js";
import { createMemory } from "./memory.js";
import { createProviderModelFactory, resolveAIConfig } from "./providers.js";
import { splitMessage } from "./split.js";
import { SDK_VERSION } from "./version.js";
import type {
  AIChatOptions,
  AIChatResult,
  AIClient,
  AIContentPart,
  AIEmbedOptions,
  AIExecutableToolDefinition,
  AIJsonOption,
  AIMessage,
  AIRunOptions,
  AIRunResult,
  AIRunStep,
  AIStreamOptions,
  AIStreamResult,
  AITextOptions,
  AIToolCall,
  AIToolDefinition,
  AIUsage,
  CreateAIOptions,
  PublicAIConfig,
  ResolvedAIConfig,
} from "./types.js";

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_STEPS = 8;

function toUsage(usage: LanguageModelUsage | undefined): AIUsage {
  const inputTokens = usage?.inputTokens ?? 0;
  const outputTokens = usage?.outputTokens ?? 0;
  const totalTokens = usage?.totalTokens ?? inputTokens + outputTokens;
  const cached = usage?.inputTokenDetails?.cacheReadTokens;
  return cached !== undefined
    ? { inputTokens, outputTokens, totalTokens, cachedInputTokens: cached }
    : { inputTokens, outputTokens, totalTokens };
}

function toRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return {};
}

function toToolCalls(
  calls: readonly { toolCallId: string; toolName: string; input: unknown }[] | undefined,
): AIToolCall[] {
  if (!calls || calls.length === 0) return [];
  return calls.map((call) => ({
    id: call.toolCallId,
    name: call.toolName,
    arguments: toRecord(call.input),
  }));
}

function convertUserPart(part: AIContentPart):
  | { type: "text"; text: string }
  | { type: "image"; image: string | URL | Uint8Array; mediaType?: string } {
  if (part.type === "text") {
    return { type: "text", text: part.text };
  }
  if (part.type === "image_url") {
    const url =
      typeof part.image_url === "string" ? part.image_url : part.image_url.url;
    return { type: "image", image: new URL(url) };
  }
  return {
    type: "image",
    image: part.image,
    ...(part.mediaType ? { mediaType: part.mediaType } : {}),
  };
}

function convertMessages(messages: readonly AIMessage[]): ModelMessage[] {
  return messages.map((msg): ModelMessage => {
    switch (msg.role) {
      case "system":
        return { role: "system", content: msg.content };
      case "user":
        if (typeof msg.content === "string") {
          return { role: "user", content: msg.content };
        }
        return {
          role: "user",
          content: msg.content.map(convertUserPart),
        };
      case "assistant": {
        if (!msg.toolCalls || msg.toolCalls.length === 0) {
          return { role: "assistant", content: msg.content };
        }
        const parts: Array<
          | { type: "text"; text: string }
          | {
              type: "tool-call";
              toolCallId: string;
              toolName: string;
              input: unknown;
            }
        > = [];
        if (msg.content) {
          parts.push({ type: "text", text: msg.content });
        }
        for (const call of msg.toolCalls) {
          parts.push({
            type: "tool-call",
            toolCallId: call.id,
            toolName: call.name,
            input: call.arguments,
          });
        }
        return { role: "assistant", content: parts };
      }
      case "tool":
        return {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: msg.toolCallId,
              toolName: msg.toolName,
              output: { type: "text", value: msg.content },
            },
          ],
        };
    }
  });
}

function convertTools(
  tools:
    | Record<string, AIToolDefinition | AIExecutableToolDefinition>
    | undefined,
  includeExecute: boolean,
): ToolSet | undefined {
  if (!tools) return undefined;
  const entries = Object.entries(tools);
  if (entries.length === 0) return undefined;

  const result: ToolSet = {};
  for (const [name, def] of entries) {
    const schema = jsonSchema<Record<string, unknown>>(def.parameters);
    if (includeExecute && def.execute) {
      const exec = def.execute;
      result[name] = tool({
        description: def.description,
        inputSchema: schema,
        execute: async (input) => exec(input),
      });
    } else {
      result[name] = tool({
        description: def.description,
        inputSchema: schema,
      });
    }
  }
  return result;
}

function buildOutputOption(json: AIJsonOption | undefined) {
  if (!json) return undefined;
  if (json === true) {
    return Output.json();
  }
  return Output.object({
    schema: jsonSchema(json.schema),
    name: json.name,
    description: json.description,
  });
}

function hoistSystemMessages(
  messages: readonly AIMessage[],
  explicitSystem: string | undefined,
): { system: string | undefined; messages: AIMessage[] } {
  const systemParts: string[] = [];
  const filtered: AIMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      if (msg.content) {
        systemParts.push(msg.content);
      }
    } else {
      filtered.push(msg);
    }
  }
  if (explicitSystem) {
    systemParts.push(explicitSystem);
  }
  return {
    system: systemParts.length > 0 ? systemParts.join("\n\n") : explicitSystem,
    messages: filtered,
  };
}

function buildCallHeaders(
  config: ResolvedAIConfig,
  baseHeaders?: Record<string, string>,
  callHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {
    ...baseHeaders,
    ...callHeaders,
  };
  if (config.isGateway) {
    if (!hasHeader(merged, "Idempotency-Key")) {
      merged["Idempotency-Key"] = randomUUID();
    }
    if (!hasHeader(merged, "X-VybeBot-SDK")) {
      merged["X-VybeBot-SDK"] = `@vybebot/ai/${SDK_VERSION}`;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function hasHeader(headers: Record<string, string>, target: string): boolean {
  const lower = target.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === lower);
}

function createAIClientInternal(
  options: CreateAIOptions = {},
  lazyResolve: boolean,
): AIClient {
  let cachedConfig: ResolvedAIConfig | undefined;
  if (!lazyResolve) {
    cachedConfig = resolveAIConfig(options);
  }

  function getResolvedConfig(): ResolvedAIConfig {
    if (cachedConfig) return cachedConfig;
    return resolveAIConfig(options);
  }

  function notifyError(error: AIError, model?: string): void {
    const handler =
      options.onError !== undefined
        ? options.onError
        : lazyResolve
          ? (getGlobalAIErrorHandler() ?? defaultAIErrorHandler)
          : defaultAIErrorHandler;
    if (handler === false) return;
    handler(error, model ? { model } : undefined);
  }

  const cooldown = createCooldown();

  async function chat(callOptions: AIChatOptions): Promise<AIChatResult> {
    let modelId: string | undefined = callOptions.model;
    try {
      const config = getResolvedConfig();
      const factory = createProviderModelFactory(config, options.headers);
      modelId = callOptions.model ?? config.model;
      const headers = buildCallHeaders(config, options.headers, callOptions.headers);
      const output = buildOutputOption(callOptions.json);
      const hoisted = hoistSystemMessages(callOptions.messages, callOptions.system);

      const result = await generateText({
        model: factory.languageModel(modelId),
        messages: convertMessages(hoisted.messages),
        system: hoisted.system,
        tools: convertTools(callOptions.tools, false),
        ...(output ? { output } : {}),
        maxOutputTokens: callOptions.maxTokens,
        temperature: callOptions.temperature,
        topP: callOptions.topP,
        stopSequences: callOptions.stop ? [...callOptions.stop] : undefined,
        maxRetries: callOptions.maxRetries ?? options.maxRetries ?? DEFAULT_MAX_RETRIES,
        abortSignal: callOptions.abortSignal,
        headers,
      });

      return {
        text: result.text,
        toolCalls: toToolCalls(result.toolCalls),
        usage: toUsage(result.usage),
        finishReason: result.finishReason,
        raw: result.response,
      };
    } catch (error) {
      const mapped = mapAISDKError(error);
      notifyError(mapped, modelId);
      throw mapped;
    }
  }

  function stream(callOptions: AIStreamOptions): AIStreamResult {
    const config = getResolvedConfig();
    const factory = createProviderModelFactory(config, options.headers);
    const modelId = callOptions.model ?? config.model;
    const headers = buildCallHeaders(config, options.headers, callOptions.headers);
    const output = buildOutputOption(callOptions.json);
    const hoisted = hoistSystemMessages(callOptions.messages, callOptions.system);

    let streamError: unknown;
    let notified = false;
    const mapAndNotify = (err: unknown): AIError => {
      const mapped = mapAISDKError(err);
      if (!notified) {
        notified = true;
        notifyError(mapped, modelId);
      }
      return mapped;
    };

    const result = streamText({
      model: factory.languageModel(modelId),
      messages: convertMessages(hoisted.messages),
      system: hoisted.system,
      tools: convertTools(callOptions.tools, false),
      ...(output ? { output } : {}),
      maxOutputTokens: callOptions.maxTokens,
      temperature: callOptions.temperature,
      topP: callOptions.topP,
      stopSequences: callOptions.stop ? [...callOptions.stop] : undefined,
      maxRetries: callOptions.maxRetries ?? options.maxRetries ?? DEFAULT_MAX_RETRIES,
      abortSignal: callOptions.abortSignal,
      headers,
      onError({ error }) {
        streamError = error;
        mapAndNotify(error);
      },
    });

    const wrapPromise = <T>(p: PromiseLike<T>): Promise<T> =>
      Promise.resolve(p).catch((error) => {
        throw mapAndNotify(streamError ?? error);
      });

    return {
      async *[Symbol.asyncIterator]() {
        try {
          for await (const chunk of result.textStream) {
            yield chunk;
          }
          if (streamError !== undefined) {
            throw mapAndNotify(streamError);
          }
        } catch (error) {
          throw mapAndNotify(streamError ?? error);
        }
      },
      get text() {
        return wrapPromise(result.text);
      },
      get usage() {
        return wrapPromise(result.usage).then(toUsage);
      },
      get toolCalls() {
        return wrapPromise(result.toolCalls).then(toToolCalls);
      },
      get finishReason() {
        return wrapPromise(result.finishReason);
      },
    };
  }

  async function text(prompt: string, callOptions: AITextOptions = {}): Promise<string> {
    const result = await chat({
      ...callOptions,
      messages: [{ role: "user", content: prompt }],
    });
    return result.text;
  }

  async function embedInput(
    input: string,
    callOptions?: AIEmbedOptions,
  ): Promise<number[]>;
  async function embedInput(
    input: readonly string[],
    callOptions?: AIEmbedOptions,
  ): Promise<number[][]>;
  async function embedInput(
    input: string | readonly string[],
    callOptions: AIEmbedOptions = {},
  ): Promise<number[] | number[][]> {
    let modelId: string | undefined = callOptions.model;
    try {
      const config = getResolvedConfig();
      if (!config.supportsEmbeddings) {
        throw new AIConfigError(
          `Provider "${config.provider}" does not support embeddings.`,
        );
      }

      modelId = callOptions.model ?? config.embeddingModel;
      if (!modelId) {
        throw new AIConfigError(
          `No embedding model configured for provider "${config.provider}". Pass model in embed() options.`,
        );
      }

      const factory = createProviderModelFactory(config, options.headers);
      const embeddingModel = factory.embeddingModel(modelId);
      const headers = buildCallHeaders(config, options.headers, callOptions.headers);
      const maxRetries =
        callOptions.maxRetries ?? options.maxRetries ?? DEFAULT_MAX_RETRIES;

      if (typeof input === "string") {
        const res = await embed({
          model: embeddingModel,
          value: input,
          maxRetries,
          abortSignal: callOptions.abortSignal,
          headers,
        });
        return res.embedding;
      }

      if (input.length === 0) {
        return [];
      }

      const res = await embedMany({
        model: embeddingModel,
        values: [...input],
        maxRetries,
        abortSignal: callOptions.abortSignal,
        headers,
      });
      return res.embeddings;
    } catch (error) {
      const mapped = mapAISDKError(error);
      notifyError(mapped, modelId);
      throw mapped;
    }
  }

  async function run(callOptions: AIRunOptions): Promise<AIRunResult> {
    let modelId: string | undefined = callOptions.model;
    try {
      const config = getResolvedConfig();
      const factory = createProviderModelFactory(config, options.headers);
      modelId = callOptions.model ?? config.model;
      const baseStepHeaders: Record<string, string> = {
        ...options.headers,
        ...callOptions.headers,
      };
      if (config.isGateway && !hasHeader(baseStepHeaders, "X-VybeBot-SDK")) {
        baseStepHeaders["X-VybeBot-SDK"] = `@vybebot/ai/${SDK_VERSION}`;
      }
      const explicitIdempotencyKey = hasHeader(baseStepHeaders, "Idempotency-Key");
      const maxSteps = Math.max(1, callOptions.maxSteps ?? DEFAULT_MAX_STEPS);
      const output = buildOutputOption(callOptions.json);
      const hoisted = hoistSystemMessages(callOptions.messages, callOptions.system);

      const result = await generateText({
        model: factory.languageModel(modelId),
        messages: convertMessages(hoisted.messages),
        system: hoisted.system,
        tools: convertTools(callOptions.tools, true),
        stopWhen: stepCountIs(maxSteps),
        ...(config.isGateway && !explicitIdempotencyKey
          ? {
              prepareStep: () => ({
                model: createProviderModelFactory(config, {
                  ...baseStepHeaders,
                  "Idempotency-Key": randomUUID(),
                }).languageModel(modelId!),
              }),
            }
          : {}),
        ...(output ? { output } : {}),
        maxOutputTokens: callOptions.maxTokens,
        temperature: callOptions.temperature,
        topP: callOptions.topP,
        stopSequences: callOptions.stop ? [...callOptions.stop] : undefined,
        maxRetries: callOptions.maxRetries ?? options.maxRetries ?? DEFAULT_MAX_RETRIES,
        abortSignal: callOptions.abortSignal,
        headers:
          Object.keys(baseStepHeaders).length > 0 ? baseStepHeaders : undefined,
      });

      const steps: AIRunStep[] = result.steps.map((step) => ({
        text: step.text,
        toolCalls: toToolCalls(step.toolCalls),
        toolResults: step.toolResults.map((tr) => ({
          id: tr.toolCallId,
          name: tr.toolName,
          result: tr.output,
        })),
        usage: toUsage(step.usage),
        finishReason: step.finishReason,
      }));

      return {
        text: result.text,
        steps,
        usage: toUsage(result.totalUsage),
        finishReason: result.finishReason,
      };
    } catch (error) {
      const mapped = mapAISDKError(error);
      notifyError(mapped, modelId);
      throw mapped;
    }
  }

  function memory(conversationId: string, memoryOptions = {}) {
    return createMemory(conversationId, {
      persistentDataDir: options.persistentDataDir,
      ...memoryOptions,
    });
  }

  function getConfig(): PublicAIConfig {
    const resolved = getResolvedConfig();
    return {
      baseURL: resolved.baseURL,
      apiKey: resolved.apiKey,
      model: resolved.model,
      provider: resolved.provider,
    };
  }

  return {
    chat,
    stream,
    text,
    embed: embedInput,
    run,
    memory,
    split: splitMessage,
    cooldown,
    getConfig,
  };
}

export function createAI(options: CreateAIOptions = {}): AIClient {
  return createAIClientInternal(options, false);
}

export const ai: AIClient = createAIClientInternal({}, true);
