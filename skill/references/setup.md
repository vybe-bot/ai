Use when: Setting up AI with the managed VybeBot AI Gateway connector (default) or configuring BYOK provider keys (`AI_PROVIDER`, `AI_BASE_URL`, `AI_PROVIDERS`).

## VybeBot AI Gateway (default)

Linking the **VybeBot AI** connector to a project provisions a branch-scoped key and injects three runtime environment variables on deploy:

- `VYBEBOT_AI_BASE_URL` — OpenAI-compatible `/v1` endpoint
- `VYBEBOT_AI_API_KEY` — project/branch bearer token
- `VYBEBOT_AI_MODEL` — optional default alias (`@vybebot/ai` defaults to `vybebot/fast`)

`@vybebot/ai` detects these automatically—never pass `apiKey`, `baseURL`, or `provider` when using the gateway.

### Gateway rules

1. **Never write `VYBEBOT_AI_*` manually** in `.env`, `Dockerfile`, or `createAI({ apiKey })`.
2. **Redeploy after linking.** Linking the connector in the dashboard does not inject env vars into an already-running container.
3. **Never log prompts or responses.** The built-in `onError` handler logs only `reason`, `code`, `status`, `requestId`, and `model` once per reason per 60s.

### Tiers, credits, and spend caps

The gateway exposes `vybebot/fast` (active by default in production), `vybebot/smart`, `vybebot/vision`, and `vybebot/embed`. Prefer `"fast"` as your default tier; if you request `"smart"` or `"vision"`, include `fallback: ["fast"]` in case that alias is inactive.

- **`ai.credits()`**: Returns the last observed `X-VybeBot-Credits-Remaining` balance (`number | null`).
- **Out of credits (`insufficient_credits`)**: HTTP 402 when the workspace credit pool is empty (`isAIUnavailable(err) === true`).
- **Monthly spend cap (`spend_cap_reached`)**: Throws `AIInsufficientCreditsError` with `reason: "spend_cap_reached"` when a bot exceeds its connector cap (`isAIUnavailable(err) === true`).
- **Diagnostics**: `AIConfigError` (`not_configured`) has `isAIUnavailable(err) === false`. Check that the connector is linked and redeployed (or call `getProjectAiStatusTool` if available) before blaming credits.

## BYOK resolution precedence

`@vybebot/ai` resolves configuration in strict order (any BYOK signal overrides the gateway):

1. **Explicit options** on `createAI(options)` or `createVybeModels(options)` (`provider`, `apiKey`, `baseURL`, `model`, `embeddingModel`), unless `provider: "vybebot"`.
2. **Multi-provider failover** via `AI_PROVIDERS` (when no explicit single `provider` or `baseURL` is passed).
3. **Single-provider BYOK** via `AI_PROVIDER`, `AI_API_KEY` (or `AI_API_KEY_<PROVIDER>`), `AI_BASE_URL`, `AI_MODEL`.
4. **VybeBot AI Gateway** via `VYBEBOT_AI_BASE_URL`, `VYBEBOT_AI_API_KEY`, `VYBEBOT_AI_MODEL`.

Never hardcode keys in source files; store them in project environment variables.

### Built-in providers (`AI_PROVIDER`)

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

For custom OpenAI-compatible servers (vLLM, LiteLLM, LM Studio), set `AI_BASE_URL` and `AI_MODEL` (plus `AI_API_KEY` if needed).

## Multi-provider failover (`AI_PROVIDERS`)

Set a comma-separated provider list with per-provider keys (`AI_PROVIDERS=google,groq`, `AI_API_KEY_GOOGLE=...`, `AI_API_KEY_GROQ=...`). `vybe.model(tier)` and `createAssistant` build an ordered failover chain that switches automatically on `model_unavailable`, `rate_limited`, or `upstream` errors—never on `auth` or `bad_request`, and never after streaming starts.

```ts
// @check
import { ai, aiErrorMessage, createAI, getAIConfig, isAIUnavailable } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { createVybeModels, vybe } from "@vybebot/ai/models";

export async function inspectAndReply(prompt: string, locale?: string): Promise<string> {
  const cfg = getAIConfig();
  const models = await vybe.models();
  try {
    const answer = await ai.text(`${prompt} (provider=${cfg.provider}, count=${models.length})`, {
      model: vybe.model("fast"),
    });
    const remaining = ai.credits();
    if (remaining !== null && remaining < 5) {
      console.warn(`[@vybebot/ai] low credits remaining=${remaining}`);
    }
    return answer;
  } catch (err) {
    if (isAIUnavailable(err)) {
      if (err instanceof Error && "reason" in err && err.reason === "spend_cap_reached") {
        console.warn("Monthly VybeBot AI spend cap reached.");
      }
      return aiErrorMessage(err, { locale, audience: "member" });
    }
    throw err;
  }
}

// Explicit override + isolated multi-provider failover env map
const customClient = createAI({
  provider: "openrouter",
  apiKey: process.env.OPENROUTER_API_KEY,
  model: "openai/gpt-4o-mini",
});

const failover = createVybeModels({
  env: {
    AI_PROVIDERS: "google,groq",
    AI_API_KEY_GOOGLE: process.env.AI_API_KEY_GOOGLE,
    AI_API_KEY_GROQ: process.env.AI_API_KEY_GROQ,
  },
});

export const failoverAssistant = createAssistant({
  persona: "You are a concise server assistant.",
  client: customClient,
  model: failover.model("fast"),
  locale: "auto",
});
```

## Pitfalls

- Writing `VYBEBOT_AI_*` into `.env` or passing dummy keys to `createAI()` breaks platform rotation and overrides deploy injection.
- Testing immediately after linking the VybeBot AI connector without redeploying fails with `AIConfigError` (`not_configured`).
- Using `"smart"` without `fallback: ["fast"]` fails in production when only `vybebot/fast` is active.
- `AI_API_KEY` without `AI_PROVIDER` or `AI_BASE_URL` throws `AIConfigError`; `AI_PROVIDERS` with 2+ entries requires per-provider `AI_API_KEY_<PROVIDER>` vars.
- Calling `vybe.embeddingModel()` or `ai.embed()` on `anthropic`, `groq`, `deepseek`, or `xai` throws `AIConfigError` (`createKnowledge` falls back to BM25 automatically).
- Passing explicit `provider` or `baseURL` to `createAI()` disables `AI_PROVIDERS` failover for that client.
- Calling `isAIUnavailable(err)` on `AIConfigError` returns `false` so configuration errors surface in logs instead of showing a fake outage message.
- Pasting a user's BYOK key into chat or logs exposes secrets—store it in env vars and tell the user to rotate it immediately.

Go lower: [Primitives](./primitives.md) | [Troubleshooting](./troubleshooting.md) | [API Reference](./api-reference.md)
Go higher: [Assistant](./assistant.md) | [Recipes](./recipes.md)
