Use when: Configuring `@vybebot/ai` with your own provider API keys (BYOK), a custom OpenAI-compatible `AI_BASE_URL`, or multi-provider failover via `AI_PROVIDERS`.

## Resolution precedence

`@vybebot/ai` resolves provider configuration in strict order:

1. **Explicit options** passed to `createAI(options)` or `createVybeModels(options)` (`provider`, `apiKey`, `baseURL`, `model`, `embeddingModel`), unless `provider: "vybebot"`.
2. **Multi-provider BYOK** via `AI_PROVIDERS` (for example `AI_PROVIDERS=google,groq`) when no explicit single `provider` or `baseURL` option is passed.
3. **Single-provider BYOK** via `AI_PROVIDER`, `AI_API_KEY` (or `AI_API_KEY_<PROVIDER>`), `AI_BASE_URL`, `AI_MODEL`.
4. **VybeBot AI Gateway** via `VYBEBOT_AI_BASE_URL`, `VYBEBOT_AI_API_KEY`, and optional `VYBEBOT_AI_MODEL`.

Any BYOK signal overrides the VybeBot AI Gateway automatically. Collect keys securely via project environment variables—never hardcode API keys in source files.

## Built-in providers and env vars

For a single provider, set `AI_PROVIDER` and `AI_API_KEY` (or `AI_API_KEY_<PROVIDER>`, such as `AI_API_KEY_OPENAI`):

| `AI_PROVIDER` | Default (`fast`) | `smart` | `vision` | Embeddings |
| --- | --- | --- | --- | --- |
| `openai` | `gpt-4o-mini` | `gpt-4o` | `gpt-4o` | `text-embedding-3-small` |
| `anthropic` | `claude-sonnet-4-5` | `claude-opus-4-1` | `claude-sonnet-4-5` | Unsupported |
| `google` (`gemini`) | `gemini-2.5-flash` | `gemini-2.5-pro` | `gemini-2.5-flash` | `text-embedding-004` |
| `openrouter` | `openai/gpt-4o-mini` | `openai/gpt-4o` | `openai/gpt-4o-mini` | `openai/text-embedding-3-small` |
| `groq` | `llama-3.3-70b-versatile` | `llama-3.3-70b-versatile` | `llama-3.2-90b-vision-preview` | Unsupported |
| `deepseek` | `deepseek-chat` | `deepseek-reasoner` | — | Unsupported |
| `mistral` | `mistral-small-latest` | `mistral-large-latest` | `pixtral-12b-latest` | `mistral-embed` |
| `xai` | `grok-3-mini` | `grok-3` | `grok-2-vision-1212` | Unsupported |
| `together` | `meta-llama/Llama-3.3-70B-Instruct-Turbo` | same | `meta-llama/Llama-3.2-11B-Vision-Instruct-Turbo` | `togethercomputer/m2-bert-80M-8k-retrieval` |
| `ollama` | `llama3.2` | `llama3.2` | `llama3.2-vision` | `nomic-embed-text` |

For custom OpenAI-compatible servers (vLLM, LiteLLM, LM Studio), set `AI_BASE_URL` and `AI_MODEL` (and `AI_API_KEY` if required).

## Multi-provider failover (`AI_PROVIDERS`)

Set a comma-separated list in `AI_PROVIDERS` with per-provider keys:

```bash
AI_PROVIDERS=google,groq
AI_API_KEY_GOOGLE=...
AI_API_KEY_GROQ=...
```

When using `AI_PROVIDERS`, `vybe.model(tier)` and `createAssistant` build an ordered failover chain across the listed providers, mapping `"fast"`, `"smart"`, and `"vision"` to each provider's configured model. Failover triggers automatically on `model_unavailable`, `rate_limited`, or `upstream` errors—never on `auth` or `bad_request`, and never after streaming output has started.

```ts
// @check
import { createAI, getAIConfig } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { createVybeModels } from "@vybebot/ai/models";

// Inspect the active environment configuration (explicit > BYOK > gateway)
const active = getAIConfig();
console.log(`Active provider=${active.provider} model=${active.model}`);

// Explicit override takes precedence over env vars
const customClient = createAI({
  provider: "openrouter",
  apiKey: process.env.OPENROUTER_API_KEY,
  model: "openai/gpt-4o-mini",
});

// Multi-provider failover via isolated env map (mirrors AI_PROVIDERS=google,groq)
const failoverModels = createVybeModels({
  env: {
    AI_PROVIDERS: "google,groq",
    AI_API_KEY_GOOGLE: process.env.AI_API_KEY_GOOGLE,
    AI_API_KEY_GROQ: process.env.AI_API_KEY_GROQ,
  },
});

export const assistant = createAssistant({
  persona: "You are a helpful bot with provider failover.",
  client: customClient,
  model: failoverModels.model("smart", { fallback: ["fast"] }),
});
```

## Pitfalls

- Setting `AI_API_KEY` without `AI_PROVIDER` or `AI_BASE_URL` throws `AIConfigError` (`not_configured`).
- Setting `AI_BASE_URL` without `AI_MODEL` (for non-built-in providers) throws `AIConfigError`.
- Using `AI_PROVIDERS=google,groq` with only a shared `AI_API_KEY` fails—multi-provider lists with 2+ entries require per-provider keys (`AI_API_KEY_GOOGLE`, `AI_API_KEY_GROQ`).
- Calling `vybe.embeddingModel()` or `ai.embed()` on `anthropic`, `groq`, `deepseek`, or `xai` throws `AIConfigError` (`does not support embeddings`); `createKnowledge` handles this automatically by falling back to BM25 keyword search.
- Passing an explicit `provider` or `baseURL` to `createAI()` disables `AI_PROVIDERS` multi-provider resolution for that client.

Go lower: [Models and Core](../low-level/models-and-core.md) | [Errors and Troubleshooting](../errors-and-troubleshooting.md)
Go higher: [Gateway Setup](./gateway.md) | [Create Assistant (L3)](../assistant/create-assistant.md)
