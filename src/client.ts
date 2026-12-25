/**
 * Spooled Client
 *
 * Main entry point for the Spooled SDK.
 */

import type { SpooledClientConfig } from "./config.js";
import { AuthenticationError, ServerError } from "./errors.js";
import { isUnreachable } from "./utils/ack.js";
import { decodeJwtExp, SpooledRestClient } from "./rest-client.js";
import { SpooledRealtime } from "./realtime/index.js";
import type { SpooledRealtimeOptions } from "./realtime/index.js";
import { SpooledGrpcClient } from "./grpc/client.js";

export { decodeJwtExp };

/**
 * Spooled Cloud SDK Client
 *
 * @example
 * ```typescript
 * const client = new SpooledClient({
 *   apiKey: 'sk_live_...'
 * });
 *
 * // Create a job
 * const result = await client.jobs.create({
 *   queueName: 'my-queue',
 *   payload: { message: 'Hello, World!' }
 * });
 *
 * // List queues
 * const queues = await client.queues.list();
 * ```
 */
export class SpooledClient extends SpooledRestClient {
  private _grpc: SpooledGrpcClient | null = null;
  /** `fetch` was given as an option, so every request has to go through it. */
  private readonly hasOwnFetch: boolean;
  /** Realtime connections in use, for close(). */
  private readonly realtimeClients = new Set<SpooledRealtime>();

  /**
   * Cached JWT for realtime connections (API-key auth path).
   *
   * The realtime layer requests a token on every (re)connect. Minting a brand
   * new JWT via POST /auth/login each time trips the login rate limit (429)
   * under a reconnect storm, after which realtime can never recover. We cache
   * the token here — at the client level, shared across reconnects — and reuse
   * it until it nears expiry.
   */
  private cachedJwt: string | null = null;
  /** The login in flight, shared by connections that reconnect together. */
  private jwtLogin: {
    token: Promise<string>;
    /** Cancels the login once nobody waits for it any more. */
    leave: () => void;
    waiting: number;
  } | null = null;

  constructor(options: SpooledClientConfig) {
    super(options);
    this.hasOwnFetch = !!options.fetch && options.fetch !== globalThis.fetch;
  }

  /**
   * Real gRPC client for high-performance operations (HTTP/2 + Protobuf)
   *
   * The gRPC client is created lazily on first access to avoid
   * loading the proto file unless it's actually needed.
   *
   * @example
   * ```typescript
   * // Enqueue via gRPC
   * const { jobId } = await client.grpc.queue.enqueue({
   *   queueName: 'my-queue',
   *   payload: { message: 'Hello!' },
   * });
   *
   * // Stream jobs
   * for await (const job of client.grpc.queue.streamJobs({
   *   queueName: 'my-queue',
   *   workerId: 'worker-1',
   * })) {
   *   console.log('Job:', job);
   * }
   * ```
   */
  get grpc(): SpooledGrpcClient {
    if (!this._grpc) {
      const grpcAddress = this.resolveGrpcAddress();
      const apiKey = this.config.apiKey;

      if (!apiKey) {
        throw new AuthenticationError("gRPC client requires an API key");
      }

      this._grpc = new SpooledGrpcClient({
        address: grpcAddress,
        apiKey,
        useTls: this.config.grpcUseTls,
        timeout: this.config.timeout,
      });
    }
    return this._grpc;
  }

  /**
   * Create a realtime connection for WebSocket or SSE events
   *
   * @example
   * ```typescript
   * const realtime = await client.realtime();
   *
   * realtime.on('job.created', (event) => {
   *   console.log('New job:', event.jobId);
   * });
   *
   * await realtime.connect();
   * await realtime.subscribe({ queueName: 'my-queue' });
   * ```
   */
  async realtime(options?: SpooledRealtimeOptions): Promise<SpooledRealtime> {
    // Get an initial JWT (fails fast on auth errors at call time). With
    // `retryInitialConnect` an API that is away is no reason to fail: the
    // connection asks for the token again on every attempt.
    let token = "";
    try {
      token = await this.getJwtToken();
    } catch (error) {
      const passes = isUnreachable(error) || error instanceof ServerError;
      if (!options?.retryInitialConnect || !passes) throw error;
      this.config.debug?.("Realtime sign-in failed, will try again", error);
    }

    const realtime = new SpooledRealtime({
      baseUrl: this.config.baseUrl,
      wsUrl: this.config.wsUrl,
      token,
      // Provider the realtime layer calls on every (re)connect. It returns a
      // cached JWT and only re-logs-in when the token is absent, near expiry,
      // or the transport asks to force a refresh (e.g. after a 401 upgrade).
      tokenProvider: (forceRefresh, signal) =>
        this.getJwtToken(forceRefresh, signal),
      ...(this.hasOwnFetch ? { fetch: this.config.fetch } : {}),
      ...options,
      // Only forward debug when the client actually has a logger, so we never
      // hand the realtime layer an explicit `debug: undefined`. The WS/SSE
      // constructors also guard against this, but keeping the undefined out of
      // the option object makes the intent clear at the call site.
      ...(this.config.debug ? { debug: this.config.debug } : {}),
    });
    // Held only while in use: a client that makes one connection per visitor
    // must not keep every finished one.
    realtime.watchState((state) => {
      if (state === "disconnected") {
        this.realtimeClients.delete(realtime);
      } else {
        this.realtimeClients.add(realtime);
      }
    });
    return realtime;
  }

  /**
   * Get or acquire a JWT token for realtime connections.
   *
   * The realtime layer calls this on every (re)connect. We cache the JWT and
   * reuse it until it nears expiry so a reconnect storm doesn't hammer
   * /auth/login and trip its rate limit. A fresh login happens only when the
   * cached token is absent, within ~60s of its `exp`, or a refresh is forced.
   *
   * @param forceRefresh Bypass the cache and mint a new token. Set by the
   *   transport when the server rejected the current token (e.g. a 401 on the
   *   WebSocket upgrade), so a stale/revoked token is replaced without waiting
   *   for it to expire.
   * @param signal Aborted when a connection stops waiting for the token.
   */
  private async getJwtToken(
    forceRefresh = false,
    signal?: AbortSignal,
  ): Promise<string> {
    // A JWT access token supplied directly: reuse it, refreshing via the
    // refresh token when it nears expiry (or when a refresh is forced).
    const { accessToken, refreshToken } = this.config;
    if (accessToken) {
      if (refreshToken === undefined || !this.config.autoRefreshToken) {
        // There is no other token to give. Ask whether this one still counts: it
        // throws when not, and not every WebSocket can tell that from an outage.
        if (forceRefresh) {
          await this.auth.me();
        }
        return accessToken;
      }
      return forceRefresh || this.shouldRefreshToken()
        ? this.refreshAccessToken()
        : accessToken;
    }

    // API-key auth: exchange the key for a JWT once, then reuse the cached JWT
    // across (re)connects until it nears expiry. Only then log in again.
    if (this.config.apiKey) {
      if (forceRefresh) {
        this.cachedJwt = null;
      }
      if (this.cachedJwt && !isJwtNearExpiry(this.cachedJwt)) {
        return this.cachedJwt;
      }
      return this.loginForJwt(signal);
    }

    throw new AuthenticationError(
      "No authentication method available for realtime connection",
    );
  }

  /**
   * Exchange the API key for a JWT via /auth/login and cache the result.
   *
   * The JWT belongs to the realtime transport only. It must NOT replace the
   * REST bearer: an API-key client has no refresh token wired into its HTTP
   * layer, so after the JWT's 24 h lifetime every REST call (claim, complete,
   * heartbeat, create) would have failed with 401 for good. REST keeps using
   * the API key; realtime re-mints its own JWT near expiry (see
   * `getJwtToken`).
   *
   * Concurrent callers share a single in-flight login so a burst of reconnects
   * (e.g. WebSocket and SSE at once) issues just one request.
   */
  private async loginForJwt(signal?: AbortSignal): Promise<string> {
    if (!this.jwtLogin) {
      const controller = new AbortController();
      const login = {
        waiting: 0,
        leave: () => {
          if (--login.waiting === 0) {
            controller.abort();
            this.jwtLogin = null;
          }
        },
        token: this.auth
          .login(
            { apiKey: this.config.apiKey! },
            // A reconnect that fails is repeated by the connection itself.
            { signal: controller.signal, skipRetry: signal !== undefined },
          )
          .then(({ accessToken }) => {
            // Cached for future (re)connects; `http` auth is left alone.
            this.cachedJwt = accessToken;
            return accessToken;
          })
          .finally(() => {
            if (this.jwtLogin === login) {
              this.jwtLogin = null;
            }
          }),
      };
      this.jwtLogin = login;
    }

    const { token, leave } = this.jwtLogin;
    this.jwtLogin.waiting++;
    signal?.addEventListener("abort", leave, { once: true });
    try {
      return await token;
    } finally {
      signal?.removeEventListener("abort", leave);
    }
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
  override withOptions(options: Partial<SpooledClientConfig>): SpooledClient {
    return new SpooledClient(this.mergeOptions(options));
  }

  /**
   * Resolve gRPC address (host:port format)
   */
  private resolveGrpcAddress(): string {
    return this.config.grpcAddress;
  }

  /**
   * Close all connections: gRPC, and every realtime connection this client
   * made. The client itself can still be used afterwards.
   */
  close(): void {
    for (const realtime of [...this.realtimeClients]) {
      realtime.disconnect();
    }
    this.realtimeClients.clear();
    if (this._grpc) {
      this._grpc.close();
      this._grpc = null;
    }
  }
}

/**
 * Create a new SpooledClient instance
 *
 * @example
 * ```typescript
 * const client = createClient({
 *   apiKey: process.env.SPOOLED_API_KEY
 * });
 * ```
 */
export function createClient(options: SpooledClientConfig): SpooledClient {
  return new SpooledClient(options);
}

/**
 * True when a token is missing an `exp` we can read or is within `skewMs` of it.
 * A token whose expiry can't be decoded is treated as expiring, so we fall back
 * to a fresh login rather than reuse a token we can't reason about.
 */
export function isJwtNearExpiry(token: string, skewMs = 60_000): boolean {
  const exp = decodeJwtExp(token);
  if (exp === null) {
    return true;
  }
  return Date.now() >= exp * 1000 - skewMs;
}
