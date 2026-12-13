import { APICallError, LoadAPIKeyError, RetryError } from "ai";
import { describe, expect, it } from "vitest";
import {
  AI_UNAVAILABLE_MESSAGE,
  AIAuthError,
  AIConfigError,
  AIError,
  AIInsufficientCreditsError,
  AIRateLimitError,
  AIUpstreamError,
  isAIUnavailable,
  mapAISDKError,
} from "./errors.js";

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

describe("mapAISDKError", () => {
  it("maps 402 insufficient_credits to AIInsufficientCreditsError", () => {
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
    expect(mapped.status).toBe(402);
    expect(mapped.code).toBe("insufficient_credits");
    expect(mapped.requestId).toBe("req_123");
    expect(mapped.message).toBe("Out of credits");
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
    expect(suspended.code).toBe("key_suspended");
    expect(isAIUnavailable(suspended)).toBe(true);
  });

  it("maps 502 and 503 to AIUpstreamError", () => {
    const err = mapAISDKError(
      makeApiError({
        statusCode: 503,
        responseBody: JSON.stringify({
          error: { message: "Billing down", code: "billing_unavailable" },
        }),
      }),
    );
    expect(err).toBeInstanceOf(AIUpstreamError);
    expect(err.status).toBe(503);
    expect(err.code).toBe("billing_unavailable");
    expect(isAIUnavailable(err)).toBe(true);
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

  it("maps LoadAPIKeyError to AIConfigError", () => {
    const mapped = mapAISDKError(new LoadAPIKeyError({ message: "No key" }));
    expect(mapped).toBeInstanceOf(AIConfigError);
    expect(isAIUnavailable(mapped)).toBe(true);
  });

  it("maps 400 errors to base AIError without marking unavailable", () => {
    const mapped = mapAISDKError(
      makeApiError({
        statusCode: 400,
        responseBody: JSON.stringify({
          error: { message: "Vision not supported", code: "unsupported_feature" },
        }),
      }),
    );
    expect(mapped).toBeInstanceOf(AIError);
    expect(mapped.status).toBe(400);
    expect(mapped.code).toBe("unsupported_feature");
    expect(isAIUnavailable(mapped)).toBe(false);
  });

  it("exposes the default friendly unavailable message", () => {
    expect(AI_UNAVAILABLE_MESSAGE).toMatch(/AI is unavailable right now/i);
    expect(isAIUnavailable(new Error("random"))).toBe(false);
  });
});
