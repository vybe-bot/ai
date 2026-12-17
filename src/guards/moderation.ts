import type {
  JSONObject,
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4Prompt,
  LanguageModelV4StreamPart,
  SharedV4ProviderMetadata,
} from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";
import { ai as defaultAI } from "../client.js";
import { AIRequestError } from "../errors.js";
import type { AIClient } from "../types.js";

export type ModerationAction = "flag" | "block";

export type ModerationClassifyFn = (
  text: string,
  categories: readonly string[],
) => Promise<string | { readonly label: string; readonly confidence?: number }>;

export interface ModerationOptions {
  readonly categories?: readonly string[];
  readonly action?: ModerationAction;
  readonly classifyFn?: ModerationClassifyFn;
  readonly ai?: Pick<AIClient, "classify">;
}

const DEFAULT_CATEGORIES: readonly string[] = [
  "safe",
  "harassment",
  "hate",
  "self_harm",
  "sexual",
  "violence",
];

function extractLatestUserText(prompt: LanguageModelV4Prompt): string {
  for (let i = prompt.length - 1; i >= 0; i--) {
    const msg = prompt[i];
    if (msg.role !== "user") continue;
    const content = msg.content as unknown;
    if (typeof content === "string") {
      return content;
    }
    if (Array.isArray(content)) {
      const texts: string[] = [];
      for (const part of content) {
        if (
          part &&
          typeof part === "object" &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
        ) {
          texts.push(part.text);
        }
      }
      return texts.join("\n");
    }
  }
  return "";
}

function attachModerationMetadata(
  existing: SharedV4ProviderMetadata | undefined,
  category: string,
  confidence: number | undefined,
): SharedV4ProviderMetadata {
  const prevVybebot =
    existing?.vybebot && typeof existing.vybebot === "object" && !Array.isArray(existing.vybebot)
      ? (existing.vybebot as JSONObject)
      : {};
  return {
    ...(existing ?? {}),
    vybebot: {
      ...prevVybebot,
      moderation: {
        flagged: true,
        category,
        ...(confidence !== undefined ? { confidence } : {}),
      },
    },
  };
}

export function moderation(
  options: ModerationOptions = {},
): LanguageModelMiddleware {
  const action: ModerationAction = options.action ?? "flag";
  const rawCategories = options.categories ?? DEFAULT_CATEGORIES;
  const categories = rawCategories.includes("safe")
    ? [...rawCategories]
    : ["safe", ...rawCategories];

  async function inspect(
    params: LanguageModelV4CallOptions,
  ): Promise<{ category: string; confidence?: number } | null> {
    const userText = extractLatestUserText(params.prompt);
    if (!userText.trim()) return null;

    const classification = options.classifyFn
      ? await options.classifyFn(userText, categories)
      : await (options.ai ?? defaultAI).classify(userText, categories, {
          model: "fast",
        });

    const label =
      typeof classification === "string" ? classification : classification.label;
    const confidence =
      typeof classification === "string" ? undefined : classification.confidence;

    if (label === "safe") {
      return null;
    }

    if (action === "block") {
      throw new AIRequestError(`Content flagged by moderation: ${label}`, {
        reason: "bad_request",
        code: "moderation_flagged",
      });
    }

    return { category: label, confidence };
  }

  return {
    specificationVersion: "v4",

    async wrapGenerate({ doGenerate, params }) {
      const flagged = await inspect(params);
      const result: LanguageModelV4GenerateResult = await doGenerate();
      if (!flagged) {
        return result;
      }
      return {
        ...result,
        providerMetadata: attachModerationMetadata(
          result.providerMetadata,
          flagged.category,
          flagged.confidence,
        ),
      };
    },

    async wrapStream({ doStream, params }) {
      const flagged = await inspect(params);
      const streamResult = await doStream();
      if (!flagged) {
        return streamResult;
      }

      const transform = new TransformStream<
        LanguageModelV4StreamPart,
        LanguageModelV4StreamPart
      >({
        transform(chunk, controller) {
          if (chunk.type === "finish") {
            controller.enqueue({
              ...chunk,
              providerMetadata: attachModerationMetadata(
                chunk.providerMetadata,
                flagged.category,
                flagged.confidence,
              ),
            });
            return;
          }
          controller.enqueue(chunk);
        },
      });

      return {
        ...streamResult,
        stream: streamResult.stream.pipeThrough(transform),
      };
    },
  };
}
