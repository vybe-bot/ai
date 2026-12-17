import type { LanguageModelV4, LanguageModelV4CallOptions, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { LanguageModel } from "ai";
import { mapAISDKError } from "./errors.js";
import type { AIErrorReason } from "./types.js";

const FALLBACK_REASONS: ReadonlySet<AIErrorReason> = new Set([
  "model_unavailable",
  "rate_limited",
  "upstream",
]);

export interface FallbackCandidate {
  readonly id: string;
  readonly model: LanguageModel;
}

function isObjectLanguageModel(model: LanguageModel): model is LanguageModelV4 {
  return typeof model === "object" && model !== null && "doGenerate" in model;
}

function isContentStreamPart(part: LanguageModelV4StreamPart): boolean {
  switch (part.type) {
    case "text-delta":
      return part.delta.length > 0;
    case "reasoning-delta":
      return part.delta.length > 0;
    case "tool-call":
    case "file":
      return true;
    default:
      return false;
  }
}

export function createFallbackLanguageModel(
  candidates: readonly FallbackCandidate[],
): LanguageModel {
  if (candidates.length === 0) {
    throw new Error("createFallbackLanguageModel requires at least one candidate");
  }
  if (candidates.length === 1) {
    return candidates[0].model;
  }

  const first = candidates[0].model;
  if (!isObjectLanguageModel(first)) {
    return first;
  }

  return {
    specificationVersion: "v4",
    provider: first.provider,
    modelId: first.modelId,
    get supportedUrls() {
      return first.supportedUrls;
    },

    async doGenerate(options: LanguageModelV4CallOptions) {
      let lastError: unknown;
      for (let i = 0; i < candidates.length; i++) {
        const current = candidates[i];
        if (!isObjectLanguageModel(current.model)) {
          throw new Error(`Fallback model "${current.id}" is not an instantiated LanguageModel`);
        }
        try {
          return await current.model.doGenerate(options);
        } catch (error) {
          lastError = error;
          const mapped = mapAISDKError(error);
          const next = candidates[i + 1];
          if (next && FALLBACK_REASONS.has(mapped.reason)) {
            console.warn(
              `[@vybebot/ai] fallback from ${current.id} to ${next.id} (${mapped.reason})`,
            );
            continue;
          }
          throw error;
        }
      }
      throw lastError;
    },

    async doStream(options: LanguageModelV4CallOptions) {
      for (let i = 0; i < candidates.length; i++) {
        const current = candidates[i];
        if (!isObjectLanguageModel(current.model)) {
          throw new Error(`Fallback model "${current.id}" is not an instantiated LanguageModel`);
        }
        try {
          const initial = await current.model.doStream(options);
          if (i === candidates.length - 1) {
            return initial;
          }

          // Buffer metadata chunks until either content starts or an error occurs before output.
          const reader = initial.stream.getReader();
          const buffered: LanguageModelV4StreamPart[] = [];
          let startedOutput = false;
          let fallbackError: unknown;

          while (true) {
            let step: ReadableStreamReadResult<LanguageModelV4StreamPart>;
            try {
              step = await reader.read();
            } catch (readError) {
              fallbackError = readError;
              break;
            }
            if (step.done) {
              break;
            }
            const part = step.value;
            if (part.type === "error") {
              fallbackError = part.error;
              break;
            }
            buffered.push(part);
            if (isContentStreamPart(part)) {
              startedOutput = true;
              break;
            }
            if (part.type === "finish") {
              break;
            }
          }

          if (fallbackError !== undefined && !startedOutput) {
            await reader.cancel().catch(() => {});
            const mapped = mapAISDKError(fallbackError);
            const next = candidates[i + 1];
            if (next && FALLBACK_REASONS.has(mapped.reason)) {
              console.warn(
                `[@vybebot/ai] fallback from ${current.id} to ${next.id} (${mapped.reason})`,
              );
              continue;
            }
            throw fallbackError;
          }

          const stream = new ReadableStream<LanguageModelV4StreamPart>({
            start(controller) {
              for (const part of buffered) {
                controller.enqueue(part);
              }
            },
            async pull(controller) {
              try {
                const { done, value } = await reader.read();
                if (done) {
                  controller.close();
                } else {
                  controller.enqueue(value);
                }
              } catch (err) {
                controller.error(err);
              }
            },
            cancel(reason) {
              return reader.cancel(reason);
            },
          });

          return {
            ...initial,
            stream,
          };
        } catch (error) {
          const mapped = mapAISDKError(error);
          const next = candidates[i + 1];
          if (next && FALLBACK_REASONS.has(mapped.reason)) {
            console.warn(
              `[@vybebot/ai] fallback from ${current.id} to ${next.id} (${mapped.reason})`,
            );
            continue;
          }
          throw error;
        }
      }

      throw new Error("Exhausted all fallback models");
    },
  };
}
