# Changelog

All notable changes to `@vybebot/ai` will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [1.1.0] - Unreleased

### Added
- L0 `@vybebot/ai/models` (`vybe.model`, `vybe.embeddingModel`, `vybe.credentials`, `vybe.models` with 5-minute caching) and model fallback chains (`{ fallback }`).
- `@vybebot/ai/core` re-exporting supported `ai` (`~7.1.5`) functions and types (`generateText`, `streamText`, `Output`, `ToolLoopAgent`, `wrapLanguageModel`, etc.).
- Multi-provider BYOK support via `AI_PROVIDERS=google,groq` with per-provider keys (`AI_API_KEY_GOOGLE`, `AI_API_KEY_GROQ`) and `smartModel` / `visionModel` provider defaults.
- `AIErrorReason` (`reason` property on `AIError`), `AIRequestError`, `aiErrorMessage(error, { locale, audience })` (12 locales, `member` and `owner` audiences), and `setAIErrorHandler` / `onError` client option with rate-limited default logging.
- `X-VybeBot-SDK` header sent on all VybeBot gateway requests.
- One-time warning when `PERSISTENT_DATA_DIR` is unset and conversation memory falls back to RAM.

### Fixed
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
