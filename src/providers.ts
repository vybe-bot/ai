import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { EmbeddingModel, LanguageModel } from "ai";
import { AIConfigError } from "./errors.js";
import type {
  AIEnv,
  AIProviderDefinition,
  CreateAIOptions,
  PublicAIConfig,
  ResolvedAIConfig,
} from "./types.js";

export const BUILT_IN_PROVIDERS: Readonly<Record<string, AIProviderDefinition>> = {
  vybebot: {
    id: "vybebot",
    kind: "openai-compatible",
    defaultModel: "vybebot/fast",
    smartModel: "vybebot/smart",
    visionModel: "vybebot/vision",
    defaultEmbeddingModel: "vybebot/embed",
    supportsEmbeddings: true,
    apiKeyRequired: true,
  },
  openai: {
    id: "openai",
    kind: "openai",
    defaultModel: "gpt-4o-mini",
    smartModel: "gpt-4o",
    visionModel: "gpt-4o",
    defaultEmbeddingModel: "text-embedding-3-small",
    supportsEmbeddings: true,
    apiKeyRequired: true,
  },
  anthropic: {
    id: "anthropic",
    kind: "anthropic",
    defaultModel: "claude-sonnet-4-5",
    smartModel: "claude-opus-4-1",
    visionModel: "claude-sonnet-4-5",
    supportsEmbeddings: false,
    apiKeyRequired: true,
  },
  google: {
    id: "google",
    kind: "google",
    defaultModel: "gemini-2.5-flash",
    smartModel: "gemini-2.5-pro",
    visionModel: "gemini-2.5-flash",
    defaultEmbeddingModel: "text-embedding-004",
    supportsEmbeddings: true,
    apiKeyRequired: true,
  },
  openrouter: {
    id: "openrouter",
    kind: "openai-compatible",
    baseURL: "https://openrouter.ai/api/v1",
    defaultModel: "openai/gpt-4o-mini",
    smartModel: "openai/gpt-4o",
    visionModel: "openai/gpt-4o-mini",
    defaultEmbeddingModel: "openai/text-embedding-3-small",
    supportsEmbeddings: true,
    apiKeyRequired: true,
  },
  groq: {
    id: "groq",
    kind: "openai-compatible",
    baseURL: "https://api.groq.com/openai/v1",
    defaultModel: "llama-3.3-70b-versatile",
    smartModel: "llama-3.3-70b-versatile",
    visionModel: "meta-llama/llama-4-scout-17b-16e-instruct",
    supportsEmbeddings: false,
    apiKeyRequired: true,
  },
  deepseek: {
    id: "deepseek",
    kind: "openai-compatible",
    baseURL: "https://api.deepseek.com/v1",
    defaultModel: "deepseek-chat",
    smartModel: "deepseek-reasoner",
    supportsEmbeddings: false,
    apiKeyRequired: true,
  },
  mistral: {
    id: "mistral",
    kind: "openai-compatible",
    baseURL: "https://api.mistral.ai/v1",
    defaultModel: "mistral-small-latest",
    smartModel: "mistral-large-latest",
    visionModel: "pixtral-12b-latest",
    defaultEmbeddingModel: "mistral-embed",
    supportsEmbeddings: true,
    apiKeyRequired: true,
  },
  xai: {
    id: "xai",
    kind: "openai-compatible",
    baseURL: "https://api.xai.com/v1",
    defaultModel: "grok-3-mini",
    smartModel: "grok-3",
    visionModel: "grok-2-vision-1212",
    supportsEmbeddings: false,
    apiKeyRequired: true,
  },
  together: {
    id: "together",
    kind: "openai-compatible",
    baseURL: "https://api.together.xyz/v1",
    defaultModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    smartModel: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
    visionModel: "Qwen/Qwen2.5-VL-72B-Instruct",
    defaultEmbeddingModel: "togethercomputer/m2-bert-80M-8k-retrieval",
    supportsEmbeddings: true,
    apiKeyRequired: true,
  },
  ollama: {
    id: "ollama",
    kind: "openai-compatible",
    baseURL: "http://localhost:11434/v1",
    defaultModel: "llama3.2",
    smartModel: "llama3.2",
    visionModel: "llama3.2-vision",
    defaultEmbeddingModel: "nomic-embed-text",
    supportsEmbeddings: true,
    apiKeyRequired: false,
  },
};

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  gemini: "google",
};

function normalizeEnvValue(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeProviderName(name: string | undefined): string | undefined {
  const cleaned = normalizeEnvValue(name)?.toLowerCase();
  if (!cleaned) return undefined;
  return PROVIDER_ALIASES[cleaned] ?? cleaned;
}

function getPerProviderEnvKey(
  env: AIEnv,
  rawName: string,
  normalizedId: string,
): string | undefined {
  const normKey = `AI_API_KEY_${normalizedId.toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  const rawKey = `AI_API_KEY_${rawName.trim().toUpperCase().replace(/[^A-Z0-9]/g, "_")}`;
  return normalizeEnvValue(env[normKey]) ?? normalizeEnvValue(env[rawKey]);
}

function resolveSingleProviderConfig(
  providerId: string,
  options: {
    readonly apiKey?: string;
    readonly baseURL?: string;
    readonly model?: string;
    readonly embeddingModel?: string;
    readonly isSecondary?: boolean;
  },
): ResolvedAIConfig {
  if (!(providerId in BUILT_IN_PROVIDERS)) {
    throw new AIConfigError(
      `Unknown AI_PROVIDER "${providerId}". Set AI_BASE_URL for custom OpenAI-compatible endpoints or choose a built-in provider.`,
    );
  }
  const def = BUILT_IN_PROVIDERS[providerId];
  if (def.apiKeyRequired && !options.apiKey) {
    throw new AIConfigError(
      options.isSecondary
        ? `Missing API key for provider "${def.id}". Set AI_API_KEY_${def.id.toUpperCase()}.`
        : `Missing API key for provider "${def.id}". Set AI_API_KEY or AI_API_KEY_${def.id.toUpperCase()} or pass apiKey.`,
    );
  }
  return {
    provider: def.id,
    kind: def.kind,
    baseURL: options.baseURL ?? def.baseURL,
    apiKey: options.apiKey,
    model: options.model ?? def.defaultModel,
    embeddingModel: options.embeddingModel ?? def.defaultEmbeddingModel,
    supportsEmbeddings: def.supportsEmbeddings,
    isGateway: def.id === "vybebot",
  };
}

export function resolveAIConfigs(
  options: CreateAIOptions = {},
  env: AIEnv = options.env ?? process.env,
): ResolvedAIConfig[] {
  const explicitProvider = normalizeProviderName(options.provider);
  const envProvider = normalizeProviderName(env.AI_PROVIDER);
  const envProvidersRaw = normalizeEnvValue(env.AI_PROVIDERS);
  const explicitApiKey = normalizeEnvValue(options.apiKey);
  const envApiKey = normalizeEnvValue(env.AI_API_KEY);
  const explicitBaseURL = normalizeEnvValue(options.baseURL);
  const envBaseURL = normalizeEnvValue(env.AI_BASE_URL);
  const explicitModel = normalizeEnvValue(options.model);
  const envModel = normalizeEnvValue(env.AI_MODEL);
  const explicitEmbeddingModel = normalizeEnvValue(options.embeddingModel);

  const gatewayBaseURL = normalizeEnvValue(env.VYBEBOT_AI_BASE_URL);
  const gatewayApiKey = normalizeEnvValue(env.VYBEBOT_AI_API_KEY);
  const gatewayModel = normalizeEnvValue(env.VYBEBOT_AI_MODEL);

  const wantsGatewayExplicitly = explicitProvider === "vybebot";

  // 1. Multi-provider BYOK (AI_PROVIDERS=google,groq) when no explicit single provider/baseURL override is set.
  if (
    !wantsGatewayExplicitly &&
    !explicitProvider &&
    !explicitBaseURL &&
    envProvidersRaw
  ) {
    const rawList = envProvidersRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawList.length > 0) {
      const configs: ResolvedAIConfig[] = [];
      for (let index = 0; index < rawList.length; index++) {
        const rawName = rawList[index];
        const providerId = normalizeProviderName(rawName)!;
        const perProviderKey = getPerProviderEnvKey(env, rawName, providerId);
        const apiKey =
          perProviderKey ??
          (index === 0 ? explicitApiKey : undefined) ??
          (rawList.length === 1 ? envApiKey : undefined);
        configs.push(
          resolveSingleProviderConfig(providerId, {
            apiKey,
            model: explicitModel ?? (rawList.length === 1 ? envModel : undefined),
            embeddingModel: explicitEmbeddingModel,
            isSecondary: rawList.length > 1 && index > 0,
          }),
        );
      }
      return configs;
    }
  }

  // 2. Single-provider BYOK (explicit options or AI_PROVIDER / AI_API_KEY / AI_BASE_URL).
  const hasBYOKSignal =
    !wantsGatewayExplicitly &&
    Boolean(
      explicitApiKey ||
        envApiKey ||
        (explicitProvider && explicitProvider !== "vybebot") ||
        (envProvider && envProvider !== "vybebot") ||
        explicitBaseURL ||
        envBaseURL,
    );

  if (hasBYOKSignal) {
    const providerId = explicitProvider ?? envProvider;
    const baseURLOverride = explicitBaseURL ?? envBaseURL;
    const rawProviderName = options.provider ?? env.AI_PROVIDER ?? "";
    const perProviderKey =
      providerId && rawProviderName
        ? getPerProviderEnvKey(env, rawProviderName, providerId)
        : providerId
          ? getPerProviderEnvKey(env, providerId, providerId)
          : undefined;
    const apiKey = explicitApiKey ?? perProviderKey ?? envApiKey;

    if (providerId && providerId in BUILT_IN_PROVIDERS) {
      return [
        resolveSingleProviderConfig(providerId, {
          apiKey,
          baseURL: baseURLOverride,
          model: explicitModel ?? envModel,
          embeddingModel: explicitEmbeddingModel,
        }),
      ];
    }

    if (baseURLOverride) {
      const model = explicitModel ?? envModel;
      if (!model) {
        throw new AIConfigError(
          "Missing model for custom AI_BASE_URL provider. Set AI_MODEL or pass model.",
        );
      }
      return [
        {
          provider: providerId ?? "custom",
          kind: "openai-compatible",
          baseURL: baseURLOverride,
          apiKey,
          model,
          embeddingModel: explicitEmbeddingModel ?? model,
          supportsEmbeddings: true,
          isGateway: false,
        },
      ];
    }

    if (providerId) {
      throw new AIConfigError(
        `Unknown AI_PROVIDER "${providerId}". Set AI_BASE_URL for custom OpenAI-compatible endpoints or choose a built-in provider.`,
      );
    }

    throw new AIConfigError(
      "AI_API_KEY is set, but AI_PROVIDER and AI_BASE_URL are both missing. Set AI_PROVIDER (e.g. openai, anthropic, google, openrouter, groq) or AI_BASE_URL.",
    );
  }

  // 3. VybeBot AI Gateway.
  const resolvedGatewayBaseURL = explicitBaseURL ?? gatewayBaseURL;
  const resolvedGatewayApiKey = explicitApiKey ?? gatewayApiKey;

  if (resolvedGatewayBaseURL && resolvedGatewayApiKey) {
    const def = BUILT_IN_PROVIDERS.vybebot;
    return [
      {
        provider: "vybebot",
        kind: def.kind,
        baseURL: resolvedGatewayBaseURL,
        apiKey: resolvedGatewayApiKey,
        model: explicitModel ?? gatewayModel ?? def.defaultModel,
        embeddingModel: explicitEmbeddingModel ?? def.defaultEmbeddingModel,
        supportsEmbeddings: true,
        isGateway: true,
      },
    ];
  }

  throw new AIConfigError(
    "AI is not configured. Link the VybeBot AI connector or set AI_API_KEY.",
  );
}

export function resolveAIConfig(
  options: CreateAIOptions = {},
  env: AIEnv = options.env ?? process.env,
): ResolvedAIConfig {
  return resolveAIConfigs(options, env)[0];
}

export function getAIConfig(options?: CreateAIOptions): PublicAIConfig {
  const resolved = resolveAIConfig(options);
  return {
    baseURL: resolved.baseURL,
    apiKey: resolved.apiKey,
    model: resolved.model,
    provider: resolved.provider,
  };
}

export interface ProviderModelFactory {
  languageModel(modelId: string): LanguageModel;
  embeddingModel(modelId: string): EmbeddingModel;
}

export function createProviderModelFactory(
  config: ResolvedAIConfig,
  defaultHeaders?: Record<string, string>,
  customFetch?: typeof globalThis.fetch,
): ProviderModelFactory {
  switch (config.kind) {
    case "anthropic": {
      const provider = createAnthropic({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        headers: defaultHeaders,
        ...(customFetch ? { fetch: customFetch } : {}),
      });
      return {
        languageModel: (modelId) => provider.languageModel(modelId),
        embeddingModel: () => {
          throw new AIConfigError(
            `Provider "${config.provider}" does not support embeddings.`,
          );
        },
      };
    }
    case "google": {
      const provider = createGoogleGenerativeAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        headers: defaultHeaders,
        ...(customFetch ? { fetch: customFetch } : {}),
      });
      return {
        languageModel: (modelId) => provider.languageModel(modelId),
        embeddingModel: (modelId) => provider.embeddingModel(modelId),
      };
    }
    case "openai": {
      const provider = createOpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseURL,
        headers: defaultHeaders,
        ...(customFetch ? { fetch: customFetch } : {}),
      });
      return {
        languageModel: (modelId) => provider.chat(modelId),
        embeddingModel: (modelId) => provider.embeddingModel(modelId),
      };
    }
    case "openai-compatible": {
      if (!config.baseURL) {
        throw new AIConfigError(
          `Provider "${config.provider}" requires a baseURL.`,
        );
      }
      const provider = createOpenAICompatible({
        name: config.provider,
        baseURL: config.baseURL,
        apiKey: config.apiKey ?? "ollama",
        headers: defaultHeaders,
        supportsStructuredOutputs: config.isGateway || config.provider !== "ollama",
        ...(customFetch ? { fetch: customFetch } : {}),
      });
      return {
        languageModel: (modelId) => provider.chatModel(modelId),
        embeddingModel: (modelId) => provider.embeddingModel(modelId),
      };
    }
  }
}
