import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Message,
  LanguageModelV4Prompt,
} from "@ai-sdk/provider";
import type { LanguageModelMiddleware } from "ai";

export interface TokenBudgetOptions {
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
}

function messageText(msg: LanguageModelV4Message): string {
  const content = msg.content as unknown;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (
          part &&
          typeof part === "object" &&
          "type" in part &&
          part.type === "text" &&
          "text" in part &&
          typeof part.text === "string"
        ) {
          return part.text;
        }
        return JSON.stringify(part);
      })
      .join("");
  }
  return "";
}

function estimateTokens(msg: LanguageModelV4Message): number {
  return Math.max(1, Math.ceil(messageText(msg).length / 4));
}

function trimPromptToBudget(
  prompt: LanguageModelV4Prompt,
  maxInputTokens: number,
): LanguageModelV4Prompt {
  const costs = prompt.map(estimateTokens);
  let systemTokens = 0;
  for (let i = 0; i < prompt.length; i++) {
    if (prompt[i].role === "system") {
      systemTokens += costs[i];
    }
  }

  const nonSystemBudget = Math.max(0, maxInputTokens - systemTokens);
  const keepNonSystem = new Set<number>();
  let used = 0;

  for (let i = prompt.length - 1; i >= 0; i--) {
    if (prompt[i].role === "system") continue;
    const cost = costs[i];
    if (used + cost > nonSystemBudget) {
      break;
    }
    keepNonSystem.add(i);
    used += cost;
  }

  const nextPrompt: LanguageModelV4Message[] = [];
  for (let i = 0; i < prompt.length; i++) {
    if (prompt[i].role === "system" || keepNonSystem.has(i)) {
      nextPrompt.push(prompt[i]);
    }
  }

  // Drop orphaned role: "tool" messages whose preceding assistant tool-call was trimmed.
  const sanitized: LanguageModelV4Message[] = [];
  let canKeepTool = false;
  for (const msg of nextPrompt) {
    if (msg.role === "system") {
      sanitized.push(msg);
      continue;
    }
    if (msg.role === "tool") {
      if (canKeepTool) {
        sanitized.push(msg);
      }
      continue;
    }
    canKeepTool = msg.role === "assistant";
    sanitized.push(msg);
  }
  return sanitized;
}

export function tokenBudget(
  options: TokenBudgetOptions = {},
): LanguageModelMiddleware {
  const { maxInputTokens, maxOutputTokens } = options;

  return {
    specificationVersion: "v4",

    async transformParams({ params }): Promise<LanguageModelV4CallOptions> {
      let nextParams = params;

      if (maxInputTokens !== undefined) {
        nextParams = {
          ...nextParams,
          prompt: trimPromptToBudget(nextParams.prompt, Math.max(0, maxInputTokens)),
        };
      }

      if (maxOutputTokens !== undefined) {
        const capped = Math.min(
          nextParams.maxOutputTokens ?? maxOutputTokens,
          maxOutputTokens,
        );
        nextParams = {
          ...nextParams,
          maxOutputTokens: capped,
        };
      }

      return nextParams;
    },
  };
}
