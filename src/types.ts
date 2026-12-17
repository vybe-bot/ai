import type { LanguageModel, LanguageModelMiddleware, ModelMessage } from "ai";
import type { AIModelTier } from "./models.js";
import type { StandardSchemaLike } from "./schema.js";

export type AIProviderKind =
  | "openai-compatible"
  | "openai"
  | "anthropic"
  | "google";

export type BuiltInAIProvider =
  | "vybebot"
  | "openai"
  | "anthropic"
  | "google"
  | "gemini"
  | "openrouter"
  | "groq"
  | "deepseek"
  | "mistral"
  | "xai"
  | "together"
  | "ollama";

export type AIProviderName = BuiltInAIProvider | (string & {});

export interface AIProviderDefinition {
  readonly id: string;
  readonly kind: AIProviderKind;
  readonly baseURL?: string;
  readonly defaultModel: string;
  readonly smartModel?: string;
  readonly visionModel?: string;
  readonly defaultEmbeddingModel?: string;
  readonly supportsEmbeddings: boolean;
  readonly apiKeyRequired: boolean;
}

export type AIEnv = Record<string, string | undefined>;

export interface ResolvedAIConfig {
  readonly provider: string;
  readonly kind: AIProviderKind;
  readonly baseURL?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly embeddingModel?: string;
  readonly supportsEmbeddings: boolean;
  readonly isGateway: boolean;
}

export interface PublicAIConfig {
  readonly baseURL?: string;
  readonly apiKey?: string;
  readonly model: string;
  readonly provider: string;
}

export type AIErrorReason =
  | "insufficient_credits"
  | "spend_cap_reached"
  | "rate_limited"
  | "auth"
  | "model_unavailable"
  | "not_configured"
  | "bad_request"
  | "upstream"
  | "network"
  | "aborted";

export type AIErrorHandler = (
  error: Error & {
    readonly reason: AIErrorReason;
    readonly code?: string;
    readonly status?: number;
    readonly requestId?: string;
  },
  context?: { readonly model?: string },
) => void;

export type AIErrorMessageAudience = "member" | "owner";

export interface AIErrorMessageOptions {
  readonly locale?: string;
  readonly audience?: AIErrorMessageAudience;
}

export type AIModelInput = AIModelTier | LanguageModel | (string & {});

export type AISchemaInput<T = unknown> =
  | Record<string, unknown>
  | StandardSchemaLike<T>;

export interface CreateAIOptions {
  readonly provider?: AIProviderName;
  readonly baseURL?: string;
  readonly apiKey?: string;
  readonly model?: string;
  readonly embeddingModel?: string;
  readonly maxRetries?: number;
  readonly headers?: Record<string, string>;
  readonly env?: AIEnv;
  readonly persistentDataDir?: string;
  readonly onError?: AIErrorHandler | false;
  readonly use?: readonly LanguageModelMiddleware[];
}

export type AIContentPart =
  | {
      readonly type: "text";
      readonly text: string;
    }
  | {
      readonly type: "image";
      readonly image: string | URL | Uint8Array;
      readonly mediaType?: string;
    }
  | {
      readonly type: "image_url";
      readonly image_url: string | { readonly url: string };
    };

export interface AIToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export type AIMessage =
  | {
      readonly role: "system";
      readonly content: string;
    }
  | {
      readonly role: "user";
      readonly content: string | readonly AIContentPart[];
    }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly toolCalls?: readonly AIToolCall[];
    }
  | {
      readonly role: "tool";
      readonly toolCallId: string;
      readonly toolName: string;
      readonly content: string;
    };

export type AIInputMessage = AIMessage | ModelMessage;

export interface AIUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly cachedInputTokens?: number;
}

export interface AIToolDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
> {
  readonly description?: string;
  readonly parameters?: AISchemaInput<TArgs>;
  readonly schema?: AISchemaInput<TArgs>;
  readonly needsApproval?:
    | boolean
    | ((args: TArgs) => boolean | Promise<boolean>);
  readonly execute?: (args: TArgs) => TResult | Promise<TResult>;
}

export interface AIExecutableToolDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
> extends AIToolDefinition<TArgs, TResult> {
  readonly execute: (args: TArgs) => TResult | Promise<TResult>;
}

export interface AIToolApprovalRequest {
  readonly id: string;
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

export interface AIToolApprovalResponse {
  readonly id: string;
  readonly approved: boolean;
  readonly reason?: string;
}

export type AIJsonOption =
  | boolean
  | {
      readonly schema: AISchemaInput;
      readonly name?: string;
      readonly description?: string;
    };

export interface AIChatOptions {
  readonly messages: readonly AIInputMessage[];
  readonly system?: string;
  readonly model?: AIModelInput;
  readonly tools?: Record<string, AIToolDefinition>;
  readonly json?: AIJsonOption;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly stop?: readonly string[];
  readonly maxRetries?: number;
  readonly abortSignal?: AbortSignal;
  readonly headers?: Record<string, string>;
  readonly use?: readonly LanguageModelMiddleware[];
}

export interface AIChatResult {
  readonly text: string;
  readonly toolCalls: readonly AIToolCall[];
  readonly usage: AIUsage;
  readonly finishReason: string;
  readonly messages: ModelMessage[];
  readonly raw: unknown;
  readonly providerMetadata?: Record<string, unknown>;
}

export type AIStreamOptions = AIChatOptions;

export interface AIStreamResult extends AsyncIterable<string> {
  readonly text: Promise<string>;
  readonly usage: Promise<AIUsage>;
  readonly toolCalls: Promise<readonly AIToolCall[]>;
  readonly finishReason: Promise<string>;
  readonly providerMetadata: Promise<Record<string, unknown> | undefined>;
}

export type AITextOptions = Omit<AIChatOptions, "messages">;

export interface AIObjectOptions<T = unknown> {
  readonly schema: AISchemaInput<T>;
  readonly messages?: readonly AIInputMessage[];
  readonly prompt?: string;
  readonly system?: string;
  readonly model?: AIModelInput;
  readonly name?: string;
  readonly description?: string;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly maxRetries?: number;
  readonly abortSignal?: AbortSignal;
  readonly headers?: Record<string, string>;
  readonly use?: readonly LanguageModelMiddleware[];
}

export interface AIObjectResult<T = unknown> {
  readonly object: T;
  readonly usage: AIUsage;
}

export interface AIClassifyOptions {
  readonly multi?: boolean;
  readonly system?: string;
  readonly model?: AIModelInput;
  readonly maxRetries?: number;
  readonly abortSignal?: AbortSignal;
  readonly headers?: Record<string, string>;
  readonly use?: readonly LanguageModelMiddleware[];
}

export interface AIClassifySingleResult {
  readonly label: string;
  readonly confidence?: number;
  readonly usage: AIUsage;
}

export interface AIClassifyMultiResult {
  readonly labels: string[];
  readonly confidence?: number;
  readonly usage: AIUsage;
}

export type AIClassifyResult = AIClassifySingleResult | AIClassifyMultiResult;

export interface AIEmbedOptions {
  readonly model?: string;
  readonly maxRetries?: number;
  readonly abortSignal?: AbortSignal;
  readonly headers?: Record<string, string>;
}

export interface AIRunOptions extends Omit<AIChatOptions, "tools"> {
  readonly tools?: Record<string, AIExecutableToolDefinition<any, any>>;
  readonly maxSteps?: number;
  readonly approvals?: readonly AIToolApprovalResponse[];
}

export interface AIRunStep {
  readonly text: string;
  readonly toolCalls: readonly AIToolCall[];
  readonly toolResults: readonly {
    readonly id: string;
    readonly name: string;
    readonly result: unknown;
  }[];
  readonly usage: AIUsage;
  readonly finishReason: string;
  readonly providerMetadata?: Record<string, unknown>;
}

export interface AIRunResult {
  readonly text: string;
  readonly steps: readonly AIRunStep[];
  readonly usage: AIUsage;
  readonly finishReason: string;
  readonly messages: ModelMessage[];
  readonly pendingApprovals: readonly AIToolApprovalRequest[];
}

export interface AIMemoryOptions {
  readonly maxMessages?: number;
  readonly maxTokens?: number;
  readonly system?: string;
  readonly persistentDataDir?: string;
}

export interface AIMemory {
  with(userText: string): AIMessage[];
  save(
    result:
      | string
      | { readonly text: string; readonly messages?: readonly ModelMessage[] },
  ): void;
  clear(): void;
  messages(): AIMessage[];
  close(): void;
}

export type AISplitTarget = "discord" | "telegram" | number;

export interface AICooldownOptions {
  readonly perMinute?: number;
  readonly windowMs?: number;
  readonly max?: number;
}

export interface AICooldown {
  allow(userId: string, options?: AICooldownOptions): boolean;
  retryAfter(userId: string, options?: AICooldownOptions): number;
  reset(userId?: string): void;
}

export interface AIClient {
  chat(options: AIChatOptions): Promise<AIChatResult>;
  stream(options: AIStreamOptions): AIStreamResult;
  text(prompt: string, options?: AITextOptions): Promise<string>;
  object<T = unknown>(options: AIObjectOptions<T>): Promise<AIObjectResult<T>>;
  classify(
    text: string,
    labels: readonly string[] | Readonly<Record<string, string>>,
    options: AIClassifyOptions & { readonly multi: true },
  ): Promise<AIClassifyMultiResult>;
  classify(
    text: string,
    labels: readonly string[] | Readonly<Record<string, string>>,
    options?: AIClassifyOptions & { readonly multi?: false },
  ): Promise<AIClassifySingleResult>;
  classify(
    text: string,
    labels: readonly string[] | Readonly<Record<string, string>>,
    options?: AIClassifyOptions,
  ): Promise<AIClassifyResult>;
  embed(input: string, options?: AIEmbedOptions): Promise<number[]>;
  embed(input: readonly string[], options?: AIEmbedOptions): Promise<number[][]>;
  run(options: AIRunOptions): Promise<AIRunResult>;
  memory(conversationId: string, options?: AIMemoryOptions): AIMemory;
  split(text: string, target: AISplitTarget): string[];
  readonly cooldown: AICooldown;
  credits(): number | null;
  getConfig(): PublicAIConfig;
}
