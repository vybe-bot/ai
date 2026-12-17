import {
  APICallError,
  InvalidPromptError,
  LoadAPIKeyError,
  NoObjectGeneratedError,
  RetryError,
  TypeValidationError,
} from "ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AI_UNAVAILABLE_MESSAGE,
  AIAuthError,
  AIConfigError,
  AIError,
  aiErrorMessage,
  AIInsufficientCreditsError,
  AIRateLimitError,
  AIRequestError,
  AIUpstreamError,
  defaultAIErrorHandler,
  isAIUnavailable,
  mapAISDKError,
  resetErrorLogRateLimitForTest,
} from "./errors.js";
import type { AIErrorReason } from "./types.js";

function makeApiError(opts: {
  statusCode?: number;
  responseBody?: string;
  responseHeaders?: Record<string, string>;
  message?: string;
}) {
  return new APICallError({
    message: opts.message ?? "API call failed",
    url: "https://gateway.vybebot.ai/v1/chat/completions",
    requestBodyValues: {},
    statusCode: opts.statusCode,
    responseHeaders: opts.responseHeaders,
    responseBody: opts.responseBody,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  resetErrorLogRateLimitForTest();
});

describe("mapAISDKError", () => {
  it("maps 402 insufficient_credits to AIInsufficientCreditsError with reason insufficient_credits", () => {
    const mapped = mapAISDKError(
      makeApiError({
        statusCode: 402,
        responseHeaders: { "x-request-id": "req_123" },
        responseBody: JSON.stringify({
          error: {
            message: "Out of credits",
            type: "billing_error",
            code: "insufficient_credits",
          },
        }),
      }),
    );

    expect(mapped).toBeInstanceOf(AIInsufficientCreditsError);
    expect(mapped.reason).toBe("insufficient_credits");
    expect(mapped.status).toBe(402);
    expect(mapped.code).toBe("insufficient_credits");
    expect(mapped.requestId).toBe("req_123");
    expect(mapped.message).toBe("Out of credits");
    expect(isAIUnavailable(mapped)).toBe(true);
  });

  it("maps 402 spend_cap_reached to AIInsufficientCreditsError with reason spend_cap_reached", () => {
    const mapped = mapAISDKError(
      makeApiError({
        statusCode: 402,
        responseBody: JSON.stringify({
          error: {
            message: "Monthly spend cap reached",
            code: "spend_cap_reached",
          },
        }),
      }),
    );

    expect(mapped).toBeInstanceOf(AIInsufficientCreditsError);
    expect(mapped.reason).toBe("spend_cap_reached");
    expect(mapped.code).toBe("spend_cap_reached");
    expect(isAIUnavailable(mapped)).toBe(true);
  });

  it("maps 429 rate_limited to AIRateLimitError and parses Retry-After", () => {
    const mapped = mapAISDKError(
      makeApiError({
        statusCode: 429,
        responseHeaders: { "Retry-After": "12", "X-Request-Id": "req_429" },
        responseBody: JSON.stringify({
          error: { message: "Too many requests", code: "rate_limited" },
        }),
      }),
    );

    expect(mapped).toBeInstanceOf(AIRateLimitError);
    expect(mapped.reason).toBe("rate_limited");
    expect(mapped.status).toBe(429);
    expect(mapped.code).toBe("rate_limited");
    expect(mapped.requestId).toBe("req_429");
    expect(mapped.retryAfterMs).toBe(12_000);
    expect(isAIUnavailable(mapped)).toBe(true);
  });

  it("maps 401 and 403 to AIAuthError", () => {
    const unauth = mapAISDKError(
      makeApiError({
        statusCode: 401,
        responseBody: JSON.stringify({
          error: { message: "Invalid key", code: "invalid_api_key" },
        }),
      }),
    );
    expect(unauth).toBeInstanceOf(AIAuthError);
    expect(unauth.reason).toBe("auth");
    expect(unauth.code).toBe("invalid_api_key");

    const suspended = mapAISDKError(
      makeApiError({
        statusCode: 403,
        responseBody: JSON.stringify({
          error: { message: "Suspended", code: "key_suspended" },
        }),
      }),
    );
    expect(suspended).toBeInstanceOf(AIAuthError);
    expect(suspended.reason).toBe("auth");
    expect(suspended.code).toBe("key_suspended");
    expect(isAIUnavailable(suspended)).toBe(true);
  });

  it("maps 404 and model_not_found/model_unavailable to AIRequestError(model_unavailable)", () => {
    const byStatus = mapAISDKError(makeApiError({ statusCode: 404 }));
    expect(byStatus).toBeInstanceOf(AIRequestError);
    expect(byStatus.reason).toBe("model_unavailable");
    expect(isAIUnavailable(byStatus)).toBe(false);

    const byCode = mapAISDKError(
      makeApiError({
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: "Model inactive", code: "model_unavailable" },
        }),
      }),
    );
    expect(byCode).toBeInstanceOf(AIRequestError);
    expect(byCode.reason).toBe("model_unavailable");
    expect(isAIUnavailable(byCode)).toBe(false);

    const notFound = mapAISDKError(
      makeApiError({
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: "Model missing", code: "model_not_found" },
        }),
      }),
    );
    expect(notFound).toBeInstanceOf(AIRequestError);
    expect(notFound.reason).toBe("model_unavailable");
    expect(isAIUnavailable(notFound)).toBe(false);
  });

  it("maps local prompt/validation errors and 400 unsupported_feature to AIRequestError(bad_request)", () => {
    const invalidPrompt = mapAISDKError(
      new InvalidPromptError({ prompt: "bad", message: "System messages are not allowed" }),
    );
    expect(invalidPrompt).toBeInstanceOf(AIRequestError);
    expect(invalidPrompt.reason).toBe("bad_request");
    expect(isAIUnavailable(invalidPrompt)).toBe(false);

    const typeErr = mapAISDKError(
      new TypeValidationError({ value: {}, cause: new Error("bad type") }),
    );
    expect(typeErr).toBeInstanceOf(AIRequestError);
    expect(typeErr.reason).toBe("bad_request");

    const noObj = mapAISDKError(
      new NoObjectGeneratedError({
        message: "No object",
        text: "bad",
        response: { id: "1", timestamp: new Date(), modelId: "m" },
        usage: {
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          inputTokenDetails: { noCacheTokens: undefined, cacheReadTokens: undefined, cacheWriteTokens: undefined },
          outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
        },
        finishReason: "stop",
      }),
    );
    expect(noObj).toBeInstanceOf(AIRequestError);
    expect(noObj.reason).toBe("bad_request");

    const unsupported = mapAISDKError(
      makeApiError({
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: "Vision not supported", code: "unsupported_feature" },
        }),
      }),
    );
    expect(unsupported).toBeInstanceOf(AIRequestError);
    expect(unsupported.reason).toBe("bad_request");
    expect(unsupported.status).toBe(400);
    expect(unsupported.code).toBe("unsupported_feature");
    expect(isAIUnavailable(unsupported)).toBe(false);
  });

  it("maps 502 and 503 to AIUpstreamError(upstream)", () => {
    const err = mapAISDKError(
      makeApiError({
        statusCode: 503,
        responseBody: JSON.stringify({
          error: { message: "Billing down", code: "billing_unavailable" },
        }),
      }),
    );
    expect(err).toBeInstanceOf(AIUpstreamError);
    expect(err.reason).toBe("upstream");
    expect(err.status).toBe(503);
    expect(err.code).toBe("billing_unavailable");
    expect(isAIUnavailable(err)).toBe(true);
  });

  it("maps fetch failures to AIUpstreamError(network) and AbortError to AIError(aborted)", () => {
    const netErr = mapAISDKError(new TypeError("fetch failed"));
    expect(netErr).toBeInstanceOf(AIUpstreamError);
    expect(netErr.reason).toBe("network");
    expect(isAIUnavailable(netErr)).toBe(true);

    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";
    const mappedAbort = mapAISDKError(abortErr);
    expect(mappedAbort).toBeInstanceOf(AIError);
    expect(mappedAbort.reason).toBe("aborted");
    expect(isAIUnavailable(mappedAbort)).toBe(false);
  });

  it("unwraps RetryError to map the underlying error", () => {
    const inner = makeApiError({
      statusCode: 429,
      responseHeaders: { "retry-after-ms": "250" },
      responseBody: JSON.stringify({
        error: { message: "Rate limited", code: "rate_limited" },
      }),
    });
    const retryErr = new RetryError({
      message: "Failed after retries",
      reason: "maxRetriesExceeded",
      errors: [inner],
    });
    const mapped = mapAISDKError(retryErr);
    expect(mapped).toBeInstanceOf(AIRateLimitError);
    expect(mapped.retryAfterMs).toBe(250);
  });

  it("maps LoadAPIKeyError to AIConfigError(not_configured) and marks it not unavailable", () => {
    const mapped = mapAISDKError(new LoadAPIKeyError({ message: "No key" }));
    expect(mapped).toBeInstanceOf(AIConfigError);
    expect(mapped.reason).toBe("not_configured");
    expect(isAIUnavailable(mapped)).toBe(false);
  });

  it("checks isAIUnavailable accurately for every AIErrorReason", () => {
    const expected: Record<AIErrorReason, boolean> = {
      insufficient_credits: true,
      spend_cap_reached: true,
      rate_limited: true,
      auth: true,
      upstream: true,
      network: true,
      not_configured: false,
      bad_request: false,
      model_unavailable: false,
      aborted: false,
    };
    for (const [reason, value] of Object.entries(expected)) {
      const err = new AIError("test", { reason: reason as AIErrorReason });
      expect(isAIUnavailable(err)).toBe(value);
    }
    expect(isAIUnavailable(new Error("random"))).toBe(false);
  });

  it("formats localized member and owner messages via aiErrorMessage", () => {
    const creditsErr = new AIInsufficientCreditsError("Out of credits");

    expect(aiErrorMessage(creditsErr)).toBe(AI_UNAVAILABLE_MESSAGE);
    expect(aiErrorMessage(creditsErr, { locale: "es-MX" })).toContain("IA");
    expect(aiErrorMessage(creditsErr, { locale: "ja-JP" })).toContain("AI");
    expect(aiErrorMessage(creditsErr, { locale: "fr_FR" })).toContain("IA");

    const ownerEn = aiErrorMessage(creditsErr, { audience: "owner" });
    expect(ownerEn).toContain("VybeBot AI credits");
    expect(ownerEn).toContain("Billing");

    const ownerJa = aiErrorMessage(creditsErr, { locale: "ja-JP", audience: "owner" });
    expect(ownerJa).toContain("VybeBot AI");

    const ownerEs = aiErrorMessage(creditsErr, { locale: "es", audience: "owner" });
    expect(ownerEs).toContain("VybeBot AI");

    const capErr = new AIInsufficientCreditsError("Cap reached", {
      reason: "spend_cap_reached",
      code: "spend_cap_reached",
    });
    expect(aiErrorMessage(capErr, { audience: "owner" })).toContain("spend cap");
  });

  it("rate-limits defaultAIErrorHandler to once per reason per 60 seconds without logging content", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const err = new AIRateLimitError("Secret prompt leaked here", {
      requestId: "req_rl",
      status: 429,
      code: "rate_limited",
    });

    defaultAIErrorHandler(err, { model: "vybebot/fast" });
    defaultAIErrorHandler(err, { model: "vybebot/fast" });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const line = String(warnSpy.mock.calls[0]?.[0]);
    expect(line).toContain("reason=rate_limited");
    expect(line).toContain("requestId=req_rl");
    expect(line).toContain("model=vybebot/fast");
    expect(line).not.toContain("Secret prompt leaked here");
  });
});
