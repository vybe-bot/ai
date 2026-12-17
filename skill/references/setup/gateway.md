Use when: Setting up AI on VybeBot using the managed VybeBot AI Gateway connector (the default when no BYOK env vars are set).

## How the VybeBot AI Gateway works

When you link the **VybeBot AI** connector to a bot project and deploy, VybeBot provisions a branch-scoped gateway key and injects three environment variables into the bot container:

- `VYBEBOT_AI_BASE_URL` — OpenAI-compatible `/v1` endpoint for the gateway
- `VYBEBOT_AI_API_KEY` — project/branch bearer token
- `VYBEBOT_AI_MODEL` — default model alias (optional; `@vybebot/ai` defaults to `vybebot/fast`)

`@vybebot/ai` detects these variables automatically. You do **not** pass `apiKey`, `baseURL`, or `provider` in code when using the gateway.

### Rules for gateway setup

1. **Never write `VYBEBOT_AI_*` manually** in `.env`, `Dockerfile`, or `createAI({ apiKey })`. They are platform-managed secrets injected only on deploy.
2. **Deploy before testing.** Linking the VybeBot AI connector in the dashboard does not update a running container. Redeploy the bot after linking so `VYBEBOT_AI_BASE_URL` and `VYBEBOT_AI_API_KEY` exist at runtime.
3. **Never log prompts or responses.** The SDK's default `onError` handler logs only `reason`, `code`, `status`, `requestId`, and `model` once per reason per 60s.

## Model tiers and discovery

The gateway exposes tier aliases (`vybebot/fast`, `vybebot/smart`, `vybebot/vision`, `vybebot/embed`). Always pass a fallback when requesting `"smart"` or `"vision"` so your bot keeps working if an alias is inactive or unavailable:

```ts
// @check
import { ai, aiErrorMessage, getAIConfig, isAIUnavailable } from "@vybebot/ai";
import { createAssistant } from "@vybebot/ai/assistant";
import { vybe } from "@vybebot/ai/models";

export async function inspectGatewayAndReply(userText: string, locale?: string): Promise<string> {
  const cfg = getAIConfig();
  const availableModels = await vybe.models();

  const assistant = createAssistant({
    persona: "You are a concise server assistant.",
    model: { tier: "smart", fallback: ["fast"] },
    locale: "auto",
  });

  const reply = await assistant.respond({
    thread: "health-check",
    user: { id: "system", name: "System" },
    text: `${userText} (provider=${cfg.provider}, models=${availableModels.length})`,
    locale,
  });

  if (reply.error) {
    return reply.text;
  }
  return reply.text;
}

export async function directCallWithCreditsCheck(prompt: string): Promise<string> {
  try {
    const answer = await ai.text(prompt, { model: vybe.model("fast") });
    const remaining = ai.credits();
    if (remaining !== null && remaining < 5) {
      console.warn(`[@vybebot/ai] low workspace credits remaining=${remaining}`);
    }
    return answer;
  } catch (err) {
    if (isAIUnavailable(err)) {
      if (err instanceof Error && "reason" in err && err.reason === "spend_cap_reached") {
        console.warn("Bot reached its monthly VybeBot AI spend cap.");
      }
      return aiErrorMessage(err, { audience: "member" });
    }
    throw err;
  }
}
```

## Credits, spend caps, and diagnostics

- **Credits (`ai.credits()`)**: Gateway responses include `X-VybeBot-Credits-Remaining`. `ai.credits()` returns the last observed balance as a `number` (or `null` before the first gateway call).
- **Out of credits (`insufficient_credits`)**: HTTP 402 when the workspace credit pool is empty. `isAIUnavailable(err)` is `true`; `aiErrorMessage(err, { audience: "owner" })` tells the owner to top up in Billing.
- **Per-bot monthly spend cap (`spend_cap_reached`)**: Owners can set a monthly credit cap in the bot's VybeBot AI connector settings. Exceeding it throws `AIInsufficientCreditsError` with `reason: "spend_cap_reached"` and `isAIUnavailable(err) === true`.
- **Diagnosing failures**: When a deployed bot reports `not_configured` (`AIConfigError`), check that the VybeBot AI connector is linked **and** the bot was deployed after linking. In VybeBot's agent environment, call `getProjectAiStatusTool` before blaming credits—if there are zero recent gateway calls, the request never left the bot.

## Pitfalls

- Writing `VYBEBOT_AI_API_KEY` or `VYBEBOT_AI_BASE_URL` into `.env` or passing dummy values to `createAI()` breaks platform rotation and overrides deploy injection.
- Testing immediately after linking the connector without redeploying fails with `AIConfigError` (`not_configured`).
- Requesting `model: "smart"` without `fallback: ["fast"]` fails if `vybebot/smart` has no active target on the gateway.
- Calling `isAIUnavailable(err)` on `AIConfigError` returns `false` (changed in 1.1.0), so config mistakes surface in logs instead of showing a fake outage message.

Go lower: [BYOK Setup](./byok.md) | [Models and Core](../low-level/models-and-core.md) | [Errors and Troubleshooting](../errors-and-troubleshooting.md)
Go higher: [Create Assistant (L3)](../assistant/create-assistant.md) | [AI Channel Recipe (L4)](../recipes/ai-channel.md)
