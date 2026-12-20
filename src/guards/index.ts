import {
  moderation,
  type ModerationAction,
  type ModerationClassifyFn,
  type ModerationOptions,
} from "./moderation.js";
import {
  detectPromptInjection,
  promptInjection,
  type PromptInjectionAction,
  type PromptInjectionClassifyFn,
  type PromptInjectionOptions,
} from "./prompt-injection.js";
import { redactSecrets } from "./redact-secrets.js";
import {
  scrubSystemPrompt,
  type ScrubSystemPromptAction,
  type ScrubSystemPromptOptions,
} from "./scrub-system-prompt.js";
import { tokenBudget, type TokenBudgetOptions } from "./token-budget.js";

export const guards = {
  promptInjection,
  redactSecrets,
  scrubSystemPrompt,
  moderation,
  tokenBudget,
} as const;

export {
  detectPromptInjection,
  promptInjection,
  redactSecrets,
  scrubSystemPrompt,
  moderation,
  tokenBudget,
  type PromptInjectionAction,
  type PromptInjectionClassifyFn,
  type PromptInjectionOptions,
  type ScrubSystemPromptAction,
  type ScrubSystemPromptOptions,
  type ModerationAction,
  type ModerationClassifyFn,
  type ModerationOptions,
  type TokenBudgetOptions,
};
