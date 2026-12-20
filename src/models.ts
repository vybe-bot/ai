import type { EmbeddingModel, LanguageModel } from "ai";
import { AIConfigError } from "./errors.js";
import { createFallbackLanguageModel, type FallbackCandidate } from "./fallback.js";
import {
  BUILT_IN_PROVIDERS,
  createProviderModelFactory,
  resolveAIConfig,
  resolveAIConfigs,
} from "./providers.js";
import type { CreateAIOptions, PublicAIConfig, ResolvedAIConfig } from "./types.js";
import { SDK_VERSION } from "./version.js";

export type AIModelTier = "fast" | "smart" | "vision" | "embed";

export interface VybeModelOptions {
  readonly fallback?: readonly (AIModelTier | (string & {}))[];
  readonly headers?: Record<string, string>;
}

export interface VybeModelInfo {
  readonly id: string;
  readonly kind: "chat" | "embedding";
  readonly supportsVision: boolean;
  readonly supportsTools: boolean;
  readonly contextWindow: number | null;
  readonly maxOutputTokens: number | null;
}

export interface VybeModelsClient {
  model(
    tierOrId?: AIModelTier | (string & {}),
    options?: VybeModelOptions,
  ): LanguageModel;
  embeddingModel(
    idOrOptions?:
      | string
      | {
          readonly tier?: AIModelTier | (string & {});
          readonly headers?: Record<string, string>;
        },
    options?: { readonly headers?: Record<string, string> },
  ): EmbeddingModel;
  credentials(): PublicAIConfig;
  models(): Promise<VybeModelInfo[]>;
}

const MODELS_CACHE_TTL_MS = 5 * 60 * 1000;
const modelsCache = new Map<
  string,
  { readonly expiresAt: number; readonly data: VybeModelInfo[] }
>();

export function _clearModelsCacheForTest(): void {
  modelsCache.clear();
}

export function isAIModelTier(value: string): value is AIModelTier {
  return (
    value === "fast" ||
    value === "smart" ||
    value === "vision" ||
    value === "embed"
  );
}

function resolveModelIdForConfig(
  config: ResolvedAIConfig,
  tierOrId: AIModelTier | string | undefined,
): string {
  if (!tierOrId) {
    return config.model;
  }
  if (isAIModelTier(tierOrId)) {
    if (config.isGateway) {
      return `vybebot/${tierOrId}`;
    }
    const def = BUILT_IN_PROVIDERS[config.provider];
    if (tierOrId === "smart") {
      return def?.smartModel ?? config.model;
    }
    if (tierOrId === "vision") {
      return def?.visionModel ?? config.model;
    }
    if (tierOrId === "embed") {
      return def?.defaultEmbeddingModel ?? config.embeddingModel ?? config.model;
    }
    return config.model;
  }
  return tierOrId;
}

function mergeDefaultHeaders(
  config: ResolvedAIConfig,
  baseHeaders?: Record<string, string>,
  callHeaders?: Record<string, string>,
): Record<string, string> | undefined {
  const merged: Record<string, string> = {
    ...baseHeaders,
    ...callHeaders,
  };
  if (config.isGateway) {
    const hasSdk = Object.keys(merged).some(
      (key) => key.toLowerCase() === "x-vybebot-sdk",
    );
    if (!hasSdk) {
      merged["X-VybeBot-SDK"] = `@vybebot/ai/${SDK_VERSION}`;
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

function normalizeGatewayModelItem(item: unknown): VybeModelInfo | null {
  if (!item || typeof item !== "object") return null;
  const obj = item as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id : undefined;
  if (!id) return null;

  const rawKind = obj.kind ?? obj.type;
  const kind: "chat" | "embedding" =
    rawKind === "embedding" || id.includes("embed") ? "embedding" : "chat";

  return {
    id,
    kind,
    supportsVision:
      typeof obj.supportsVision === "boolean"
        ? obj.supportsVision
        : typeof obj.supports_vision === "boolean"
          ? obj.supports_vision
          : id.includes("vision"),
    supportsTools:
      typeof obj.supportsTools === "boolean"
        ? obj.supportsTools
        : typeof obj.supports_tools === "boolean"
          ? obj.supports_tools
          : kind === "chat",
    contextWindow:
      typeof obj.contextWindow === "number"
        ? obj.contextWindow
        : typeof obj.context_window === "number"
          ? obj.context_window
          : null,
    maxOutputTokens:
      typeof obj.maxOutputTokens === "number"
        ? obj.maxOutputTokens
        : typeof obj.max_output_tokens === "number"
          ? obj.max_output_tokens
          : null,
  };
}

function byokModelsForConfigs(configs: readonly ResolvedAIConfig[]): VybeModelInfo[] {
  const result: VybeModelInfo[] = [];
  const seen = new Set<string>();
  for (const config of configs) {
    const def = BUILT_IN_PROVIDERS[config.provider];
    const chatIds = new Set<string>([config.model]);
    if (def?.smartModel) chatIds.add(def.smartModel);
    if (def?.visionModel) chatIds.add(def.visionModel);

    for (const id of chatIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      result.push({
        id,
        kind: "chat",
        supportsVision: id === def?.visionModel || id.includes("vision") || id.includes("gpt-4o") || id.includes("gemini") || id.includes("claude"),
        supportsTools: true,
        contextWindow: null,
        maxOutputTokens: null,
      });
    }

    if (config.supportsEmbeddings && config.embeddingModel && !seen.has(config.embeddingModel)) {
      seen.add(config.embeddingModel);
      result.push({
        id: config.embeddingModel,
        kind: "embedding",
        supportsVision: false,
        supportsTools: false,
        contextWindow: null,
        maxOutputTokens: null,
      });
    }
  }
  return result;
}

export interface CreateVybeModelsOptions extends CreateAIOptions {
  readonly onCreditsRemaining?: (credits: number) => void;
}

function makeCreditsFetch(
  config: ResolvedAIConfig,
  onCreditsRemaining?: (credits: number) => void,
): typeof globalThis.fetch | undefined {
  if (!config.isGateway || !onCreditsRemaining) return undefined;
  return async (input, init) => {
    const response = await globalThis.fetch(input, init);
    const raw = response.headers.get("x-vybebot-credits-remaining");
    if (raw !== null) {
      const parsed = Number.parseFloat(raw);
      if (Number.isFinite(parsed)) {
        onCreditsRemaining(parsed);
      }
    }
    return response;
  };
}

export function createVybeModels(options: CreateVybeModelsOptions = {}): VybeModelsClient {
  return {
    model(tierOrId, callOpts = {}) {
      const configs = resolveAIConfigs(options);
      const targets: Array<AIModelTier | string | undefined> = [
        tierOrId,
        ...(callOpts.fallback ?? []),
      ];

      const candidates: FallbackCandidate[] = [];
      const seen = new Set<string>();

      for (const target of targets) {
        if (target === undefined || isAIModelTier(target)) {
          for (const config of configs) {
            const resolvedId = resolveModelIdForConfig(config, target);
            const key = `${config.provider}:${resolvedId}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const headers = mergeDefaultHeaders(config, options.headers, callOpts.headers);
            const factory = createProviderModelFactory(
              config,
              headers,
              makeCreditsFetch(config, options.onCreditsRemaining),
            );
            candidates.push({
              id: resolvedId,
              model: factory.languageModel(resolvedId),
            });
          }
        } else {
          const primary = configs[0];
          const key = `${primary.provider}:${target}`;
          if (seen.has(key)) continue;
          seen.add(key);
          const headers = mergeDefaultHeaders(primary, options.headers, callOpts.headers);
          const factory = createProviderModelFactory(
            primary,
            headers,
            makeCreditsFetch(primary, options.onCreditsRemaining),
          );
          candidates.push({
            id: target,
            model: factory.languageModel(target),
          });
        }
      }

      return createFallbackLanguageModel(candidates);
    },

    embeddingModel(idOrOptions, callOpts = {}) {
      const config = resolveAIConfig(options);
      if (!config.supportsEmbeddings) {
        throw new AIConfigError(
          `Provider "${config.provider}" does not support embeddings.`,
        );
      }
      const id =
        typeof idOrOptions === "string"
          ? idOrOptions
          : idOrOptions?.tier;
      const mergedCallOpts =
        typeof idOrOptions === "object" && idOrOptions !== null
          ? { headers: { ...idOrOptions.headers, ...callOpts.headers } }
          : callOpts;
      const resolvedTierId =
        id === "embed"
          ? config.isGateway
            ? "vybebot/embed"
            : (BUILT_IN_PROVIDERS[config.provider]?.defaultEmbeddingModel ??
                config.embeddingModel)
          : id;
      const modelId = resolvedTierId ?? config.embeddingModel;
      if (!modelId) {
        throw new AIConfigError(
          `No embedding model configured for provider "${config.provider}". Pass an embedding model id.`,
        );
      }
      const headers = mergeDefaultHeaders(config, options.headers, mergedCallOpts.headers);
      return createProviderModelFactory(
        config,
        headers,
        makeCreditsFetch(config, options.onCreditsRemaining),
      ).embeddingModel(modelId);
    },

    credentials(): PublicAIConfig {
      const resolved = resolveAIConfig(options);
      return {
        baseURL: resolved.baseURL,
        apiKey: resolved.apiKey,
        model: resolved.model,
        provider: resolved.provider,
      };
    },

    async models(): Promise<VybeModelInfo[]> {
      const configs = resolveAIConfigs(options);
      const primary = configs[0];

      if (!primary.isGateway || !primary.baseURL) {
        return byokModelsForConfigs(configs);
      }

      const cacheKey = `${primary.baseURL}:${primary.apiKey ?? ""}`;
      const cached = modelsCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        return cached.data;
      }

      const base = primary.baseURL.replace(/\/+$/, "");
      const headers: Record<string, string> = {
        "X-VybeBot-SDK": `@vybebot/ai/${SDK_VERSION}`,
      };
      if (primary.apiKey) {
        headers.Authorization = `Bearer ${primary.apiKey}`;
      }

      const response = await fetch(`${base}/models`, {
        method: "GET",
        headers,
      });

      if (!response.ok) {
        throw new Error(
          `Failed to fetch gateway models (${response.status} ${response.statusText})`,
        );
      }

      const payload = (await response.json()) as { data?: unknown[] } | unknown[];
      const rawList = Array.isArray(payload)
        ? payload
        : Array.isArray(payload?.data)
          ? payload.data
          : [];

      const normalized = rawList
        .map(normalizeGatewayModelItem)
        .filter((item): item is VybeModelInfo => item !== null);

      modelsCache.set(cacheKey, {
        expiresAt: Date.now() + MODELS_CACHE_TTL_MS,
        data: normalized,
      });

      return normalized;
    },
  };
}

export const vybe: VybeModelsClient = createVybeModels();
