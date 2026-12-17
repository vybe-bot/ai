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
  readonly parameters: Record<string, unknown>;
  readonly execute?: (args: TArgs) => TResult | Promise<TResult>;
}

export interface AIExecutableToolDefinition<
  TArgs extends Record<string, unknown> = Record<string, unknown>,
  TResult = unknown,
> extends AIToolDefinition<TArgs, TResult> {
  readonly execute: (args: TArgs) => TResult | Promise<TResult>;
}

export type AIJsonOption =
  | boolean
  | {
      readonly schema: Record<string, unknown>;
      readonly name?: string;
      readonly description?: string;
    };

export interface AIChatOptions {
  readonly messages: readonly AIMessage[];
  readonly system?: string;
  readonly model?: string;
  readonly tools?: Record<string, AIToolDefinition>;
  readonly json?: AIJsonOption;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly topP?: number;
  readonly stop?: readonly string[];
  readonly maxRetries?: number;
  readonly abortSignal?: AbortSignal;
  readonly headers?: Record<string, string>;
}

export interface AIChatResult {
  readonly text: string;
  readonly toolCalls: readonly AIToolCall[];
  readonly usage: AIUsage;
  readonly finishReason: string;
  readonly raw: unknown;
}

export type AIStreamOptions = AIChatOptions;

export interface AIStreamResult extends AsyncIterable<string> {
  readonly text: Promise<string>;
  readonly usage: Promise<AIUsage>;
  readonly toolCalls: Promise<readonly AIToolCall[]>;
  readonly finishReason: Promise<string>;
}

export type AITextOptions = Omit<AIChatOptions, "messages">;

export interface AIEmbedOptions {
  readonly model?: string;
  readonly maxRetries?: number;
  readonly abortSignal?: AbortSignal;
  readonly headers?: Record<string, string>;
}

export interface AIRunOptions extends Omit<AIChatOptions, "tools"> {
  readonly tools?: Record<string, AIExecutableToolDefinition>;
  readonly maxSteps?: number;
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
}

export interface AIRunResult {
  readonly text: string;
  readonly steps: readonly AIRunStep[];
  readonly usage: AIUsage;
  readonly finishReason: string;
}

export interface AIMemoryOptions {
  readonly maxMessages?: number;
  readonly maxTokens?: number;
  readonly system?: string;
  readonly persistentDataDir?: string;
}

export interface AIMemory {
  with(userText: string): AIMessage[];
  save(result: string | { readonly text: string }): void;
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
  embed(input: string, options?: AIEmbedOptions): Promise<number[]>;
  embed(input: readonly string[], options?: AIEmbedOptions): Promise<number[][]>;
  run(options: AIRunOptions): Promise<AIRunResult>;
  memory(conversationId: string, options?: AIMemoryOptions): AIMemory;
  split(text: string, target: AISplitTarget): string[];
  readonly cooldown: AICooldown;
  getConfig(): PublicAIConfig;
}
