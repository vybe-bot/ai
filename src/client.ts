import { randomUUID } from "node:crypto";
import {
  embed,
  embedMany,
  generateText,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  stepCountIs,
  streamText,
  tool,
  TypeValidationError,
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
  type LanguageModelUsage,
  type ModelMessage,
  type ToolSet,
} from "ai";
import { createCooldown } from "./cooldown.js";
import {
  AIRequestError,
  defaultAIErrorHandler,
  getGlobalAIErrorHandler,
  mapAISDKError,
  type AIError,
} from "./errors.js";
import { createMemory } from "./memory.js";
import { createVybeModels } from "./models.js";
import { resolveAIConfig } from "./providers.js";
import { toAISDKSchema } from "./schema.js";
import { splitMessage } from "./split.js";
import { SDK_VERSION } from "./version.js";
import type {
  AIChatOptions,
  AIChatResult,
  AIClassifyMultiResult,
  AIClassifyOptions,
  AIClassifyResult,
  AIClassifySingleResult,
  AIClient,
  AIContentPart,
  AIEmbedOptions,
  AIExecutableToolDefinition,
  AIInputMessage,
  AIJsonOption,
  AIMessage,
  AIModelInput,
  AIObjectOptions,
  AIObjectResult,
  AIRunOptions,
  AIRunResult,
  AIRunStep,
  AIStreamOptions,
  AIStreamResult,
  AITextOptions,
  AIToolApprovalRequest,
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

function addUsage(a: AIUsage, b: AIUsage): AIUsage {
  const cached =
    a.cachedInputTokens !== undefined || b.cachedInputTokens !== undefined
      ? (a.cachedInputTokens ?? 0) + (b.cachedInputTokens ?? 0)
      : undefined;
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    totalTokens: a.totalTokens + b.totalTokens,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}),
  };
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

function isSDKModelMessage(msg: AIInputMessage): msg is ModelMessage {
  if (msg.role === "tool") {
    return Array.isArray(msg.content);
  }
  if (msg.role === "assistant") {
    return Array.isArray(msg.content);
  }
  if (msg.role === "user" && Array.isArray(msg.content)) {
    // AIMessage user content parts only have text | image | image_url, whereas ModelMessage can have file, etc.
    // Check if any part uses ModelMessage-specific fields (like data/filename/image without image_url) or simply convert AIMessage parts if image_url is present.
    return msg.content.some((part) => {
      if (typeof part !== "object" || part === null || !("type" in part)) {
        return false;
      }
      const partType = (part as { readonly type: string }).type;
      return partType !== "text" && partType !== "image" && partType !== "image_url";
    });
  }
  return false;
}

function convertMessages(messages: readonly AIInputMessage[]): ModelMessage[] {
  return messages.map((msg): ModelMessage => {
    if (isSDKModelMessage(msg)) {
      return msg;
    }
    const simple = msg as AIMessage;
    switch (simple.role) {
      case "system":
        return { role: "system", content: simple.content };
      case "user":
        if (typeof simple.content === "string") {
          return { role: "user", content: simple.content };
        }
        return {
          role: "user",
          content: simple.content.map(convertUserPart),
        };
      case "assistant": {
        if (!simple.toolCalls || simple.toolCalls.length === 0) {
          return { role: "assistant", content: simple.content };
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
      case "tool":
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
  });
}

function convertTools(
  tools:
    | Record<string, AIToolDefinition<any, any> | AIExecutableToolDefinition<any, any>>
    | undefined,
  includeExecute: boolean,
): ToolSet | undefined {
  if (!tools) return undefined;
  const entries = Object.entries(tools);
  if (entries.length === 0) return undefined;

  const result: ToolSet = {};
  for (const [name, def] of entries) {
    const rawSchema = def.schema ?? def.parameters;
    if (!rawSchema) {
      throw new AIRequestError(
        `Tool "${name}" must specify either \`schema\` or \`parameters\`.`,
        { reason: "bad_request", code: "invalid_tool" },
      );
    }
    const inputSchema = toAISDKSchema(rawSchema);
    const needsApprovalOpt =
      def.needsApproval !== undefined
        ? { needsApproval: def.needsApproval as boolean | ((input: any) => boolean | Promise<boolean>) }
        : {};

    if (includeExecute && def.execute) {
      const exec = def.execute;
      result[name] = tool({
        description: def.description,
        inputSchema,
        ...needsApprovalOpt,
        execute: async (input) => exec(input as Record<string, unknown>),
      });
    } else {
      result[name] = tool({
        description: def.description,
        inputSchema,
        ...needsApprovalOpt,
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
    schema: toAISDKSchema(json.schema),
    name: json.name,
    description: json.description,
  });
}

function hoistSystemMessages(
  messages: readonly AIInputMessage[],
  explicitSystem: string | undefined,
): { system: string | undefined; messages: AIInputMessage[] } {
  const systemParts: string[] = [];
  const filtered: AIInputMessage[] = [];
  for (const msg of messages) {
    if (msg.role === "system") {
      if (typeof msg.content === "string" && msg.content) {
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
  config: ResolvedAIConfig | undefined,
  baseHeaders?: Record<string, string>,
  callHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {
    ...baseHeaders,
    ...callHeaders,
  };
  if (config?.isGateway) {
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

function isLanguageModelObject(
  model: AIModelInput | undefined,
): model is Exclude<LanguageModel, string> {
  return typeof model === "object" && model !== null;
}

function getModelLabel(
  model: AIModelInput | undefined,
  config: ResolvedAIConfig | undefined,
): string | undefined {
  if (typeof model === "string") return model;
  if (isLanguageModelObject(model) && "modelId" in model) {
    return String(model.modelId);
  }
  return config?.model;
}

function applyMiddlewares(
  model: LanguageModel,
  clientUse: readonly LanguageModelMiddleware[] | undefined,
  callUse: readonly LanguageModelMiddleware[] | undefined,
): LanguageModel {
  const combined = [...(clientUse ?? []), ...(callUse ?? [])];
  if (combined.length === 0 || typeof model === "string") {
    return model;
  }
  return wrapLanguageModel({
    model: model as Parameters<typeof wrapLanguageModel>[0]["model"],
    middleware: combined.length === 1 ? combined[0] : combined,
  });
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

  function tryResolvedConfig(): ResolvedAIConfig | undefined {
    try {
      return getResolvedConfig();
    } catch {
      return undefined;
    }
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
  let lastCreditsRemaining: number | null = null;
  const modelsClient = createVybeModels({
    ...options,
    onCreditsRemaining: (value) => {
      lastCreditsRemaining = value;
    },
  });

  function resolveCallModel(
    modelInput: AIModelInput | undefined,
    callUse?: readonly LanguageModelMiddleware[],
    extraHeaders?: Record<string, string>,
  ): {
    model: LanguageModel;
    config: ResolvedAIConfig | undefined;
    modelLabel: string | undefined;
  } {
    if (isLanguageModelObject(modelInput)) {
      const config = tryResolvedConfig();
      return {
        model: applyMiddlewares(modelInput, options.use, callUse),
        config,
        modelLabel: getModelLabel(modelInput, config),
      };
    }
    const config = getResolvedConfig();
    const baseModel = modelsClient.model(
      modelInput,
      extraHeaders ? { headers: extraHeaders } : undefined,
    );
    return {
      model: applyMiddlewares(baseModel, options.use, callUse),
      config,
      modelLabel: getModelLabel(modelInput, config),
    };
  }

  async function chat(callOptions: AIChatOptions): Promise<AIChatResult> {
    let modelId =
      typeof callOptions.model === "string" ? callOptions.model : undefined;
    try {
      const resolved = resolveCallModel(callOptions.model, callOptions.use);
      modelId = resolved.modelLabel;
      const headers = buildCallHeaders(
        resolved.config,
        options.headers,
        callOptions.headers,
      );
      const output = buildOutputOption(callOptions.json);
      const hoisted = hoistSystemMessages(callOptions.messages, callOptions.system);

      const result = await generateText({
        model: resolved.model,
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
        messages: (result.response?.messages ?? []) as ModelMessage[],
        raw: result.response,
        ...(result.providerMetadata !== undefined
          ? { providerMetadata: result.providerMetadata }
          : {}),
      };
    } catch (error) {
      const mapped = mapAISDKError(error);
      notifyError(mapped, modelId);
      throw mapped;
    }
  }

  function stream(callOptions: AIStreamOptions): AIStreamResult {
    const resolved = resolveCallModel(callOptions.model, callOptions.use);
    const modelId = resolved.modelLabel;
    const headers = buildCallHeaders(
      resolved.config,
      options.headers,
      callOptions.headers,
    );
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
      model: resolved.model,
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
      get providerMetadata() {
        return wrapPromise(result.providerMetadata);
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

  async function objectCall<T = unknown>(
    callOptions: AIObjectOptions<T>,
  ): Promise<AIObjectResult<T>> {
    let modelId =
      typeof callOptions.model === "string" ? callOptions.model : undefined;
    try {
      const resolved = resolveCallModel(callOptions.model, callOptions.use);
      modelId = resolved.modelLabel;
      const headers = buildCallHeaders(
        resolved.config,
        options.headers,
        callOptions.headers,
      );

      const inputMessages: AIInputMessage[] =
        callOptions.messages && callOptions.messages.length > 0
          ? [...callOptions.messages]
          : [{ role: "user", content: callOptions.prompt ?? "" }];

      const hoisted = hoistSystemMessages(inputMessages, callOptions.system);
      const currentMessages = convertMessages(hoisted.messages);
      const output = Output.object({
        schema: toAISDKSchema<T>(callOptions.schema),
        name: callOptions.name,
        description: callOptions.description,
      });

      let totalUsage: AIUsage = {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      };

      // The repair attempt sends a different body, so it must not reuse the
      // first attempt's Idempotency-Key: the gateway rejects a reused key with
      // a different body (409 idempotency_conflict). AI SDK transport retries
      // inside one attempt still share that attempt's key.
      const explicitIdempotencyKey = hasHeader(
        { ...options.headers, ...callOptions.headers },
        "Idempotency-Key",
      );
      const headersForAttempt = (
        attempt: number,
      ): Record<string, string> | undefined => {
        if (attempt === 0 || !headers) return headers;
        const keyName = Object.keys(headers).find(
          (name) => name.toLowerCase() === "idempotency-key",
        );
        if (!keyName) return headers;
        return {
          ...headers,
          [keyName]: explicitIdempotencyKey
            ? `${headers[keyName]}:repair-${attempt}`
            : randomUUID(),
        };
      };

      let maxOutputTokens = callOptions.maxTokens;

      for (let attempt = 0; attempt < 2; attempt++) {
        let failure: unknown;
        let failedText: string | undefined;
        let truncated = false;

        try {
          const res = await generateText({
            model: resolved.model,
            messages: currentMessages,
            system: hoisted.system,
            output,
            maxOutputTokens,
            temperature: callOptions.temperature,
            maxRetries:
              callOptions.maxRetries ?? options.maxRetries ?? DEFAULT_MAX_RETRIES,
            abortSignal: callOptions.abortSignal,
            headers: headersForAttempt(attempt),
          });

          totalUsage = addUsage(totalUsage, toUsage(res.usage));
          try {
            return {
              object: res.output,
              usage: totalUsage,
            };
          } catch (outputErr) {
            // The AI SDK skips parsing when the model returned no text, for
            // example a reasoning model that spent the whole token budget
            // thinking, and reading `output` then throws NoOutputGeneratedError.
            if (!NoOutputGeneratedError.isInstance(outputErr)) throw outputErr;
            failure = outputErr;
            truncated = res.finishReason === "length";
          }
        } catch (err) {
          const isSchemaErr =
            NoObjectGeneratedError.isInstance(err) ||
            TypeValidationError.isInstance(err) ||
            (err instanceof AIRequestError && err.code === "validation_error");

          if (!isSchemaErr) {
            throw err;
          }

          if (NoObjectGeneratedError.isInstance(err)) {
            if (err.usage) totalUsage = addUsage(totalUsage, toUsage(err.usage));
            failedText = err.text;
            truncated = err.finishReason === "length";
          }
          failure = err;
        }

        if (truncated) {
          // Asking the model to fix JSON it could not finish only fails again,
          // so retry once with twice the room instead.
          if (attempt === 0 && maxOutputTokens !== undefined) {
            maxOutputTokens *= 2;
            continue;
          }
          throw new AIRequestError(
            `The model hit the output token limit${
              maxOutputTokens !== undefined ? ` (maxTokens ${maxOutputTokens})` : ""
            } before finishing the object. Raise maxTokens: reasoning models spend part of it thinking.`,
            { reason: "bad_request", code: "output_truncated", cause: failure },
          );
        }

        if (attempt === 0) {
          if (failedText) {
            currentMessages.push({ role: "assistant", content: failedText });
          }
          const errMsg =
            failure instanceof Error ? failure.message : String(failure);
          currentMessages.push({
            role: "user",
            content: `Your previous output failed schema validation: ${errMsg}. Return valid JSON matching the schema.`,
          });
          continue;
        }

        throw new AIRequestError(
          failure instanceof Error
            ? failure.message
            : "Object generation failed schema validation",
          { reason: "bad_request", code: "invalid_object", cause: failure },
        );
      }

      throw new AIRequestError("Object generation failed schema validation", {
        reason: "bad_request",
        code: "invalid_object",
      });
    } catch (error) {
      const mapped = mapAISDKError(error);
      notifyError(mapped, modelId);
      throw mapped;
    }
  }

  async function classifyCall(
    inputText: string,
    labels: readonly string[] | Readonly<Record<string, string>>,
    callOptions: AIClassifyOptions & { readonly multi: true },
  ): Promise<AIClassifyMultiResult>;
  async function classifyCall(
    inputText: string,
    labels: readonly string[] | Readonly<Record<string, string>>,
    callOptions?: AIClassifyOptions & { readonly multi?: false },
  ): Promise<AIClassifySingleResult>;
  async function classifyCall(
    inputText: string,
    labels: readonly string[] | Readonly<Record<string, string>>,
    callOptions?: AIClassifyOptions,
  ): Promise<AIClassifyResult>;
  async function classifyCall(
    inputText: string,
    labels: readonly string[] | Readonly<Record<string, string>>,
    callOptions: AIClassifyOptions = {},
  ): Promise<AIClassifyResult> {
    const labelList = Array.isArray(labels) ? [...labels] : Object.keys(labels);
    if (labelList.length === 0) {
      throw new AIRequestError("classify() requires at least one label.", {
        reason: "bad_request",
        code: "invalid_labels",
      });
    }

    const labelGuide = Array.isArray(labels)
      ? `Allowed labels: ${labelList.join(", ")}.`
      : `Allowed labels:\n${Object.entries(labels)
          .map(([k, desc]) => `- ${k}: ${desc}`)
          .join("\n")}`;

    const baseSystem = [
      "You are a classifier. Classify the user text using only the allowed labels and include a confidence score between 0 and 1.",
      labelGuide,
      callOptions.system,
    ]
      .filter(Boolean)
      .join("\n\n");

    if (callOptions.multi) {
      const res = await objectCall<{
        labels: string[];
        confidence?: number;
      }>({
        schema: {
          type: "object",
          properties: {
            labels: {
              type: "array",
              items: { type: "string", enum: labelList },
            },
            confidence: { type: "number", minimum: 0, maximum: 1 },
          },
          required: ["labels"],
          additionalProperties: false,
        },
        prompt: inputText,
        system: baseSystem,
        model: callOptions.model,
        maxRetries: callOptions.maxRetries,
        abortSignal: callOptions.abortSignal,
        headers: callOptions.headers,
        use: callOptions.use,
      });
      return {
        labels: res.object.labels.filter((l) => labelList.includes(l)),
        ...(res.object.confidence !== undefined
          ? { confidence: res.object.confidence }
          : {}),
        usage: res.usage,
      };
    }

    const res = await objectCall<{
      label: string;
      confidence?: number;
    }>({
      schema: {
        type: "object",
        properties: {
          label: { type: "string", enum: labelList },
          confidence: { type: "number", minimum: 0, maximum: 1 },
        },
        required: ["label"],
        additionalProperties: false,
      },
      prompt: inputText,
      system: baseSystem,
      model: callOptions.model,
      maxRetries: callOptions.maxRetries,
      abortSignal: callOptions.abortSignal,
      headers: callOptions.headers,
      use: callOptions.use,
    });

    const chosen = labelList.includes(res.object.label)
      ? res.object.label
      : labelList[0];

    return {
      label: chosen,
      ...(res.object.confidence !== undefined
        ? { confidence: res.object.confidence }
        : {}),
      usage: res.usage,
    };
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
      modelId = callOptions.model ?? config.embeddingModel;
      const embeddingModel = modelsClient.embeddingModel(callOptions.model);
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
    let modelId =
      typeof callOptions.model === "string" ? callOptions.model : undefined;
    try {
      const resolved = resolveCallModel(callOptions.model, callOptions.use);
      modelId = resolved.modelLabel;
      const config = resolved.config;

      const baseStepHeaders: Record<string, string> = {
        ...options.headers,
        ...callOptions.headers,
      };
      if (config?.isGateway && !hasHeader(baseStepHeaders, "X-VybeBot-SDK")) {
        baseStepHeaders["X-VybeBot-SDK"] = `@vybebot/ai/${SDK_VERSION}`;
      }
      const explicitIdempotencyKey = hasHeader(baseStepHeaders, "Idempotency-Key");
      const maxSteps = Math.max(1, callOptions.maxSteps ?? DEFAULT_MAX_STEPS);
      const output = buildOutputOption(callOptions.json);
      const hoisted = hoistSystemMessages(callOptions.messages, callOptions.system);
      const sdkMessages = convertMessages(hoisted.messages);

      if (callOptions.approvals && callOptions.approvals.length > 0) {
        sdkMessages.push({
          role: "tool",
          content: callOptions.approvals.map((a) => ({
            type: "tool-approval-response" as const,
            approvalId: a.id,
            approved: a.approved,
            ...(a.reason !== undefined ? { reason: a.reason } : {}),
          })),
        });
      }

      const usePerStepPrepare =
        Boolean(config?.isGateway) &&
        !explicitIdempotencyKey &&
        !isLanguageModelObject(callOptions.model);

      const result = await generateText({
        model: resolved.model,
        messages: sdkMessages,
        system: hoisted.system,
        tools: convertTools(callOptions.tools, true),
        stopWhen: stepCountIs(maxSteps),
        ...(usePerStepPrepare
          ? {
              prepareStep: () => ({
                model: resolveCallModel(callOptions.model, callOptions.use, {
                  ...baseStepHeaders,
                  "Idempotency-Key": randomUUID(),
                }).model,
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
        ...(step.providerMetadata !== undefined
          ? { providerMetadata: step.providerMetadata }
          : {}),
      }));

      const pendingApprovals: AIToolApprovalRequest[] = [];
      for (const part of result.content) {
        if (part.type === "tool-approval-request" && !part.isAutomatic) {
          pendingApprovals.push({
            id: part.approvalId,
            toolName: part.toolCall.toolName,
            args: toRecord(part.toolCall.input),
          });
        }
      }

      const responseMessages = (result.responseMessages ?? result.response?.messages ?? []) as ModelMessage[];
      const resultMessages: ModelMessage[] =
        pendingApprovals.length > 0
          ? [...sdkMessages, ...responseMessages]
          : responseMessages;

      return {
        text: result.text,
        steps,
        usage: toUsage(result.totalUsage),
        finishReason: result.finishReason,
        messages: resultMessages,
        pendingApprovals,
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
    object: objectCall,
    classify: classifyCall,
    embed: embedInput,
    run,
    memory,
    split: splitMessage,
    cooldown,
    credits: () => lastCreditsRemaining,
    getConfig,
  };
}

export function createAI(options: CreateAIOptions = {}): AIClient {
  return createAIClientInternal(options, false);
}

export const ai: AIClient = createAIClientInternal({}, true);
