/**
 * The client for the REST API: everything but gRPC and realtime events, which
 * need Node.js modules. `SpooledClient` adds those two.
 */

import {
  type SpooledClientConfig,
  type ResolvedConfig,
  resolveConfig,
  validateConfig,
} from "./config.js";
import { AuthenticationError, type RateLimitInfo } from "./errors.js";
import { HttpClient, createHttpClient } from "./utils/http.js";
import {
  CircuitBreaker,
  createCircuitBreaker,
} from "./utils/circuit-breaker.js";
import {
  AuthResource,
  JobsResource,
  QueuesResource,
  WorkersResource,
  SchedulesResource,
  WorkflowsResource,
  WebhooksResource,
  ApiKeysResource,
  OrganizationsResource,
  BillingResource,
  DashboardResource,
  HealthResource,
  MetricsResource,
  AdminResource,
  WebhookIngestionResource,
} from "./resources/index.js";

/**
 * Client for the REST API of Spooled Cloud
 *
 * The same as `SpooledClient` without `grpc` and `realtime()`. It uses nothing
 * but `fetch`, so it is small in a bundle and runs in a browser or on an edge
 * runtime as well.
 *
 * @example
 * ```typescript
 * import { SpooledRestClient } from "@spooled/sdk/rest";
 *
 * const client = new SpooledRestClient({ apiKey: "sk_live_..." });
 * await client.jobs.create({ queueName: "my-queue", payload: { n: 1 } });
 * ```
 */
export class SpooledRestClient {
  protected readonly config: ResolvedConfig;
  private readonly http: HttpClient;
  private readonly circuitBreaker: CircuitBreaker;

  /** Authentication operations */
  readonly auth: AuthResource;

  /** Job operations */
  readonly jobs: JobsResource;

  /** Queue operations */
  readonly queues: QueuesResource;

  /** Worker operations */
  readonly workers: WorkersResource;

  /** Schedule operations */
  readonly schedules: SchedulesResource;

  /** Workflow operations */
  readonly workflows: WorkflowsResource;

  /** Outgoing webhook operations */
  readonly webhooks: WebhooksResource;

  /** API key operations */
  readonly apiKeys: ApiKeysResource;

  /** Organization operations */
  readonly organizations: OrganizationsResource;

  /** Billing operations */
  readonly billing: BillingResource;

  /** Dashboard operations */
  readonly dashboard: DashboardResource;

  /** Health endpoints (public) */
  readonly health: HealthResource;

  /** Metrics endpoint (public) */
  readonly metrics: MetricsResource;

  /** Admin endpoints (requires adminKey) */
  readonly admin: AdminResource;

  /** Webhook ingestion endpoints (signature-based) */
  readonly ingest: WebhookIngestionResource;

  /** Token refresh state */
  private refreshPromise: Promise<string> | null = null;
  private tokenExpiresAt: number | null = null;

  constructor(options: SpooledClientConfig) {
    // Resolve and validate configuration
    this.config = resolveConfig(options);
    validateConfig(this.config);

    // Create circuit breaker
    this.circuitBreaker = createCircuitBreaker(this.config.circuitBreaker);

    // Create HTTP client
    this.http = createHttpClient(this.config, this.circuitBreaker);

    const expiry = decodeJwtExp(this.config.accessToken ?? "");
    this.tokenExpiresAt = expiry === null ? null : expiry * 1000;

    // Set up token refresh if using JWT
    if (
      this.config.accessToken &&
      this.config.refreshToken &&
      this.config.autoRefreshToken
    ) {
      this.http.setRefreshTokenFn(
        this.refreshAccessToken.bind(this),
        () => this.tokenExpiresAt !== null && Date.now() >= this.tokenExpiresAt,
      );
    }

    // Create resource instances
    this.auth = new AuthResource(this.http, () => this.config.refreshToken);
    this.jobs = new JobsResource(this.http);
    this.queues = new QueuesResource(this.http);
    this.workers = new WorkersResource(this.http);
    this.schedules = new SchedulesResource(this.http);
    this.workflows = new WorkflowsResource(this.http);
    this.webhooks = new WebhooksResource(this.http);
    this.apiKeys = new ApiKeysResource(this.http);
    this.organizations = new OrganizationsResource(this.http);
    this.billing = new BillingResource(this.http);
    this.dashboard = new DashboardResource(this.http);
    this.health = new HealthResource(this.http);
    this.metrics = new MetricsResource(this.http);
    this.admin = new AdminResource(this.http, this.config.adminKey);
    this.ingest = new WebhookIngestionResource(this.http);

    this.config.debug?.("SpooledClient initialized", {
      baseUrl: this.config.baseUrl,
      hasApiKey: !!this.config.apiKey,
      hasAccessToken: !!this.config.accessToken,
    });
  }

  /**
   * Check if token should be refreshed
   */
  protected shouldRefreshToken(): boolean {
    if (!this.tokenExpiresAt) {
      return false;
    }
    // Refresh 5 minutes before expiry
    const bufferMs = 5 * 60 * 1000;
    return Date.now() >= this.tokenExpiresAt - bufferMs;
  }

  /**
   * Refresh the access token
   */
  protected async refreshAccessToken(): Promise<string> {
    // Deduplicate concurrent refresh requests
    if (this.refreshPromise) {
      return this.refreshPromise;
    }

    if (!this.config.refreshToken) {
      throw new AuthenticationError("No refresh token available");
    }

    this.refreshPromise = this.doRefreshToken();

    try {
      return await this.refreshPromise;
    } finally {
      this.refreshPromise = null;
    }
  }

  /**
   * Actually perform the token refresh
   */
  private async doRefreshToken(): Promise<string> {
    const response = await this.auth.refresh({
      refreshToken: this.config.refreshToken!,
    });

    // Update state
    this.http.setAuthToken(response.accessToken);
    this.tokenExpiresAt = Date.now() + response.expiresIn * 1000;
    (this.config as ResolvedConfig).accessToken = response.accessToken;

    this.config.debug?.("Token refreshed successfully");

    return response.accessToken;
  }

  /**
   * Get current configuration (read-only)
   */
  getConfig(): Readonly<ResolvedConfig> {
    return this.config;
  }

  /**
   * Rate-limit state from the most recent response that carried
   * `X-RateLimit-*` headers (API 0.1.122+): `limit`, `remaining`, `reset`
   * (from the Unix-seconds header), `scope` and, after a 429, `retryAfter`.
   * `undefined` until such a response arrives, and for servers or routes that
   * do not send the headers. A 429 also carries the same values on
   * `RateLimitError.rateLimitInfo`.
   */
  getRateLimitInfo(): RateLimitInfo | undefined {
    return this.http.getLastRateLimitInfo();
  }

  /**
   * Get circuit breaker statistics
   */
  getCircuitBreakerStats() {
    return this.circuitBreaker.getStats();
  }

  /**
   * Reset the circuit breaker
   */
  resetCircuitBreaker(): void {
    this.circuitBreaker.reset();
  }

  /**
   * Create a new client with different options
   *
   * A new `apiKey` or `accessToken` replaces the whole identity: the other
   * credentials of this client are not carried over (`adminKey` is, it does not
   * belong to an organization). A new `baseUrl` also changes the realtime
   * address, unless you pass a `wsUrl` with it, and `grpcUseTls` holds for the
   * `grpcAddress` it was given with.
   */
  withOptions(options: Partial<SpooledClientConfig>): SpooledRestClient {
    return new SpooledRestClient(this.mergeOptions(options));
  }

  /** The options of this client with others on top, for `withOptions()`. */
  protected mergeOptions(
    options: Partial<SpooledClientConfig>,
  ): SpooledClientConfig {
    const { config } = this;
    const isNewIdentity =
      options.apiKey !== undefined || options.accessToken !== undefined;
    return {
      ...(!isNewIdentity && {
        apiKey: config.apiKey,
        accessToken: config.accessToken,
        refreshToken: config.refreshToken,
      }),
      ...(options.baseUrl === undefined && { wsUrl: config.wsUrl }),
      ...(options.grpcAddress === undefined && {
        grpcUseTls: config.grpcUseTls,
      }),
      adminKey: config.adminKey,
      grpcAddress: config.grpcAddress,
      baseUrl: config.baseUrl,
      timeout: config.timeout,
      retry: config.retry,
      circuitBreaker: config.circuitBreaker,
      headers: config.headers,
      fetch: config.fetch,
      userAgent: config.userAgent,
      debug: config.debug ?? undefined,
      autoRefreshToken: config.autoRefreshToken,
      ...options,
    };
  }
}

/**
 * Decode a JWT's `exp` claim (seconds since epoch) without verifying the
 * signature — we only need the expiry to decide when to refresh, not to trust
 * the token. Returns null for a malformed token or one with no numeric `exp`.
 */
export function decodeJwtExp(token: string): number | null {
  const parts = token.split(".");
  if (parts.length < 2) {
    return null;
  }
  try {
    const payload = JSON.parse(base64UrlDecode(parts[1])) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp : null;
  } catch {
    return null;
  }
}

/** Base64url-decode a JWT segment to a UTF-8 string, across Node and browsers. */
function base64UrlDecode(segment: string): string {
  const b64 = segment.replace(/-/g, "+").replace(/_/g, "/");
  // Prefer Node's Buffer; fall back to atob for browsers / non-Node runtimes.
  // Referenced via globalThis so neither global is a hard dependency.
  if (typeof globalThis.Buffer !== "undefined") {
    return globalThis.Buffer.from(b64, "base64").toString("utf8");
  }
  const binary = globalThis.atob(b64);
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  return new globalThis.TextDecoder().decode(bytes);
}
