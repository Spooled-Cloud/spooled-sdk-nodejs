/**
 * HTTP Client Utility
 *
 * Provides a fetch wrapper with:
 * - URL building and query string encoding
 * - JSON request/response handling
 * - A timeout that covers the whole answer, and caller aborts
 * - Automatic retry with exponential backoff
 * - Circuit breaker protection
 * - Case conversion (camelCase <-> snake_case)
 */

import type { ResolvedConfig, DebugFn } from "../config.js";
import { API_BASE_PATH, normalizeBaseUrl } from "../config.js";
import type { RetryConfig } from "../config.js";
import {
  createErrorFromResponse,
  isRetryableError,
  NetworkError,
  NotFoundError,
  parseRateLimitHeaders,
  RateLimitError,
  TimeoutError,
  SpooledError,
  type RateLimitInfo,
} from "../errors.js";
import {
  convertRequest,
  convertResponse,
  convertQueryParams,
} from "./casing.js";
import { INVALID_RESPONSE, isNoVerdict, mayHaveArrived } from "./ack.js";
import { isApiAnswer, isForeign, markForeign } from "./api-answer.js";
import { MAX_TIMER_MS, withRetry } from "./retry.js";
import { CircuitBreaker, type CircuitBreakerCall } from "./circuit-breaker.js";
import { parseApiJson } from "./json.js";

/**
 * HTTP methods considered idempotent per HTTP semantics.
 * Automatic retry on ambiguous failures (network/timeout/5xx) is only safe
 * for these; non-idempotent methods (POST/PATCH) may cause duplicate side
 * effects if retried after the request already reached the server.
 */
const IDEMPOTENT_METHODS = new Set<HttpMethod>(["GET", "PUT", "DELETE"]);

/** HTTP methods */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** Query parameters type */
export type QueryParams = Record<string, string | number | boolean | undefined>;

/** Options for a single call. */
export interface RequestOptions {
  /**
   * Cancels the call, also while it waits for a retry. The call then rejects
   * with the signal's reason (an `AbortError` unless you chose another).
   */
  signal?: AbortSignal;
  /**
   * Time for one attempt in milliseconds, the response body included (default:
   * the client's `timeout`)
   */
  timeout?: number;
  /** Send the request once, without the client's retries */
  skipRetry?: boolean;
}

/** Whether earlier attempts of a call may have reached the server. */
export interface AttemptHistory {
  /**
   * An attempt was sent and no usable answer came back (connection lost,
   * timeout, 5xx, 408), so the server may have carried the request out.
   */
  unanswered?: boolean;
}

/** Request options for HTTP client */
export interface HttpRequestOptions extends RequestOptions {
  /** HTTP method (default: GET) */
  method?: HttpMethod;
  /** Request body (will be JSON stringified) */
  body?: unknown;
  /**
   * Raw request body (sent as-is, not JSON stringified).
   * Use this for endpoints that require an exact byte payload (e.g. webhook signature verification).
   */
  rawBody?: string | Uint8Array | ArrayBuffer;
  /** Query parameters */
  params?: QueryParams;
  /**
   * Skip automatically prefixing the path with `/api/v1`.
   * Use this for top-level endpoints like `/health` or `/metrics`.
   */
  skipApiPrefix?: boolean;
  /** Additional headers */
  headers?: Record<string, string>;
  /** Whether to skip case conversion for request body */
  skipRequestConversion?: boolean;
  /** Whether to skip case conversion for response body */
  skipResponseConversion?: boolean;
  /**
   * Send the request even while the circuit breaker is open, and leave its
   * outcome out of the breaker's count.
   *
   * For calls that keep a job alive or report its result: refusing them for
   * the breaker's 30 s lost every lease and every finished result after an
   * outage of a few seconds.
   */
  skipCircuitBreaker?: boolean;
  /** Filled in by the client while the call runs */
  history?: AttemptHistory;
  /**
   * The request is safe to replay even though it is a POST/PATCH, so network
   * errors, timeouts, 5xx and 408 are retried like they are for a GET.
   *
   * Use it only for calls the server makes idempotent: lease-fenced job and
   * worker acks (complete/fail/heartbeat answer a replay with 409) and job
   * creation with an idempotency key (the server returns the existing job).
   */
  idempotent?: boolean;
  /**
   * Never try to refresh the access token when this request gets a 401.
   * Set on the auth calls that the refresh itself makes.
   */
  skipAuthRefresh?: boolean;
}

/** HTTP response wrapper */
export interface HttpResponse<T> {
  /** Response status code */
  status: number;
  /** Response headers */
  headers: Headers;
  /** Parsed response body */
  data: T;
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** What the caller's signal says; an `AbortError` when it says nothing usable. */
function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("This operation was aborted", "AbortError");
}

/**
 * The time limit of one attempt, together with the caller's own signal.
 *
 * It runs until {@link Deadline.dispose}: a limit that ended with the headers
 * let a response body that never came block the call for good.
 */
class Deadline {
  private readonly controller = new AbortController();
  private readonly over: Promise<never>;
  private readonly timer: ReturnType<typeof setTimeout>;
  private readonly onCallerAbort = () => this.controller.abort();
  private timedOut = false;

  constructor(
    private readonly timeoutMs: number,
    private readonly caller?: AbortSignal,
  ) {
    this.over = new Promise((_resolve, reject) => {
      this.signal.addEventListener("abort", () => reject(new Error("over")), {
        once: true,
      });
    });
    // It may fire while nobody waits for it.
    this.over.catch(() => {});
    this.timer = setTimeout(
      () => {
        this.timedOut = true;
        this.controller.abort();
      },
      Math.min(timeoutMs, MAX_TIMER_MS),
    );
    if (caller?.aborted) {
      this.controller.abort();
    } else {
      caller?.addEventListener("abort", this.onCallerAbort, { once: true });
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /**
   * Settle like `work`, or reject when the time is up or the caller aborts,
   * even if `work` ignores the signal. Anything else that goes wrong is a
   * {@link NetworkError}.
   */
  async run<T>(work: () => Promise<T>): Promise<T> {
    try {
      this.throwIfAborted();
      return await Promise.race([work(), this.over]);
    } catch (error) {
      this.throwIfAborted();
      if (this.timedOut) {
        throw new TimeoutError(
          `Request timed out after ${this.timeoutMs}ms`,
          this.timeoutMs,
        );
      }
      if (error instanceof SpooledError) {
        throw error;
      }
      const cause = error instanceof Error ? error : undefined;
      throw new NetworkError(
        `Network request failed: ${cause?.message ?? "Unknown error"}`,
        cause,
      );
    }
  }

  throwIfAborted(): void {
    if (this.caller?.aborted) {
      throw abortReason(this.caller);
    }
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.caller?.removeEventListener("abort", this.onCallerAbort);
  }
}

/** Drop a body nobody reads, so that its connection can be used again. */
function discardBody(response: Response): void {
  response.body?.cancel().catch(() => {});
}

/**
 * A redirect as an error.
 *
 * `fetch` would follow it: an admin key or webhook token goes to the new host,
 * and after a 301 or 302 a POST arrives as a GET without its body, so a call
 * that created nothing looked like a success.
 */
function redirectError(url: string, response: Response): SpooledError {
  let target: string | undefined;
  try {
    // Without the query: it can hold a token.
    const { origin, pathname } = new URL(
      response.headers.get("Location")!,
      url,
    );
    target = `${origin}${pathname}`;
  } catch {
    // No Location, or not a URL. A browser hides it altogether.
  }
  return new SpooledError(
    `The API answered with a redirect${target ? ` to ${target}` : ""}. ` +
      "Redirects are not followed; set baseUrl to the final address of the API.",
    response.status,
    "REDIRECT",
    target ? { location: target } : undefined,
  );
}

/**
 * The error for a success that says nothing. The text of the answer stays out of
 * it: it can be a page meant for somebody else.
 */
function invalidResponse(message: string, response: Response): SpooledError {
  const error = new SpooledError(
    message,
    response.status,
    INVALID_RESPONSE,
    undefined,
    response.headers.get("X-Request-Id") ?? undefined,
  );
  const isFromApi = isApiAnswer(response.headers.get("X-Api-Version"), null);
  return isFromApi ? error : markForeign(error);
}

/**
 * HTTP Client class
 *
 * Handles all HTTP communication with the Spooled API.
 */
export class HttpClient {
  private readonly config: ResolvedConfig;
  private readonly circuitBreaker: CircuitBreaker;
  private readonly debug: DebugFn | null;
  private readonly baseUrl: string;

  /** Current authentication token (API key or JWT) */
  private authToken: string | undefined;

  /** Optional function to mint a fresh access token (set when auto-refresh is enabled) */
  private refreshTokenFn: (() => Promise<string>) | null = null;
  /** Whether the current access token is known to have run out */
  private isTokenExpired: () => boolean = () => false;

  /**
   * The refresh currently in flight, shared by every request that gets a 401
   * meanwhile. A boolean guard here made the second concurrent 401 skip the
   * refresh and fail even though the token was about to be replaced.
   */
  private refreshInFlight: Promise<boolean> | null = null;

  /** Rate-limit headers of the most recent response that carried them */
  private lastRateLimit: RateLimitInfo | undefined;

  constructor(config: ResolvedConfig, circuitBreaker: CircuitBreaker) {
    this.config = config;
    this.circuitBreaker = circuitBreaker;
    this.debug = config.debug;
    this.baseUrl = normalizeBaseUrl(config.baseUrl);

    // Set initial auth token
    this.authToken = config.accessToken ?? config.apiKey;
  }

  /**
   * Set the authentication token
   */
  setAuthToken(token: string): void {
    this.authToken = token;
  }

  /**
   * The `X-RateLimit-*` (and `Retry-After`) values of the most recent
   * response that carried them, successful or not. `undefined` until such a
   * response arrives. With concurrent requests it is the last one to finish.
   */
  getLastRateLimitInfo(): RateLimitInfo | undefined {
    return this.lastRateLimit ? { ...this.lastRateLimit } : undefined;
  }

  /**
   * Set the token refresh function.
   *
   * When set, an expired-token 401 on the data plane triggers a single
   * refresh + retry of the original request with the new token.
   *
   * @param isExpired - Optional: whether the current token has run out. Such a
   *   token is replaced before the request instead of after its 401.
   */
  setRefreshTokenFn(
    fn: () => Promise<string>,
    isExpired: () => boolean = () => false,
  ): void {
    this.refreshTokenFn = fn;
    this.isTokenExpired = isExpired;
  }

  /**
   * Refresh the access token once for all callers.
   *
   * Resolves true when a new token is installed, false when the refresh failed
   * (the caller then surfaces its original 401).
   */
  private refreshAuthToken(): Promise<boolean> {
    if (!this.refreshInFlight) {
      const refresh = this.refreshTokenFn!;
      this.refreshInFlight = (async () => {
        try {
          this.setAuthToken(await refresh());
          return true;
        } catch (refreshError) {
          const message =
            refreshError instanceof Error ? refreshError.message : "unknown";
          this.debug?.("Token refresh failed", { error: message });
          return false;
        } finally {
          this.refreshInFlight = null;
        }
      })();
    }
    return this.refreshInFlight;
  }

  /**
   * Build full URL with query parameters
   */
  private buildUrl(
    path: string,
    params?: Record<string, string | number | boolean | undefined>,
    skipApiPrefix?: boolean,
  ): string {
    // Ensure path starts with /api/v1 unless explicitly skipped
    const fullPath = skipApiPrefix
      ? path
      : path.startsWith("/api/")
        ? path
        : `${API_BASE_PATH}${path}`;
    const url = new URL(`${this.baseUrl}${fullPath}`);

    if (params) {
      const convertedParams = convertQueryParams(params);
      for (const [key, value] of Object.entries(convertedParams)) {
        url.searchParams.append(key, value);
      }
    }

    return url.toString();
  }

  /**
   * Build request headers
   */
  private buildHeaders(customHeaders?: Record<string, string>): Headers {
    const headers = new Headers();

    // Add default headers
    for (const [key, value] of Object.entries(this.config.headers)) {
      headers.set(key, value);
    }

    // Add user agent
    headers.set("User-Agent", this.config.userAgent);

    // Add auth token if available
    if (this.authToken) {
      headers.set("Authorization", `Bearer ${this.authToken}`);
    }

    // Add custom headers
    if (customHeaders) {
      for (const [key, value] of Object.entries(customHeaders)) {
        headers.set(key, value);
      }
    }

    return headers;
  }

  /**
   * The request body as it goes on the wire.
   *
   * Encoded once, before the first attempt: `JSON.stringify` throws on a BigInt
   * or a cycle, which is a mistake in the caller's data and not a failed
   * request to repeat.
   */
  private encodeBody(options: HttpRequestOptions): RequestInit["body"] {
    if ((options.method ?? "GET") === "GET") {
      return undefined;
    }
    if (options.rawBody !== undefined) {
      return options.rawBody as unknown as RequestInit["body"];
    }
    if (options.body === undefined) {
      return undefined;
    }
    return JSON.stringify(
      options.skipRequestConversion
        ? options.body
        : convertRequest(options.body),
    );
  }

  /**
   * Execute a single HTTP request (no retry)
   */
  private async executeRequest<T>(
    url: string,
    body: RequestInit["body"],
    options: HttpRequestOptions,
    hasRefreshed = false,
  ): Promise<HttpResponse<T>> {
    const method = options.method ?? "GET";
    const canRefresh = this.refreshTokenFn !== null && !options.skipAuthRefresh;

    // A token known to have run out only buys a 401. When the refresh fails the
    // request goes out with the old token and reports that 401.
    if (canRefresh && !hasRefreshed && this.isTokenExpired()) {
      await this.refreshAuthToken();
    }

    // The token this attempt is sent with; a 401 for an older token than the
    // current one only needs a replay, not another refresh.
    const tokenUsed = this.authToken;
    const headers = this.buildHeaders(options.headers);
    // The default `Content-Type: application/json` is only true when there is a
    // body. An empty body that claims to be JSON makes the API's optional-body
    // extractors (e.g. POST /queues/{name}/pause) fail with "EOF while parsing".
    if (body === undefined) {
      headers.delete("Content-Type");
    }

    const timeout = options.timeout ?? this.config.timeout;
    this.debug?.(`${method} ${url}`, { timeout, hasBody: !!options.body });

    const deadline = new Deadline(timeout, options.signal);
    try {
      const response = await deadline.run(() =>
        this.config.fetch(url, {
          method,
          headers,
          body,
          redirect: "manual",
          signal: deadline.signal,
        }),
      );

      this.debug?.(`Response: ${response.status}`, { url });

      this.recordRateLimit(response.headers);

      if (
        response.type === "opaqueredirect" ||
        REDIRECT_STATUSES.has(response.status)
      ) {
        discardBody(response);
        throw redirectError(url, response);
      }

      if (response.ok) {
        return {
          status: response.status,
          headers: response.headers,
          data: await this.readData<T>(url, response, deadline, options),
        };
      }

      // On an expired-token 401, refresh the access token (once, shared by
      // every concurrent request) and replay the original request. Replays are
      // limited to one per request, and the auth calls the refresh itself makes
      // are exempt, so a genuinely invalid credential can't loop.
      const replay = response.status === 401 && canRefresh && !hasRefreshed;
      if (!replay) {
        throw await this.readError(response, deadline);
      }
      if (this.authToken === tokenUsed) {
        const refreshed = await this.refreshAuthToken();
        if (!refreshed) {
          throw await this.readError(response, deadline);
        }
      }
      discardBody(response);
    } finally {
      deadline.dispose();
    }
    return this.executeRequest<T>(url, body, options, true);
  }

  /** Parse the body of a successful response. */
  private async readData<T>(
    url: string,
    response: Response,
    deadline: Deadline,
    options: HttpRequestOptions,
  ): Promise<T> {
    if (response.status === 204) {
      return undefined as T;
    }
    const text = await deadline.run(() => response.text());
    const contentType = response.headers.get("Content-Type") || "";
    if (!contentType.includes("application/json")) {
      const isPage =
        contentType.includes("text/html") ||
        // The text of a proxy. The API answers in JSON, except for its metrics.
        (contentType.startsWith("text/") &&
          new URL(url).pathname.includes(`${API_BASE_PATH}/`));
      if (isPage && !isApiAnswer(response.headers.get("X-Api-Version"), null)) {
        // A login page or a parked domain. Taken for an answer, it would make a
        // job look created or a result look recorded.
        throw invalidResponse(
          "The server answered with a web page instead of JSON. Is baseUrl right?",
          response,
        );
      }
      // Non-JSON response (e.g. Prometheus metrics text)
      return text as unknown as T;
    }
    // response.json() parses every number as a float64, which changes an
    // integer above 2^53 before a job handler can see it. Parse the text so
    // those integers stay exact inside payload/result (and the other
    // free-form fields) and arrive as decimal strings.
    let rawData: T;
    try {
      rawData = parseApiJson(text) as T;
    } catch {
      // Without the cause: its message quotes the text.
      throw invalidResponse("The server's answer is not valid JSON", response);
    }
    return options.skipResponseConversion ? rawData : convertResponse(rawData);
  }

  /** The error for a response with an error status. */
  private async readError(
    response: Response,
    deadline: Deadline,
  ): Promise<SpooledError> {
    const error = await createErrorFromResponse(response, () =>
      deadline.run(() => response.text()),
    );
    // A body cut short by the timeout still leaves the status, which says more
    // than "timed out". An abort is the caller's own doing.
    deadline.throwIfAborted();

    const { pathname } = new URL(this.baseUrl);
    const foreign = isForeign(error);
    if (
      error.statusCode === 404 &&
      pathname !== "/" &&
      (foreign || /no route matches/i.test(error.message))
    ) {
      // A proxy without a backend, or a path that leads nowhere, which would
      // never pass.
      const explained = new NotFoundError(
        `There is no Spooled API at this address. If that lasts, check the path in baseUrl ("${pathname}"). The answer was: ${error.message}`,
        error.code,
        error.details,
        error.requestId,
      );
      return foreign ? markForeign(explained) : explained;
    }
    return error;
  }

  /** Remember the rate-limit headers of a response that has them. */
  private recordRateLimit(headers: Headers | undefined): void {
    if (
      !headers ||
      typeof headers.get !== "function" ||
      (headers.get("X-RateLimit-Limit") === null &&
        headers.get("X-RateLimit-Remaining") === null)
    ) {
      return;
    }
    this.lastRateLimit = parseRateLimitHeaders(headers);
  }

  /**
   * Make an HTTP request with retry and circuit breaker
   */
  async request<T>(
    path: string,
    options: HttpRequestOptions = {},
  ): Promise<HttpResponse<T>> {
    const url = this.buildUrl(path, options.params, options.skipApiPrefix);
    const method = options.method ?? "GET";
    const body = this.encodeBody(options);
    const { signal, history } = options;

    const send = async (): Promise<HttpResponse<T>> => {
      try {
        return await this.executeRequest<T>(url, body, options);
      } catch (error) {
        if (history && mayHaveArrived(error)) {
          history.unanswered = true;
        }
        throw error;
      }
    };
    const call: CircuitBreakerCall = {
      isCancelled: () => signal?.aborted === true,
    };
    const execute = options.skipCircuitBreaker
      ? send
      : () => this.circuitBreaker.execute(send, call);

    try {
      if (options.skipRetry) {
        return await execute();
      }
      return await withRetry(execute, {
        config: this.resolveRetryConfig(method, options),
        signal,
        onRetry: (attempt, error, delayMs) => {
          this.debug?.(`Retry attempt ${attempt} after ${delayMs}ms`, {
            error: error.message,
          });
        },
      });
    } catch (error) {
      throw signal?.aborted ? abortReason(signal) : error;
    }
  }

  /**
   * Determine whether a request carries an idempotency key (making a
   * non-idempotent method safe to retry).
   */
  private hasIdempotencyKey(options: HttpRequestOptions): boolean {
    if (!options.headers) {
      return false;
    }
    return Object.keys(options.headers).some(
      (key) => key.toLowerCase() === "idempotency-key",
    );
  }

  /**
   * Resolve the retry configuration for a request.
   *
   * Idempotent methods (GET/PUT/DELETE), any request carrying an idempotency
   * key and any request marked `idempotent` retry normally. Non-idempotent
   * methods (POST/PATCH) otherwise must NOT be retried on ambiguous failures
   * (network/timeout/5xx) — doing so risks duplicate jobs, double claims,
   * etc. They are still retried on a rate-limit 429, which is rejected before
   * the server processes the request and is therefore side-effect-free. A
   * quota 429 is never retried: it does not clear for hours.
   */
  private resolveRetryConfig(
    method: HttpMethod,
    options: HttpRequestOptions,
  ): RetryConfig {
    const base = this.config.retry;

    if (options.skipCircuitBreaker && !base.retryOn) {
      // A proxy that answers in place of the API is no verdict about the job.
      return {
        ...base,
        retryOn: (error) => isRetryableError(error) || isNoVerdict(error),
      };
    }
    if (
      options.idempotent ||
      IDEMPOTENT_METHODS.has(method) ||
      this.hasIdempotencyKey(options)
    ) {
      return base;
    }

    return {
      ...base,
      retryOn: (error, attempt) => {
        if (error instanceof RateLimitError) {
          if (error.isQuota) {
            return false;
          }
          return base.retryOn ? base.retryOn(error, attempt) : true;
        }
        return false;
      },
    };
  }

  /**
   * Make a GET request
   */
  async get<T>(
    path: string,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    const response = await this.request<T>(path, { ...options, method: "GET" });
    return response.data;
  }

  /**
   * Make a POST request
   */
  async post<T>(
    path: string,
    body?: unknown,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    const response = await this.request<T>(path, {
      ...options,
      method: "POST",
      body,
    });
    return response.data;
  }

  /**
   * Make a PUT request
   */
  async put<T>(
    path: string,
    body?: unknown,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    const response = await this.request<T>(path, {
      ...options,
      method: "PUT",
      body,
    });
    return response.data;
  }

  /**
   * Make a PATCH request
   */
  async patch<T>(
    path: string,
    body?: unknown,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    const response = await this.request<T>(path, {
      ...options,
      method: "PATCH",
      body,
    });
    return response.data;
  }

  /**
   * Make a DELETE request
   */
  async delete<T = void>(
    path: string,
    options?: Omit<HttpRequestOptions, "method" | "body">,
  ): Promise<T> {
    const response = await this.request<T>(path, {
      ...options,
      method: "DELETE",
    });
    return response.data;
  }
}

/**
 * Create an HTTP client instance
 */
export function createHttpClient(
  config: ResolvedConfig,
  circuitBreaker: CircuitBreaker,
): HttpClient {
  return new HttpClient(config, circuitBreaker);
}
