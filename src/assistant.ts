import type { LanguageModel, LanguageModelMiddleware, ModelMessage } from "ai";
import { createBudget, type Budget } from "./budget.js";
import { ai } from "./client.js";
import { createCooldown } from "./cooldown.js";
import { aiErrorMessage, AIRequestError, mapAISDKError } from "./errors.js";
import {
  moderation,
  promptInjection,
  redactSecrets,
  scrubSystemPrompt,
  tokenBudget,
} from "./guards/index.js";
import {
  createKnowledge,
  type Knowledge,
  type KnowledgeOptions,
} from "./knowledge.js";
import {
  createMemoryV2,
  withThreadLock,
  type AIMemoryV2,
  type AIMemoryV2Options,
} from "./memory-v2.js";
import { createVybeModels, type AIModelTier } from "./models.js";
import { splitMessage } from "./split.js";
import type { AIStore } from "./store/index.js";
import { memoryStore } from "./store/memory-store.js";
import { sqliteStore } from "./store/sqlite.js";
import type {
  AIClient,
  AIContentPart,
  AICooldown,
  AIErrorReason,
  AIExecutableToolDefinition,
  AIModelInput,
  AISplitTarget,
  AIToolApprovalRequest,
  AIToolApprovalResponse,
  AIUsage,
} from "./types.js";

export type AssistantGuardName =
  | "promptInjection"
  | "redactSecrets"
  | "scrubSystemPrompt"
  | "moderation"
  | "tokenBudget";

export type AssistantModelConfig =
  | AIModelInput
  | {
      readonly tier: AIModelTier | (string & {});
      readonly fallback?: readonly (AIModelTier | (string & {}))[];
    };

export interface AssistantUser {
  readonly id: string;
  readonly name?: string;
}

export interface AssistantContext {
  readonly thread: string;
  readonly user: AssistantUser;
  readonly guildId?: string;
  readonly locale?: string;
  readonly context?: Record<string, unknown>;
}

export interface AssistantMemoryConfig
  extends Omit<AIMemoryV2Options, "thread" | "user"> {
  readonly scope?: "channel" | "user" | ((ctx: AssistantContext) => string);
}

export interface AssistantKnowledgeConfig
  extends Omit<KnowledgeOptions, "namespace"> {
  readonly namespace: string | ((ctx: AssistantContext) => string);
}

export interface AssistantLimitsConfig {
  readonly perMinute?: number;
  readonly perUserDaily?: number;
  readonly perGuildDaily?: number;
  readonly perUserTokensDaily?: number;
}

export interface AssistantReply {
  readonly text: string;
  readonly chunks: (target?: AISplitTarget) => string[];
  readonly pendingApprovals: readonly AIToolApprovalRequest[];
  readonly usage: AIUsage;
  readonly error?: AIErrorReason;
}

export interface AssistantHooks {
  readonly beforeReply?: (
    ctx: AssistantContext,
    input: AssistantRespondInput,
  ) =>
    | Promise<void | { readonly text?: string; readonly system?: string; readonly cancel?: string }>
    | void
    | { readonly text?: string; readonly system?: string; readonly cancel?: string };
  readonly afterReply?: (
    ctx: AssistantContext,
    reply: AssistantReply,
  ) => Promise<void> | void;
  readonly onApproval?: (
    ctx: AssistantContext,
    approvals: readonly AIToolApprovalRequest[],
  ) => Promise<void> | void;
  readonly onError?: (error: unknown, ctx: AssistantContext) => Promise<void> | void;
}

export interface AssistantConfig {
  readonly persona: string | ((ctx: AssistantContext) => string | Promise<string>);
  readonly model?: AssistantModelConfig;
  readonly store?: AIStore;
  readonly persistentDataDir?: string;
  readonly memory?: false | AIMemoryV2 | AssistantMemoryConfig;
  readonly knowledge?: false | Knowledge | AssistantKnowledgeConfig;
  readonly tools?:
    | Record<string, AIExecutableToolDefinition<any, any>>
    | ((
        ctx: AssistantContext,
      ) =>
        | Record<string, AIExecutableToolDefinition<any, any>>
        | Promise<Record<string, AIExecutableToolDefinition<any, any>>>);
  readonly guards?: readonly (AssistantGuardName | LanguageModelMiddleware)[];
  readonly limits?: AssistantLimitsConfig;
  readonly locale?: "auto" | string;
  readonly maxSteps?: number;
  readonly hooks?: AssistantHooks;
  readonly client?: AIClient;
}

export interface AssistantRespondInput {
  readonly thread: string;
  readonly user: AssistantUser;
  readonly text: string;
  readonly images?: readonly (string | URL | Uint8Array)[];
  readonly locale?: string;
  readonly guildId?: string;
  readonly context?: Record<string, unknown>;
}

export interface AssistantResumeInput {
  readonly thread: string;
  readonly approvals: readonly AIToolApprovalResponse[];
  readonly user?: AssistantUser;
  readonly locale?: string;
  readonly guildId?: string;
  readonly context?: Record<string, unknown>;
}

export interface Assistant {
  respond(input: AssistantRespondInput): Promise<AssistantReply>;
  resume(input: AssistantResumeInput): Promise<AssistantReply>;
  readonly model: LanguageModel | undefined;
  memory(thread: string, user?: string): AIMemoryV2 | null;
  readonly knowledge: Knowledge | null;
  tools(
    ctx: AssistantContext,
  ): Promise<Record<string, AIExecutableToolDefinition<any, any>>>;
}

const ZERO_USAGE: AIUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

function isAIMemoryV2Instance(val: unknown): val is AIMemoryV2 {
  return (
    typeof val === "object" &&
    val !== null &&
    "load" in val &&
    "append" in val &&
    "lock" in val
  );
}

function isKnowledgeInstance(val: unknown): val is Knowledge {
  return (
    typeof val === "object" &&
    val !== null &&
    "search" in val &&
    "asTool" in val
  );
}

function resolveGuard(
  entry: AssistantGuardName | LanguageModelMiddleware,
): LanguageModelMiddleware {
  if (typeof entry !== "string") return entry;
  switch (entry) {
    case "promptInjection":
      return promptInjection();
    case "redactSecrets":
      return redactSecrets();
    case "scrubSystemPrompt":
      return scrubSystemPrompt();
    case "moderation":
      return moderation();
    case "tokenBudget":
      return tokenBudget();
  }
}

function resolveModelInput(
  configModel: AssistantModelConfig | undefined,
): AIModelInput | undefined {
  if (!configModel) return undefined;
  if (typeof configModel === "string") return configModel;
  if (typeof configModel === "object" && "tier" in configModel) {
    try {
      return createVybeModels().model(configModel.tier, {
        fallback: configModel.fallback,
      });
    } catch {
      return configModel.tier;
    }
  }
  return configModel;
}

function buildUserMessage(input: AssistantRespondInput): ModelMessage {
  if (!input.images || input.images.length === 0) {
    return { role: "user", content: input.text };
  }
  const parts: Array<
    | { type: "text"; text: string }
    | { type: "image"; image: string | URL | Uint8Array }
  > = [{ type: "text", text: input.text }];
  for (const img of input.images) {
    parts.push({ type: "image", image: img });
  }
  return { role: "user", content: parts };
}

function makeReply(
  text: string,
  opts: {
    readonly pendingApprovals?: readonly AIToolApprovalRequest[];
    readonly usage?: AIUsage;
    readonly error?: AIErrorReason;
  } = {},
): AssistantReply {
  return {
    text,
    chunks: (target: AISplitTarget = "discord") => splitMessage(text, target),
    pendingApprovals: opts.pendingApprovals ?? [],
    usage: opts.usage ?? ZERO_USAGE,
    ...(opts.error ? { error: opts.error } : {}),
  };
}

interface PendingRunState {
  readonly resolvedThread: string;
  readonly messages: ModelMessage[];
  readonly userMsg: ModelMessage;
  readonly user: AssistantUser;
  readonly systemPrompt: string;
  readonly guildId?: string;
  readonly locale?: string;
  readonly context?: Record<string, unknown>;
}

export function createAssistant(config: AssistantConfig): Assistant {
  const client = config.client ?? ai;
  const resolvedStore: AIStore =
    config.store ??
    (config.persistentDataDir || process.env.PERSISTENT_DATA_DIR
      ? sqliteStore({ persistentDataDir: config.persistentDataDir })
      : memoryStore());

  const middlewares: LanguageModelMiddleware[] = (config.guards ?? []).map(
    resolveGuard,
  );

  const cooldown: AICooldown | undefined =
    config.limits?.perMinute !== undefined ? createCooldown() : undefined;

  const budgetInstance: Budget | undefined =
    config.limits &&
    (config.limits.perUserDaily !== undefined ||
      config.limits.perGuildDaily !== undefined ||
      config.limits.perUserTokensDaily !== undefined)
      ? createBudget({
          store: resolvedStore.usage,
          perUserDaily: config.limits.perUserDaily,
          perGuildDaily: config.limits.perGuildDaily,
          perUserTokensDaily: config.limits.perUserTokensDaily,
        })
      : undefined;

  let staticKnowledge: Knowledge | null = null;
  const dynamicKnowledgeCache = new Map<string, Knowledge>();

  if (config.knowledge !== false && config.knowledge !== undefined) {
    if (isKnowledgeInstance(config.knowledge)) {
      staticKnowledge = config.knowledge;
    } else if (typeof config.knowledge.namespace === "string") {
      staticKnowledge = createKnowledge({
        store: resolvedStore,
        ...config.knowledge,
        namespace: config.knowledge.namespace,
      });
    }
  }

  function getKnowledgeForContext(ctx: AssistantContext): Knowledge | null {
    if (config.knowledge === false || config.knowledge === undefined) {
      return null;
    }
    if (staticKnowledge) return staticKnowledge;
    if (isKnowledgeInstance(config.knowledge)) return config.knowledge;
    const ns =
      typeof config.knowledge.namespace === "function"
        ? config.knowledge.namespace(ctx)
        : config.knowledge.namespace;
    let kb = dynamicKnowledgeCache.get(ns);
    if (!kb) {
      kb = createKnowledge({
        store: resolvedStore,
        ...config.knowledge,
        namespace: ns,
      });
      dynamicKnowledgeCache.set(ns, kb);
    }
    return kb;
  }

  function resolveThreadId(ctx: AssistantContext): string {
    if (
      config.memory &&
      typeof config.memory === "object" &&
      !isAIMemoryV2Instance(config.memory) &&
      config.memory.scope
    ) {
      if (typeof config.memory.scope === "function") {
        return config.memory.scope(ctx);
      }
      if (config.memory.scope === "user") {
        return ctx.user.id;
      }
    }
    return ctx.thread;
  }

  function getMemory(thread: string, user?: string): AIMemoryV2 | null {
    if (config.memory === false) return null;
    if (isAIMemoryV2Instance(config.memory)) return config.memory;
    const memOpts = config.memory ?? {};
    return createMemoryV2({
      store: resolvedStore,
      ...memOpts,
      thread,
      user: user ?? thread,
    });
  }

  async function resolveToolsForContext(
    ctx: AssistantContext,
    mem: AIMemoryV2 | null,
  ): Promise<Record<string, AIExecutableToolDefinition<any, any>>> {
    const userTools =
      typeof config.tools === "function"
        ? await config.tools(ctx)
        : config.tools ?? {};

    const combined: Record<string, AIExecutableToolDefinition<any, any>> = {
      ...userTools,
    };

    const kb = getKnowledgeForContext(ctx);
    if (kb && !combined.search_knowledge) {
      combined.search_knowledge = kb.asTool();
    }

    if (
      mem &&
      config.memory &&
      typeof config.memory === "object" &&
      !isAIMemoryV2Instance(config.memory) &&
      config.memory.profile &&
      !combined.update_user_profile
    ) {
      combined.update_user_profile = mem.profileTool();
    }

    return combined;
  }

  function effectiveLocale(inputLocale?: string): string {
    if (inputLocale) return inputLocale;
    if (config.locale && config.locale !== "auto") return config.locale;
    return "en";
  }

  const pendingRuns = new Map<string, PendingRunState>();

  async function respond(input: AssistantRespondInput): Promise<AssistantReply> {
    const guildId =
      input.guildId ??
      (typeof input.context?.guildId === "string"
        ? input.context.guildId
        : undefined);
    const ctx: AssistantContext = {
      thread: input.thread,
      user: input.user,
      guildId,
      locale: input.locale,
      context: input.context,
    };
    const locale = effectiveLocale(input.locale);

    // 1. Rate-limit & budget checks before acquiring lock or calling model.
    if (
      cooldown &&
      config.limits?.perMinute !== undefined &&
      !cooldown.allow(input.user.id, { perMinute: config.limits.perMinute })
    ) {
      return makeReply(
        aiErrorMessage(
          new AIRequestError("Cooldown active", {
            reason: "rate_limited",
            code: "rate_limited",
          }),
          { locale, audience: "member" },
        ),
        { error: "rate_limited" },
      );
    }

    if (budgetInstance) {
      const check = await budgetInstance.check({
        user: input.user.id,
        guild: guildId,
      });
      if (!check.ok) {
        return makeReply(
          aiErrorMessage(
            new AIRequestError("Daily budget reached", {
              reason: "rate_limited",
              code: "rate_limited",
            }),
            { locale, audience: "member" },
          ),
          { error: "rate_limited" },
        );
      }
    }

    const resolvedThread = resolveThreadId(ctx);

    return withThreadLock(resolvedThread, async () => {
      try {
        let userText = input.text;
        let extraSystem: string | undefined;

        if (config.hooks?.beforeReply) {
          const hookRes = await config.hooks.beforeReply(ctx, input);
          if (hookRes?.cancel !== undefined) {
            const reply = makeReply(hookRes.cancel);
            await config.hooks.afterReply?.(ctx, reply);
            return reply;
          }
          if (hookRes?.text !== undefined) userText = hookRes.text;
          if (hookRes?.system !== undefined) extraSystem = hookRes.system;
        }

        const mem = getMemory(resolvedThread, input.user.id);
        const history = mem ? await mem.load() : [];

        const personaText =
          typeof config.persona === "function"
            ? await config.persona(ctx)
            : config.persona;

        const profileText =
          mem &&
          config.memory &&
          typeof config.memory === "object" &&
          !isAIMemoryV2Instance(config.memory) &&
          config.memory.profile
            ? await mem.profileText()
            : "";

        const kb = getKnowledgeForContext(ctx);
        const kbHint = kb
          ? "You have access to the `search_knowledge` tool. Use it to look up facts or documentation when relevant."
          : "";

        const localeInstruction =
          config.locale === "auto" && input.locale
            ? `Respond in the user's locale (${input.locale}) unless they ask for another language.`
            : config.locale && config.locale !== "auto"
              ? `Respond in locale ${config.locale}.`
              : "";

        const systemPrompt = [
          personaText,
          profileText,
          kbHint,
          localeInstruction,
          extraSystem,
        ]
          .filter(Boolean)
          .join("\n\n");

        const userMsg = buildUserMessage({ ...input, text: userText });
        const tools = await resolveToolsForContext(ctx, mem);

        const runResult = await client.run({
          model: resolveModelInput(config.model),
          system: systemPrompt || undefined,
          messages: [...history, userMsg],
          ...(Object.keys(tools).length > 0 ? { tools } : {}),
          ...(middlewares.length > 0 ? { use: middlewares } : {}),
          maxSteps: config.maxSteps,
        });

        if (runResult.pendingApprovals.length > 0) {
          pendingRuns.set(input.thread, {
            resolvedThread,
            messages: runResult.messages,
            userMsg,
            user: input.user,
            systemPrompt,
            guildId,
            locale: input.locale,
            context: input.context,
          });
          await config.hooks?.onApproval?.(ctx, runResult.pendingApprovals);
          const reply = makeReply(
            runResult.text || "This action requires approval before continuing.",
            {
              pendingApprovals: runResult.pendingApprovals,
              usage: runResult.usage,
            },
          );
          await config.hooks?.afterReply?.(ctx, reply);
          return reply;
        }

        if (mem) {
          await mem.append([userMsg, ...runResult.messages], {
            author: input.user,
          });
        }
        if (budgetInstance) {
          await budgetInstance.record({
            user: input.user.id,
            guild: guildId,
            usage: runResult.usage,
          });
        }

        const reply = makeReply(runResult.text, { usage: runResult.usage });
        await config.hooks?.afterReply?.(ctx, reply);
        return reply;
      } catch (err) {
        const mapped = mapAISDKError(err);
        await config.hooks?.onError?.(mapped, ctx);
        const reply = makeReply(
          aiErrorMessage(mapped, { locale, audience: "member" }),
          { error: mapped.reason },
        );
        return reply;
      }
    });
  }

  async function resume(input: AssistantResumeInput): Promise<AssistantReply> {
    const pending = pendingRuns.get(input.thread);
    if (!pending) {
      throw new AIRequestError(
        `No pending approval found for thread "${input.thread}".`,
        { reason: "bad_request", code: "no_pending_approval" },
      );
    }

    const user = input.user ?? pending.user;
    const locale = effectiveLocale(input.locale ?? pending.locale);
    const guildId = input.guildId ?? pending.guildId;
    const ctx: AssistantContext = {
      thread: input.thread,
      user,
      guildId,
      locale: input.locale ?? pending.locale,
      context: input.context ?? pending.context,
    };

    return withThreadLock(pending.resolvedThread, async () => {
      try {
        const mem = getMemory(pending.resolvedThread, user.id);
        const tools = await resolveToolsForContext(ctx, mem);

        const runResult = await client.run({
          model: resolveModelInput(config.model),
          system: pending.systemPrompt || undefined,
          messages: pending.messages,
          approvals: input.approvals,
          ...(Object.keys(tools).length > 0 ? { tools } : {}),
          ...(middlewares.length > 0 ? { use: middlewares } : {}),
          maxSteps: config.maxSteps,
        });

        if (runResult.pendingApprovals.length > 0) {
          pendingRuns.set(input.thread, {
            ...pending,
            messages: runResult.messages,
          });
          await config.hooks?.onApproval?.(ctx, runResult.pendingApprovals);
          const reply = makeReply(
            runResult.text || "This action requires approval before continuing.",
            {
              pendingApprovals: runResult.pendingApprovals,
              usage: runResult.usage,
            },
          );
          await config.hooks?.afterReply?.(ctx, reply);
          return reply;
        }

        pendingRuns.delete(input.thread);

        if (mem) {
          await mem.append([pending.userMsg, ...runResult.messages], {
            author: user,
          });
        }
        if (budgetInstance) {
          await budgetInstance.record({
            user: user.id,
            guild: guildId,
            usage: runResult.usage,
          });
        }

        const reply = makeReply(runResult.text, { usage: runResult.usage });
        await config.hooks?.afterReply?.(ctx, reply);
        return reply;
      } catch (err) {
        const mapped = mapAISDKError(err);
        await config.hooks?.onError?.(mapped, ctx);
        return makeReply(
          aiErrorMessage(mapped, { locale, audience: "member" }),
          { error: mapped.reason },
        );
      }
    });
  }

  return {
    respond,
    resume,
    get model() {
      const m = resolveModelInput(config.model);
      return typeof m === "object" && m !== null ? m : undefined;
    },
    memory: getMemory,
    knowledge: staticKnowledge,
    tools: (ctx) => resolveToolsForContext(ctx, getMemory(resolveThreadId(ctx), ctx.user.id)),
  };
}
