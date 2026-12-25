/**
 * Custom Error Classes
 *
 * Provides a hierarchy of error types for the Spooled SDK.
 */

import { isApiAnswer, markForeign } from "./utils/api-answer.js";

/** Error response body from the API */
export interface ApiErrorBody {
  code: string;
  message: string;
  details?: Record<string, unknown>;
}

/**
 * Rate limit information parsed from headers.
 *
 * Authenticated responses that went through the plan rate limiter carry
 * `X-RateLimit-Limit`, `-Remaining`, `-Reset` and `-Scope` (API 0.1.122+); a
 * 429 adds `Retry-After`. Every field is optional: the headers are left out
 * when no rate-limit check ran (public and admin routes, a server without
 * Redis, older servers).
 */
export interface RateLimitInfo {
  /**
   * The limit the other fields describe: the plan burst (organization token
   * bucket) or an API key's own requests per minute.
   */
  limit?: number;
  /** Whole requests left after this one */
  remaining?: number;
  /**
   * When `remaining` next goes up (`X-RateLimit-Reset`, a Unix time in
   * seconds; the current time while the bucket is full).
   */
  reset?: Date;
  /** Seconds to wait before retrying (`Retry-After`, on a 429) */
  retryAfter?: number;
  /**
   * Which limit the headers describe (`X-RateLimit-Scope`): `organization`
   * (the plan's token bucket) or `api_key` (the key's `rateLimit`).
   */
  scope?: "organization" | "api_key" | (string & {});
}

/**
 * Base error class for all Spooled SDK errors
 */
export class SpooledError extends Error {
  /** HTTP status code (if applicable) */
  readonly statusCode: number;
  /** Error code from API response */
  readonly code: string;
  /** Additional error details */
  readonly details?: Record<string, unknown>;
  /** Request ID for debugging */
  readonly requestId?: string;
  /** Original cause of the error */
  readonly cause?: Error;

  constructor(
    message: string,
    statusCode: number = 0,
    code: string = "UNKNOWN_ERROR",
    details?: Record<string, unknown>,
    requestId?: string,
    cause?: Error,
  ) {
    super(message);
    this.name = "SpooledError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.requestId = requestId;
    this.cause = cause;

    // Maintain proper stack trace in V8 environments
    if (Error.captureStackTrace) {
      Error.captureStackTrace(this, this.constructor);
    }
  }

  /**
   * Whether this error is retryable.
   *
   * Only 408 (Request Timeout) is retryable among the plain 4xx statuses: the
   * server gave up waiting for the request, so it never ran. Subclasses
   * override this (5xx, network, timeout, rate limit).
   */
  isRetryable(): boolean {
    return this.statusCode === 408;
  }

  /** Convert to plain object for logging */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      statusCode: this.statusCode,
      code: this.code,
      details: this.details,
      requestId: this.requestId,
    };
  }
}

/**
 * Authentication error (401)
 * Thrown when authentication fails (invalid/expired token or API key)
 */
export class AuthenticationError extends SpooledError {
  constructor(
    message: string = "Authentication failed",
    code: string = "AUTHENTICATION_FAILED",
    details?: Record<string, unknown>,
    requestId?: string,
  ) {
    super(message, 401, code, details, requestId);
    this.name = "AuthenticationError";
  }
}

/**
 * Authorization error (403)
 * Thrown when the authenticated user lacks permission
 */
export class AuthorizationError extends SpooledError {
  constructor(
    message: string = "Access denied",
    code: string = "ACCESS_DENIED",
    details?: Record<string, unknown>,
    requestId?: string,
  ) {
    super(message, 403, code, details, requestId);
    this.name = "AuthorizationError";
  }
}

/**
 * Not found error (404)
 * Thrown when a requested resource doesn't exist
 */
export class NotFoundError extends SpooledError {
  constructor(
    message: string = "Resource not found",
    code: string = "NOT_FOUND",
    details?: Record<string, unknown>,
    requestId?: string,
  ) {
    super(message, 404, code, details, requestId);
    this.name = "NotFoundError";
  }
}

/**
 * Conflict error (409)
 * Thrown when there's a conflict (e.g., duplicate resource)
 */
export class ConflictError extends SpooledError {
  constructor(
    message: string = "Conflict",
    code: string = "CONFLICT",
    details?: Record<string, unknown>,
    requestId?: string,
  ) {
    super(message, 409, code, details, requestId);
    this.name = "ConflictError";
  }
}

/**
 * Validation error (400 or 422)
 * Thrown when request validation fails.
 *
 * The API answers a field-rule failure (length, range) with 400 but a missing
 * or mistyped JSON field with 422; both are the caller's request being invalid,
 * so both surface as this class. `statusCode` tells them apart.
 */
export class ValidationError extends SpooledError {
  constructor(
    message: string = "Validation failed",
    code: string = "VALIDATION_ERROR",
    details?: Record<string, unknown>,
    requestId?: string,
    statusCode: 400 | 422 = 400,
  ) {
    super(message, statusCode, code, details, requestId);
    this.name = "ValidationError";
  }
}

/**
 * Payload too large error (413)
 * Thrown when request body exceeds size limit
 */
export class PayloadTooLargeError extends SpooledError {
  constructor(
    message: string = "Request payload too large",
    code: string = "PAYLOAD_TOO_LARGE",
    details?: Record<string, unknown>,
    requestId?: string,
  ) {
    super(message, 413, code, details, requestId);
    this.name = "PayloadTooLargeError";
  }
}

/** Plan-limit wording the API uses ("Daily job limit reached", "queues limit reached (5/5)"). */
const QUOTA_MESSAGE = /\blimit reached\b/i;

/**
 * Rate limit error (429)
 * Thrown when rate limit is exceeded, or a plan quota is (see `isQuota`)
 */
export class RateLimitError extends SpooledError {
  /** Rate limit information */
  readonly rateLimitInfo: RateLimitInfo;

  constructor(
    message: string = "Rate limit exceeded",
    code: string = "RATE_LIMIT_EXCEEDED",
    rateLimitInfo: RateLimitInfo = {},
    details?: Record<string, unknown>,
    requestId?: string,
  ) {
    super(message, 429, code, details, requestId);
    this.name = "RateLimitError";
    this.rateLimitInfo = rateLimitInfo;
  }

  /**
   * True when this 429 is a plan quota or limit (daily job cap, active jobs,
   * queue/worker/webhook caps) rather than per-second rate limiting.
   *
   * A quota does not clear for minutes or hours, so retrying it only blocks the
   * caller for the whole backoff and, via the circuit breaker, takes every
   * other call on the client down with it. It is never retried and never
   * counted as a circuit breaker failure.
   *
   * Detection: the `QUOTA_EXCEEDED` code, or, for older plan-limit paths that
   * answer with plain text wrapped as `RATE_LIMIT_EXCEEDED`, a "... limit
   * reached" message that carries no `Retry-After`.
   */
  get isQuota(): boolean {
    if (this.code === "QUOTA_EXCEEDED") {
      return true;
    }
    return (
      this.rateLimitInfo.retryAfter === undefined &&
      QUOTA_MESSAGE.test(this.message)
    );
  }

  override isRetryable(): boolean {
    return !this.isQuota;
  }

  /** Get the number of seconds to wait before retrying */
  getRetryAfter(): number {
    if (this.rateLimitInfo.retryAfter !== undefined) {
      return this.rateLimitInfo.retryAfter;
    }
    if (this.rateLimitInfo.reset) {
      const now = Date.now();
      const resetTime = this.rateLimitInfo.reset.getTime();
      return Math.max(0, Math.ceil((resetTime - now) / 1000));
    }
    return 60; // Default to 60 seconds
  }

  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      rateLimitInfo: this.rateLimitInfo,
    };
  }
}

/**
 * Server error (5xx)
 * Thrown when the server encounters an error
 */
export class ServerError extends SpooledError {
  /** Seconds to wait before retrying (`Retry-After`), when the server sent it */
  readonly retryAfter?: number;

  constructor(
    message: string = "Server error",
    statusCode: number = 500,
    code: string = "SERVER_ERROR",
    details?: Record<string, unknown>,
    requestId?: string,
    retryAfter?: number,
  ) {
    super(message, statusCode, code, details, requestId);
    this.name = "ServerError";
    this.retryAfter = retryAfter;
  }

  /** All but 501 (Not Implemented): the next answer would be the same. */
  override isRetryable(): boolean {
    return this.statusCode !== 501;
  }
}

/**
 * Network error
 * Thrown when a network request fails (no response received)
 */
export class NetworkError extends SpooledError {
  constructor(message: string = "Network request failed", cause?: Error) {
    super(message, 0, "NETWORK_ERROR", undefined, undefined, cause);
    this.name = "NetworkError";
  }

  override isRetryable(): boolean {
    return true;
  }
}

/**
 * Timeout error
 * Thrown when a request times out
 */
export class TimeoutError extends SpooledError {
  /** Timeout duration in milliseconds */
  readonly timeoutMs: number;

  constructor(message: string = "Request timed out", timeoutMs: number = 0) {
    super(message, 0, "TIMEOUT", { timeoutMs });
    this.name = "TimeoutError";
    this.timeoutMs = timeoutMs;
  }

  override isRetryable(): boolean {
    return true;
  }
}

/**
 * Circuit breaker open error
 * Thrown when the circuit breaker is open and rejecting requests
 */
export class CircuitBreakerOpenError extends SpooledError {
  constructor(message: string = "Circuit breaker is open") {
    super(message, 0, "CIRCUIT_BREAKER_OPEN");
    this.name = "CircuitBreakerOpenError";
  }

  override isRetryable(): boolean {
    return false; // Should wait for circuit to close
  }
}

/**
 * Unsupported operation error
 * Thrown by SDK methods whose route the Spooled API does not provide (or
 * always rejects). It is raised before any network call, so code that still
 * calls such a method fails loudly with an explanation instead of a 404.
 */
export class UnsupportedOperationError extends SpooledError {
  /** The SDK method that is not supported, e.g. `ingest.github` */
  readonly operation: string;

  constructor(operation: string, reason: string) {
    super(
      `${operation} is not supported by the Spooled API: ${reason}`,
      0,
      "UNSUPPORTED_OPERATION",
      { operation },
    );
    this.name = "UnsupportedOperationError";
    this.operation = operation;
  }
}

/** Names the error class a prototype belongs to; the same in every bundle. */
const ERROR_CLASS = Symbol.for("@spooled/sdk/error-class");

function errorClassOf(prototype: object): string | undefined {
  return Object.prototype.hasOwnProperty.call(prototype, ERROR_CLASS)
    ? (prototype as { [ERROR_CLASS]?: string })[ERROR_CLASS]
    : undefined;
}

/**
 * Make `instanceof` work across the bundles of this package.
 *
 * `@spooled/sdk` and `@spooled/sdk/worker`, each as ESM and as CommonJS, carry
 * their own copy of the classes above, so an error thrown by the client of one
 * bundle was not an instance of the class in another. Every prototype gets a
 * name that all copies share, and `instanceof` compares names when the ordinary
 * check fails. Only the classes listed here have a name of their own: a class
 * that extends one of them is matched by identity, as usual.
 */
for (const [name, errorClass] of Object.entries({
  SpooledError,
  AuthenticationError,
  AuthorizationError,
  NotFoundError,
  ConflictError,
  ValidationError,
  PayloadTooLargeError,
  RateLimitError,
  ServerError,
  NetworkError,
  TimeoutError,
  CircuitBreakerOpenError,
  UnsupportedOperationError,
})) {
  Object.defineProperty(errorClass.prototype, ERROR_CLASS, { value: name });
}

Object.defineProperty(SpooledError, Symbol.hasInstance, {
  // Inherited by every subclass; `this` is the class right of `instanceof`.
  value(this: typeof SpooledError, value: unknown): boolean {
    if (Function.prototype[Symbol.hasInstance].call(this, value)) {
      return true;
    }
    const wanted = errorClassOf(this.prototype);
    if (wanted === undefined || typeof value !== "object" || value === null) {
      return false;
    }
    for (
      let prototype: object | null = Object.getPrototypeOf(value);
      prototype !== null;
      prototype = Object.getPrototypeOf(prototype)
    ) {
      if (errorClassOf(prototype) === wanted) {
        return true;
      }
    }
    return false;
  },
});

/**
 * Parse rate limit headers from a Response
 */
export function parseRateLimitHeaders(headers: Headers): RateLimitInfo {
  const info: RateLimitInfo = {};

  const retryAfter = headers.get("Retry-After");
  if (retryAfter) {
    let seconds = parseInt(retryAfter, 10);
    if (isNaN(seconds)) {
      // The other form of the header: the date from which on to try again.
      seconds = Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000);
    }
    if (!isNaN(seconds)) {
      info.retryAfter = Math.max(0, seconds);
    }
  }

  const limit = headers.get("X-RateLimit-Limit");
  if (limit) {
    const parsed = parseInt(limit, 10);
    if (!isNaN(parsed)) {
      info.limit = parsed;
    }
  }

  const remaining = headers.get("X-RateLimit-Remaining");
  if (remaining) {
    const parsed = parseInt(remaining, 10);
    if (!isNaN(parsed)) {
      info.remaining = parsed;
    }
  }

  const reset = headers.get("X-RateLimit-Reset");
  if (reset) {
    const timestamp = parseInt(reset, 10);
    if (!isNaN(timestamp)) {
      info.reset = new Date(timestamp * 1000);
    }
  }

  const scope = headers.get("X-RateLimit-Scope");
  if (scope) {
    info.scope = scope.trim();
  }

  return info;
}

/** Cap a raw (non-JSON) error body so a stray HTML page can't become a huge message. */
const MAX_RAW_ERROR_BODY_CHARS = 500;

/**
 * Parse an error response body.
 *
 * Reads the body once as text, then:
 * - if it parses as a JSON object, extracts `{code, message}` (falling back to
 *   the `error` field when `message` is absent);
 * - otherwise (plain-text/HTML body, or malformed JSON) preserves the raw body
 *   text as the message so a server's human-readable error — e.g. a proxy's
 *   `502 Bad Gateway` page — is not silently discarded.
 */
async function parseErrorBody(
  response: Response,
  readBody: () => Promise<string>,
): Promise<(ApiErrorBody & { json?: unknown }) | null> {
  const contentType = response.headers.get("Content-Type") || "";

  let raw: string;
  try {
    raw = await readBody();
  } catch {
    // The status alone still says what kind of error this is.
    return null;
  }

  if (contentType.includes("application/json")) {
    try {
      const body = JSON.parse(raw) as Record<string, unknown>;
      if (typeof body === "object" && body !== null) {
        // Error bodies come in two shapes: {code, message} or {error, code, details}.
        // Fall back to `error` when `message` is absent so the server's
        // human-readable message is not lost.
        const message =
          ((body.message as string) ?? (body.error as string)) ||
          response.statusText;
        return {
          code:
            typeof body.code === "string" && body.code
              ? body.code
              : "UNKNOWN_ERROR",
          message,
          details: body.details as Record<string, unknown> | undefined,
          json: body,
        };
      }
    } catch {
      // Content-Type claimed JSON but the body did not parse — fall through and
      // preserve the raw text below instead of throwing it away.
    }
  }

  // Non-JSON body (or unparseable JSON): keep the raw text as the message.
  const trimmed = raw.trim();
  if (trimmed) {
    const message =
      trimmed.length > MAX_RAW_ERROR_BODY_CHARS
        ? `${trimmed.slice(0, MAX_RAW_ERROR_BODY_CHARS)}…`
        : trimmed;
    return { code: "UNKNOWN_ERROR", message };
  }

  return null;
}

/**
 * Create an appropriate error from an HTTP response
 *
 * @param response - The response with an error status
 * @param readBody - Reads the body; pass one that is bounded in time to keep a
 *   body that never ends from blocking the caller
 */
export async function createErrorFromResponse(
  response: Response,
  readBody: () => Promise<string> = () => response.text(),
): Promise<SpooledError> {
  const body = await parseErrorBody(response, readBody);
  const error = errorForStatus(response, body);
  return isApiAnswer(response.headers.get("X-Api-Version"), body?.json)
    ? error
    : markForeign(error);
}

function errorForStatus(
  response: Response,
  body: ApiErrorBody | null,
): SpooledError {
  const requestId = response.headers.get("X-Request-ID") ?? undefined;
  const message =
    body?.message || response.statusText || `HTTP ${response.status}`;
  const code = body?.code || "UNKNOWN_ERROR";
  const details = body?.details;

  switch (response.status) {
    case 400:
      return new ValidationError(message, code, details, requestId);

    // A missing or mistyped JSON field is a 422 from the API's extractor; it is
    // the same class of caller error as a 400 field-rule failure.
    case 422:
      return new ValidationError(message, code, details, requestId, 422);

    case 401:
      return new AuthenticationError(message, code, details, requestId);

    case 403:
      return new AuthorizationError(message, code, details, requestId);

    case 404:
      return new NotFoundError(message, code, details, requestId);

    case 409:
      return new ConflictError(message, code, details, requestId);

    case 413:
      return new PayloadTooLargeError(message, code, details, requestId);

    case 429: {
      const rateLimitInfo = parseRateLimitHeaders(response.headers);
      return new RateLimitError(
        message,
        code,
        rateLimitInfo,
        details,
        requestId,
      );
    }

    default:
      if (response.status >= 500) {
        return new ServerError(
          message,
          response.status,
          code,
          details,
          requestId,
          parseRateLimitHeaders(response.headers).retryAfter,
        );
      }
      return new SpooledError(
        message,
        response.status,
        code,
        details,
        requestId,
      );
  }
}

/**
 * Check if an error is a SpooledError instance
 */
export function isSpooledError(error: unknown): error is SpooledError {
  return error instanceof SpooledError;
}

/**
 * Check if an error is retryable
 */
export function isRetryableError(error: unknown): boolean {
  if (error instanceof SpooledError) {
    return error.isRetryable();
  }
  // `fetch` reports a network failure as a TypeError. So does JavaScript for a
  // mistake in the code (a BigInt in JSON, a property of undefined), and no
  // retry repairs that.
  return error instanceof TypeError && FETCH_FAILURE.test(error.message);
}

/** How Node, Chromium, Firefox and Safari word a failed `fetch`. */
const FETCH_FAILURE =
  /^(fetch failed|failed to fetch|load failed|terminated|network ?(error|request failed))/i;
