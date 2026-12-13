import { APICallError, LoadAPIKeyError, RetryError } from "ai";

export const AI_UNAVAILABLE_MESSAGE =
  "AI is unavailable right now. Please try again later.";

export interface AIErrorDetails {
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

export class AIError extends Error {
  readonly status?: number;
  readonly code?: string;
  readonly requestId?: string;
  readonly retryAfterMs?: number;

  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, details.cause !== undefined ? { cause: details.cause } : undefined);
    this.name = "AIError";
    this.status = details.status;
    this.code = details.code;
    this.requestId = details.requestId;
    this.retryAfterMs = details.retryAfterMs;
  }
}

export class AIConfigError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { code: "config_error", ...details });
    this.name = "AIConfigError";
  }
}

export class AIAuthError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { code: "invalid_api_key", ...details });
    this.name = "AIAuthError";
  }
}

export class AIInsufficientCreditsError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { status: 402, code: "insufficient_credits", ...details });
    this.name = "AIInsufficientCreditsError";
  }
}

export class AIRateLimitError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { status: 429, code: "rate_limited", ...details });
    this.name = "AIRateLimitError";
  }
}

export class AIUpstreamError extends AIError {
  constructor(message: string, details: AIErrorDetails = {}) {
    super(message, { code: "upstream_error", ...details });
    this.name = "AIUpstreamError";
  }
}

export function isAIUnavailable(error: unknown): boolean {
  return (
    error instanceof AIInsufficientCreditsError ||
    error instanceof AIRateLimitError ||
    error instanceof AIUpstreamError ||
    error instanceof AIAuthError ||
    error instanceof AIConfigError
  );
}

interface ParsedErrorBody {
  message?: string;
  code?: string;
  type?: string;
}

function parseErrorBody(body: string | undefined): ParsedErrorBody {
  if (!body) return {};
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const nested =
      parsed && typeof parsed.error === "object" && parsed.error !== null
        ? (parsed.error as Record<string, unknown>)
        : parsed;
    return {
      message: typeof nested.message === "string" ? nested.message : undefined,
      code:
        typeof nested.code === "string"
          ? nested.code
          : typeof nested.status === "string"
            ? nested.status
            : undefined,
      type: typeof nested.type === "string" ? nested.type : undefined,
    };
  } catch {
    return {};
  }
}

function getHeaderCaseInsensitive(
  headers: Record<string, string> | undefined,
  name: string,
): string | undefined {
  if (!headers) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function parseRetryAfterMs(headers: Record<string, string> | undefined): number | undefined {
  const retryAfterMs = getHeaderCaseInsensitive(headers, "retry-after-ms");
  if (retryAfterMs) {
    const parsed = Number.parseFloat(retryAfterMs);
    if (!Number.isNaN(parsed) && parsed >= 0) return Math.round(parsed);
  }
  const retryAfter = getHeaderCaseInsensitive(headers, "retry-after");
  if (retryAfter) {
    const seconds = Number.parseFloat(retryAfter);
    if (!Number.isNaN(seconds) && seconds >= 0) return Math.round(seconds * 1000);
    const dateMs = Date.parse(retryAfter);
    if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  }
  return undefined;
}

export function mapAISDKError(error: unknown): AIError {
  if (error instanceof AIError) {
    return error;
  }

  if (RetryError.isInstance(error)) {
    return mapAISDKError(error.lastError);
  }

  if (LoadAPIKeyError.isInstance(error)) {
    return new AIConfigError(error.message, { cause: error });
  }

  if (APICallError.isInstance(error)) {
    const status = error.statusCode;
    const headers = error.responseHeaders;
    const requestId =
      getHeaderCaseInsensitive(headers, "x-request-id") ??
      getHeaderCaseInsensitive(headers, "request-id");
    const retryAfterMs = parseRetryAfterMs(headers);
    const body = parseErrorBody(error.responseBody);
    const code = body.code ?? body.type;
    const message = body.message ?? error.message;

    const details: AIErrorDetails = {
      status,
      code,
      requestId,
      retryAfterMs,
      cause: error,
    };

    if (
      status === 402 ||
      code === "insufficient_credits" ||
      code === "insufficient_quota"
    ) {
      return new AIInsufficientCreditsError(message, details);
    }

    if (
      status === 429 ||
      code === "rate_limited" ||
      code === "rate_limit_exceeded"
    ) {
      return new AIRateLimitError(message, details);
    }

    if (
      status === 401 ||
      status === 403 ||
      code === "invalid_api_key" ||
      code === "key_suspended" ||
      code === "authentication_error"
    ) {
      return new AIAuthError(message, details);
    }

    if (
      status === undefined ||
      status >= 500 ||
      code === "upstream_error" ||
      code === "billing_unavailable"
    ) {
      return new AIUpstreamError(message, details);
    }

    return new AIError(message, details);
  }

  if (error instanceof Error) {
    return new AIUpstreamError(error.message, { cause: error });
  }

  return new AIUpstreamError(String(error), { cause: error });
}
