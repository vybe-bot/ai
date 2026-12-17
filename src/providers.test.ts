import { describe, expect, it } from "vitest";
import { AIConfigError } from "./errors.js";
import {
  BUILT_IN_PROVIDERS,
  createProviderModelFactory,
  getAIConfig,
  resolveAIConfig,
  resolveAIConfigs,
} from "./providers.js";

describe("resolveAIConfig", () => {
  it("resolves VybeBot gateway env when BYOK is not set", () => {
    const config = resolveAIConfig(
      {},
      {
        VYBEBOT_AI_BASE_URL: "https://gateway.vybebot.ai/v1",
        VYBEBOT_AI_API_KEY: "vbai_test_123",
      },
    );
    expect(config).toMatchObject({
      provider: "vybebot",
      kind: "openai-compatible",
      baseURL: "https://gateway.vybebot.ai/v1",
      apiKey: "vbai_test_123",
      model: "vybebot/fast",
      embeddingModel: "vybebot/embed",
      supportsEmbeddings: true,
      isGateway: true,
    });
  });

  it("uses VYBEBOT_AI_MODEL when set", () => {
    const config = resolveAIConfig(
      {},
      {
        VYBEBOT_AI_BASE_URL: "https://gateway.vybebot.ai/v1",
        VYBEBOT_AI_API_KEY: "vbai_test_123",
        VYBEBOT_AI_MODEL: "vybebot/smart",
      },
    );
    expect(config.model).toBe("vybebot/smart");
  });

  it("prefers BYOK over VybeBot gateway env when AI_API_KEY is set", () => {
    const config = resolveAIConfig(
      {},
      {
        AI_PROVIDER: "anthropic",
        AI_API_KEY: "sk-ant-123",
        VYBEBOT_AI_BASE_URL: "https://gateway.vybebot.ai/v1",
        VYBEBOT_AI_API_KEY: "vbai_test_123",
      },
    );
    expect(config).toMatchObject({
      provider: "anthropic",
      kind: "anthropic",
      apiKey: "sk-ant-123",
      supportsEmbeddings: false,
      isGateway: false,
    });
  });

  it("normalizes gemini alias to google native provider", () => {
    const config = resolveAIConfig(
      {},
      { AI_PROVIDER: "gemini", AI_API_KEY: "AIza-test" },
    );
    expect(config.provider).toBe("google");
    expect(config.kind).toBe("google");
    expect(config.supportsEmbeddings).toBe(true);
  });

  it("resolves every built-in provider to the expected AI SDK kind", () => {
    const expectedKinds: Record<string, string> = {
      openai: "openai",
      anthropic: "anthropic",
      google: "google",
      openrouter: "openai-compatible",
      groq: "openai-compatible",
      deepseek: "openai-compatible",
      mistral: "openai-compatible",
      xai: "openai-compatible",
      together: "openai-compatible",
      ollama: "openai-compatible",
    };

    for (const [provider, kind] of Object.entries(expectedKinds)) {
      const env =
        provider === "ollama"
          ? { AI_PROVIDER: provider }
          : { AI_PROVIDER: provider, AI_API_KEY: "test-key" };
      const config = resolveAIConfig({}, env);
      expect(config.kind).toBe(kind);
      expect(config.model).toBe(BUILT_IN_PROVIDERS[provider].defaultModel);

      // Verify model factory builds a model without throwing.
      const factory = createProviderModelFactory(config);
      const model = factory.languageModel(config.model);
      expect(model).toBeTruthy();
    }
  });

  it("allows AI_BASE_URL to override built-in baseURL or support custom providers", () => {
    const custom = resolveAIConfig(
      {},
      {
        AI_API_KEY: "secret",
        AI_BASE_URL: "https://my-llm.example.com/v1",
        AI_MODEL: "my-model",
      },
    );
    expect(custom).toMatchObject({
      provider: "custom",
      kind: "openai-compatible",
      baseURL: "https://my-llm.example.com/v1",
      model: "my-model",
      isGateway: false,
    });

    const override = resolveAIConfig(
      {},
      {
        AI_PROVIDER: "groq",
        AI_API_KEY: "gsk_123",
        AI_BASE_URL: "https://proxy.example.com/v1",
      },
    );
    expect(override.baseURL).toBe("https://proxy.example.com/v1");
  });

  it("lets explicit options override env", () => {
    const config = resolveAIConfig(
      { provider: "openai", apiKey: "explicit-key", model: "gpt-4o" },
      { AI_PROVIDER: "groq", AI_API_KEY: "env-key", AI_MODEL: "llama" },
    );
    expect(config).toMatchObject({
      provider: "openai",
      apiKey: "explicit-key",
      model: "gpt-4o",
    });
  });

  it("throws AIConfigError with clear message when nothing is configured", () => {
    expect(() => resolveAIConfig({}, {})).toThrowError(AIConfigError);
    expect(() => resolveAIConfig({}, {})).toThrow(
      /Link the VybeBot AI connector or set AI_API_KEY/,
    );
  });

  it("throws AIConfigError when AI_API_KEY is set without AI_PROVIDER or AI_BASE_URL", () => {
    expect(() => resolveAIConfig({}, { AI_API_KEY: "sk-123" })).toThrowError(
      AIConfigError,
    );
  });

  it("exposes getAIConfig() with { baseURL, apiKey, model, provider }", () => {
    const pub = getAIConfig({
      env: {
        AI_PROVIDER: "openrouter",
        AI_API_KEY: "or-key",
      },
    });
    expect(pub).toEqual({
      baseURL: "https://openrouter.ai/api/v1",
      apiKey: "or-key",
      model: "openai/gpt-4o-mini",
      provider: "openrouter",
    });
  });

  it("isolates explicit apiKey from secondary providers in AI_PROVIDERS", () => {
    const configs = resolveAIConfigs(
      { apiKey: "AIza-explicit" },
      {
        AI_PROVIDERS: "google,groq",
        AI_API_KEY_GROQ: "gsk-secondary",
      },
    );
    expect(configs).toHaveLength(2);
    expect(configs[0]).toMatchObject({ provider: "google", apiKey: "AIza-explicit" });
    expect(configs[1]).toMatchObject({ provider: "groq", apiKey: "gsk-secondary" });

    const envPrimaryWins = resolveAIConfigs(
      { apiKey: "AIza-explicit" },
      {
        AI_PROVIDERS: "google,groq",
        AI_API_KEY_GOOGLE: "AIza-per-provider",
        AI_API_KEY_GROQ: "gsk-secondary",
      },
    );
    expect(envPrimaryWins[0].apiKey).toBe("AIza-per-provider");
    expect(envPrimaryWins[1].apiKey).toBe("gsk-secondary");

    expect(() =>
      resolveAIConfigs(
        { apiKey: "AIza-explicit" },
        { AI_PROVIDERS: "google,groq" },
      ),
    ).toThrowError(AIConfigError);
    expect(() =>
      resolveAIConfigs(
        { apiKey: "AIza-explicit" },
        { AI_PROVIDERS: "google,groq" },
      ),
    ).toThrow(/AI_API_KEY_GROQ/);
  });

  it("uses current non-retired visionModel defaults for groq and together", () => {
    expect(BUILT_IN_PROVIDERS.groq.visionModel).toBe(
      "meta-llama/llama-4-scout-17b-16e-instruct",
    );
    expect(BUILT_IN_PROVIDERS.together.visionModel).toBe(
      "Qwen/Qwen2.5-VL-72B-Instruct",
    );
  });
});
