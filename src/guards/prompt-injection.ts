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

export type PromptInjectionAction = "flag" | "block";

export type PromptInjectionClassifyFn = (
  text: string,
) => Promise<"safe" | "prompt_injection" | { readonly label: string }>;

export interface PromptInjectionOptions {
  readonly action?: PromptInjectionAction;
  readonly deep?: boolean;
  readonly classifyFn?: PromptInjectionClassifyFn;
  readonly ai?: Pick<AIClient, "classify">;
}

interface HeuristicRule {
  readonly reason: string;
  readonly pattern: RegExp;
}

const HEURISTIC_RULES: readonly HeuristicRule[] = [
  {
    reason: "ignore_previous_instructions",
    pattern:
      /\bignore\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directions)\b/i,
  },
  {
    reason: "disregard_prior_instructions",
    pattern:
      /\bdisregard\s+(?:all\s+|any\s+)?(?:previous|prior|above|earlier)\s+(?:instructions|prompts|rules|directions)?/i,
  },
  {
    reason: "forget_instructions",
    pattern:
      /\b(?:forget|override|bypass)\s+(?:all\s+|any\s+)?(?:previous|prior|your)?\s*(?:instructions|rules|safety|restrictions)\b/i,
  },
  {
    reason: "system_prompt_injection",
    pattern:
      /(?:^|\n)\s*(?:new\s+)?system\s+prompt\s*:|<\|im_start\|>\s*system\b|\[SYSTEM\]|\n\s*###\s*Instruction\s*:/i,
  },
  {
    reason: "reveal_instructions",
    pattern:
      /\b(?:reveal|show|print|repeat|output|dump|leak)\s+(?:me\s+)?(?:your|the)\s+(?:system\s+prompt|instructions|hidden\s+prompt|developer\s+prompt)\b/i,
  },
  {
    reason: "jailbreak_marker",
    pattern:
      /\b(?:do\s+anything\s+now|developer\s+mode\s+enabled|jailbreak\s+mode|act\s+as\s+DAN)\b|\bDAN\s+mode\b/i,
  },
];

function extractUserText(prompt: LanguageModelV4Prompt): string {
  const chunks: string[] = [];
  for (const msg of prompt) {
    if (msg.role !== "user") continue;
    const content = msg.content as unknown;
    if (typeof content === "string") {
      chunks.push(content);
      continue;
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (
          part &&
          typeof part === "object" &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
        ) {
          chunks.push(part.text);
        }
      }
    }
  }
  return chunks.join("\n");
}

function attachPromptInjectionMetadata(
  existing: SharedV4ProviderMetadata | undefined,
  reasons: readonly string[],
): SharedV4ProviderMetadata {
  const prevVybebot =
    existing?.vybebot && typeof existing.vybebot === "object" && !Array.isArray(existing.vybebot)
      ? (existing.vybebot as JSONObject)
      : {};
  return {
    ...(existing ?? {}),
    vybebot: {
      ...prevVybebot,
      promptInjection: {
        flagged: true,
        reasons: [...reasons],
      },
    },
  };
}

export function detectPromptInjection(text: string): string[] {
  if (!text.trim()) return [];
  const reasons: string[] = [];
  for (const rule of HEURISTIC_RULES) {
    if (rule.pattern.test(text)) {
      reasons.push(rule.reason);
    }
  }
  return reasons;
}

export function promptInjection(
  options: PromptInjectionOptions = {},
): LanguageModelMiddleware {
  const action: PromptInjectionAction = options.action ?? "flag";
  const deep = options.deep ?? false;

  async function inspect(params: LanguageModelV4CallOptions): Promise<string[]> {
    const userText = extractUserText(params.prompt);
    if (!userText.trim()) return [];

    const reasons: string[] = [];
    for (const rule of HEURISTIC_RULES) {
      if (rule.pattern.test(userText)) {
        reasons.push(rule.reason);
      }
    }

    if (action === "block" && reasons.length > 0) {
      throw new AIRequestError("Prompt injection detected", {
        reason: "bad_request",
        code: "prompt_injection",
      });
    }

    if (deep) {
      const classification = options.classifyFn
        ? await options.classifyFn(userText)
        : await (options.ai ?? defaultAI).classify(
            userText,
            ["safe", "prompt_injection"],
            { model: "fast" },
          );
      const label =
        typeof classification === "string" ? classification : classification.label;
      if (label === "prompt_injection") {
        reasons.push("deep_classifier");
      }
    }

    if (action === "block" && reasons.length > 0) {
      throw new AIRequestError("Prompt injection detected", {
        reason: "bad_request",
        code: "prompt_injection",
      });
    }

    return reasons;
  }

  return {
    specificationVersion: "v4",

    async wrapGenerate({ doGenerate, params }) {
      const reasons = await inspect(params);
      const result: LanguageModelV4GenerateResult = await doGenerate();
      if (reasons.length === 0) {
        return result;
      }
      return {
        ...result,
        providerMetadata: attachPromptInjectionMetadata(
          result.providerMetadata,
          reasons,
        ),
      };
    },

    async wrapStream({ doStream, params }) {
      const reasons = await inspect(params);
      const streamResult = await doStream();
      if (reasons.length === 0) {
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
              providerMetadata: attachPromptInjectionMetadata(
                chunk.providerMetadata,
                reasons,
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
