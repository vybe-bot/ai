# Changelog

All notable changes to `@vybebot/ai` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.2.1] - 2026-12-20

### Fixed
- `createAssistant` with an `Ingestor`: for non-staff users, history now drops `search_knowledge` tool calls together with their results. Before, only the results were dropped, so every later message in the thread failed with "AI is unavailable" (`MissingToolResultsError`, logged as `reason=upstream`).

## [1.2.0] - 2026-12-20

### Added
- L2 `@vybebot/ai/ingest`: `createIngestor({ store, sources, steps, route? })` keeps a knowledge base in sync inside the bot process, with backfill cursors, live edits and deletes, batching, retries, priority-aware eviction, keyword-only recovery, and `public` / `staff` namespace separation. Ingestor methods: `start()`, `stop()`, `push()`, `resync()`, `reembed()`, `knowledge(namespace)`, `status()`.
- Ingest sources: `tickets()` (`close`, `reopen`), `webPage(url, { every })` (polling with `ETag` / `Last-Modified` and heading split), and custom `IngestSource` objects (`poll` or push).
- Ingest steps: `dropBots()`, `minLength(n)`, `dropCommands(prefixes?)`, `groupByThread({ windowMin })`, `redactPII()`, `dropPromptInjection()`, `summarizeTickets({ model? })` (anonymizes before storing, falls back to the raw transcript when AI is unavailable), and `tag(fn)`.
- `discordChannels(client, options)` in `@vybebot/ai/discord`: backfill and live sync for Discord channels and threads, including embed titles, descriptions, and fields. `visibility: "auto"` routes a channel to `public` only when `@everyone` can view it, sends private threads and channels with missing permission info to `staff`, and re-routes on `channelUpdate`. Also exports `resolveChannelVisibility` and `isPrivateThread`.
- `createAssistant({ knowledge })` accepts an `Ingestor` (searches `<guild>:public`, plus `<guild>:staff` when `context.isStaff` is true) and a list of namespaces; several namespaces are searched together through one `search_knowledge` tool.
- `ticketSupport` gains `knowledge` (a `Knowledge` or `Ingestor`), `onClose` and `closeTicket()` for feeding closed tickets to `tickets()`, and a default `escalate_to_staff` tool (`escalateTool: false` to turn it off) that pings staff and pauses the bot in the ticket. `serverHelper` accepts `ingest`.
- `Knowledge` gains `removeWhere(filter)`, `listForEviction()`, `bytes()`, `isKeywordOnly()`, and `reembed({ force?, batchSize? })`, plus options `embedBatchSize`, `keywordOnlyCooldownMs`, `onEmbeddingRecovered`, `onDimensionChange`, and `screenPromptInjection` (`"drop"`, `"flag"` or `false`). A change in embedding dimensions triggers an automatic re-embed.
- `formatUntrustedKnowledgeContext`, `isEmbeddingUnavailableError`, and `detectPromptInjection` exports.
- `"embed"` model tier, and `vybe.embeddingModel({ tier, headers })`.
- `skill/references/ingestion.md` agent reference.

### Changed
- `knowledge.asTool()` output is now `{ results, context, flaggedCount? }`: `results` lists ids, titles, scores, and metadata without passage text, and the passages are in `context`, quoted as untrusted reference data. Passages that look like prompt injection are left out and counted in `flaggedCount`. Code that read `results[i].text` from the tool output should read `context` instead.
- An embedding outage while adding documents no longer switches the namespace to keyword-only; the keyword-only fallback now uses a cooldown (`keywordOnlyCooldownMs`) and recovers on its own.
- `ticketSupport`'s default persona tells the model to call `escalate_to_staff` instead of only suggesting staff, and the "Call Staff" button now also pauses the bot in that ticket.

### Fixed
- `ai.object()` repair attempts now send a fresh `Idempotency-Key` (or `<key>:repair-1` when the caller set one). Reusing the first attempt's key with a different body made the gateway reject the repair with 409 `idempotency_conflict`.
- `ai.object()` no longer reports a model that hit the token limit as an `upstream` outage. When the model stops at `maxTokens` before finishing the object (for example a reasoning model that spent the budget thinking), it retries once with twice the `maxTokens`, then throws `AIRequestError` with `code: "output_truncated"`.
- The skill now warns that `maxTokens` and `tokenBudget({ maxOutputTokens })` include reasoning tokens, and recommends leaving them unset or at 2000 or more.

## [1.1.0] - 2026-12-17

### Added
- Built-in agent `skill/` documentation (`SKILL.md` + `references/`, generated `api-reference.md`, and CI typecheck verification via `scripts/check-skill.mjs`).
- L3 `@vybebot/ai/assistant`: `createAssistant(config)` orchestrating persona, model/fallback, memory v2, knowledge, tools, guards, limits, hooks, and outage-safe localized `respond()` / `resume()` flows.
- L4 `@vybebot/ai/discord` (`discord.attach`, `discord.replyTo`) and `@vybebot/ai/telegram` (`telegram.attach`, `telegram.replyTo`) with structural typing, typing indicators, `allowedMentions: { parse: [] }` defaults, approval buttons / inline keyboards, and `/ask` command support.
- L4 `@vybebot/ai/recipes`: `aiChannel`, `ticketSupport`, `serverHelper`, `moderator`, and `persona` ready-to-use bot recipes under 150 lines each.
- L2 `guards` middlewares (`promptInjection`, `redactSecrets`, `scrubSystemPrompt`, `moderation`, `tokenBudget`) compatible with `wrapLanguageModel`, `createAI({ use })`, and per-call `use`.
- L2 `budget({ store?, perUserDaily?, perGuildDaily?, perUserTokensDaily? })` backed by `ai_usage` in `AIStore`, plus `ai.credits()` tracking `X-VybeBot-Credits-Remaining` from gateway responses.
- L2 platform helpers: `discordTools` & `discordSnapshot` (read-only, structurally typed), `telegramTools` & `createTelegramMessageCache`, `streamToMessage` (throttled edits & target-aware splitting), and `typing` indicator helper.
- L2 `createKnowledge({ store, namespace, embeddings, chunk, maxBytes })` with heading/paragraph/size chunking, SQLite FTS5 BM25 + Float32 cosine hybrid Reciprocal Rank Fusion search, automatic keyword-only fallback on missing embedding models, 50 MB default namespace cap, and `asTool()`.
- L2 `AIStore` interface with `sqliteStore({ path?, db? })` (WAL mode, versioned `ai_meta` migrations) and `memoryStore()`.
- L2 `createMemory({ store, thread, user, window, maxTokens, compact, profile })` (v2) with shared-channel speaker names, full `ModelMessage` & tool call persistence, background compaction, per-user profiles (`profileTool()`, `profileText()`), and per-thread `lock(fn)`.
- Automatic one-time lazy migration from legacy 1.0 `vybebot-ai-memory.sqlite` into `vybebot-ai.sqlite`.
- L1 primitives extended: `ai.object({ schema })` with one-shot validation repair retry, `ai.classify(text, labels)`, `defineTool({ schema, needsApproval, execute })` with Standard Schema (Zod 3.24+/4, Valibot, ArkType) or JSON Schema support, `needsApproval` / `approvals` round-trip in `ai.run()`, `messages` on `AIChatResult` and `AIRunResult`, `ModelMessage` input support, `use` middleware on `createAI` and per-call options, and tier/L0 `LanguageModel` input in `model`.
- L0 `@vybebot/ai/models` (`vybe.model`, `vybe.embeddingModel`, `vybe.credentials`, `vybe.models` with 5-minute caching) and model fallback chains (`{ fallback }`).
- `@vybebot/ai/core` re-exporting supported `ai` (`~7.1.5`) functions and types (`generateText`, `streamText`, `Output`, `ToolLoopAgent`, `wrapLanguageModel`, etc.).
- Multi-provider BYOK support via `AI_PROVIDERS=google,groq` with per-provider keys (`AI_API_KEY_GOOGLE`, `AI_API_KEY_GROQ`) and `smartModel` / `visionModel` provider defaults.
- `AIErrorReason` (`reason` property on `AIError`), `AIRequestError`, `aiErrorMessage(error, { locale, audience })` (12 locales, `member` and `owner` audiences), and `setAIErrorHandler` / `onError` client option with rate-limited default logging.
- `X-VybeBot-SDK` header sent on all VybeBot gateway requests.
- One-time warning when `PERSISTENT_DATA_DIR` is unset and conversation memory falls back to RAM.

### Fixed
- Multi-provider `AI_PROVIDERS` key resolution no longer shares an explicit `apiKey` across secondary providers, and Groq/Together vision defaults were updated to active models.
- Standard Schema `.transform()` outputs in `defineTool()` and `ai.object()` are preserved without revalidation against input schemas, and `providerMetadata` is exposed on `AIChatResult`, `AIStreamResult`, and `AIRunStep`.
- Streaming `redactSecrets()` and `scrubSystemPrompt()` guards now buffer across chunk and text-part boundaries, and `tokenBudget()` trims orphaned leading `tool` messages cleanly.
- Discord `recent_messages` now requires both `ViewChannel` and `ReadMessageHistory` when `member` is passed (`serverHelper` omits `"messages"` when `member` is unavailable), and `moderator` supports chained tool approvals.
- `sqliteStore({ path: ":memory:" })` opens an isolated in-memory database and preserves `Uint8Array` image parts; `createMemory` v2 releases the thread lock during background summarization, handles concurrent appends safely, and trims single orphaned `tool` messages; legacy `memory.save()` falls back to `result.text` when `messages` is empty; `createKnowledge` checks net replacement bytes and applies metadata filters before capping `topK`.
- Knowledge search now matches CJK (Japanese, Chinese, Korean) queries via a synced FTS5 `trigram` index and short-token `LIKE` fallback in SQLite (plus CJK substring matching in `memoryStore()`).
- Discord and Telegram approval buttons now restrict approval by default to the original requester or a server manager (`ManageGuild`/`Administrator` on Discord, chat admin/private chat on Telegram) unless an explicit `canApprove` handler is provided.
- Fallback warnings are rate-limited to once per model pair per 60 seconds, and models returning `model_unavailable` are skipped for 60 seconds when fallback alternatives exist.
- Pending approvals in `createAssistant()` now persist in `AIStore`, expire after 15 minutes (`pendingApprovalTtlMs`), clear on new thread messages, and reply with `"This request expired, ask again."` when stale.
- Hoist `{ role: "system" }` entries from `messages` (including `ai.memory(..., { system })`) into `system` in `chat`, `stream`, and `run`.
- `isAIUnavailable(error)` now returns `false` for `not_configured`, `bad_request`, `model_unavailable`, and `aborted` (previously misclassified `AIConfigError` and local prompt errors as outages).
- Cache one SQLite `DatabaseSync` connection per resolved path with `process.once("exit")` cleanup; `memory.close()` is now a safe no-op.

## [1.0.0] - 2026-12-13

### Added
- Provider-agnostic AI client (`createAI`, default `ai` instance) wrapping AI SDK v7 with `chat`, `stream`, `text`, `embed`, `run`, and `getAIConfig`.
- Built-in provider registry supporting the VybeBot AI Gateway, native Anthropic, native Google Gemini, native OpenAI, OpenRouter, Groq, DeepSeek, Mistral, xAI, Together, Ollama, and custom `AI_BASE_URL` endpoints.
- Automatic `Idempotency-Key` header generation and reuse across retries for VybeBot gateway requests, honoring `Retry-After`.
- Typed error hierarchy (`AIConfigError`, `AIAuthError`, `AIInsufficientCreditsError`, `AIRateLimitError`, `AIUpstreamError`, `AIError`) with `isAIUnavailable` and `AI_UNAVAILABLE_MESSAGE`.
- Bot helpers: multi-step tool loop (`ai.run`), SQLite-backed conversation memory (`ai.memory`), fenced-code-block-aware message splitting (`ai.split`), and per-user sliding-window cooldowns (`ai.cooldown`).
