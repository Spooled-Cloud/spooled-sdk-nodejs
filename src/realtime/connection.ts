/**
 * The life of a realtime connection, shared by the WebSocket and the SSE
 * client: connecting, noticing that a connection died, and connecting again
 * until the user calls `disconnect()`. A first `connect()` that fails ends it.
 *
 * There is at most one of these at any time: an attempt, an open connection, a
 * timer for the next attempt. Whatever reports in after it was replaced is
 * ignored.
 */

import type { RealtimeConnectionOptions } from "./types.js";
import { definedOptions, normalizeBaseUrl } from "../config.js";
import {
  AuthenticationError,
  AuthorizationError,
  ServerError,
} from "../errors.js";
import { isUnreachable } from "../utils/ack.js";
import { RealtimeHub } from "./hub.js";

/**
 * How long a connection must stay open before a later end counts as healthy
 * and gives the next reconnect a fresh budget and a short delay. One that the
 * server accepts and closes at once is not healthy, and neither is one that
 * only received the Error event sent before close 1011.
 */
const STABLE_CONNECTION_MS = 30_000;

/** Time for one attempt to connect, getting the token included. */
const CONNECT_TIMEOUT_MS = 30_000;

/**
 * The server sends something every 30 seconds on a WebSocket and every 15 on an
 * event stream. After this much silence the client asks (where it can), and
 * after `GRACE_MS` more it takes the connection for dead: the network can go
 * away without closing anything.
 */
const SILENCE_MS = 45_000;
const GRACE_MS = 15_000;

/**
 * An outage passes. A new token that the server refuses this often in a row does
 * not get better, and neither does a token provider that throws this often for
 * other reasons than an outage.
 */
const MAX_REFUSALS = 3;
const MAX_PROVIDER_FAILURES = 10;

/** The longest delay a timer takes. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/** One connection, open or being opened. */
export interface RealtimeLink {
  /** Ends it in the way the protocol asks for. */
  close(): void;
  /** Drops it without waiting for the other side. */
  abort(): void;
  /** Asks the server for a sign of life. */
  probe?(): void;
  /** Whether `heard()` is called for all that arrives. */
  observable: boolean;
}

/** Why a connection or an attempt ended. */
export interface LinkEnd {
  error: Error;
  /** The server refused the credential. */
  refused?: boolean;
  /** The runtime does not say why, so the credential is one possible reason. */
  unexplained?: boolean;
  /** Trying again gives the same answer. */
  final?: boolean;
  /** The server has sent all there is: the end was expected, not a failure. */
  finished?: boolean;
}

export type ResolvedRealtimeOptions = RealtimeConnectionOptions &
  Required<
    Pick<
      RealtimeConnectionOptions,
      | "autoReconnect"
      | "retryInitialConnect"
      | "maxReconnectAttempts"
      | "reconnectDelay"
      | "maxReconnectDelay"
      | "tokenProvider"
      | "debug"
    >
  >;

export function resolveRealtimeOptions(
  options: RealtimeConnectionOptions,
): ResolvedRealtimeOptions {
  const { reconnectDelay = 1000, maxReconnectDelay = 30_000 } =
    definedOptions(options);
  return {
    // An option given as `undefined` must not replace its default.
    autoReconnect: true,
    retryInitialConnect: false,
    maxReconnectAttempts: Infinity,
    tokenProvider: async () => options.token,
    debug: () => {},
    ...(definedOptions(options) as RealtimeConnectionOptions),
    baseUrl: normalizeBaseUrl(options.baseUrl),
    wsUrl: normalizeBaseUrl(options.wsUrl),
    reconnectDelay: reconnectDelay >= 0 ? reconnectDelay : 1000,
    maxReconnectDelay: maxReconnectDelay > 0 ? maxReconnectDelay : 30_000,
  };
}

/** `dial()` throws it when another attempt would end the same way. */
export class FinalError extends Error {}

/** Marks a rejection as seen, for a promise that nobody awaits. */
function markHandled(promise: Promise<unknown>): void {
  promise.catch(() => {});
}

/** One try to connect. */
export class ConnectAttempt {
  readonly promise: Promise<void>;
  link?: RealtimeLink;
  /** It was repeated with a new token, because the first one was refused. */
  repeated = false;
  private readonly controller = new AbortController();
  private readonly timer: ReturnType<typeof setTimeout>;
  resolve!: () => void;
  reject!: (error: Error) => void;

  constructor(onTimeout: () => void) {
    this.promise = new Promise((resolve, reject) => {
      this.resolve = resolve;
      this.reject = reject;
    });
    this.timer = setTimeout(onTimeout, CONNECT_TIMEOUT_MS);
  }

  /** Aborted when the attempt is over, whichever way it ended. */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  end(): void {
    clearTimeout(this.timer);
    this.controller.abort();
  }
}

export abstract class RealtimeConnection extends RealtimeHub {
  protected readonly options: ResolvedRealtimeOptions;

  private attempt: ConnectAttempt | null = null;
  /** The open connection. */
  protected link: RealtimeLink | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempts = 0;
  /** A connection was open since the user called connect(). */
  private established = false;
  /** When the open connection opened (for the stable-connection check). */
  private connectedAt: number | null = null;

  private watchTimer: ReturnType<typeof setTimeout> | null = null;
  private lastHeard = 0;
  private probed = false;

  /**
   * Why the next attempt needs a new token instead of the cached one: the server
   * refused the last one, or that is one of several possible reasons.
   */
  private renewToken: "refused" | "guess" | null = null;
  /** A new token was tried since the last connection that opened. */
  private triedNewToken = false;
  private tokenIsNew = false;
  /** New tokens refused since the last healthy connection. */
  private refusals = 0;
  /** Failures of the token provider in a row, those of an outage aside. */
  private providerFailures = 0;

  constructor(options: RealtimeConnectionOptions) {
    super();
    this.options = resolveRealtimeOptions(options);
  }

  /**
   * Opens one connection: creates it as `attempt.link` and reports through
   * `opened()` and `ended()`. Has to stop when `attempt.signal` is aborted.
   */
  protected abstract dial(attempt: ConnectAttempt): Promise<void>;

  /** Called before anybody hears that the connection is open. */
  protected onOpened(): void {}

  /**
   * Connect, and stay connected until `disconnect()`.
   *
   * When the first attempt fails, the promise rejects and nothing goes on in the
   * background, unless `retryInitialConnect` is set. Once connected, the client
   * reconnects after every drop. While an attempt is running this joins it, and
   * while the client waits for the next one this starts it at once.
   *
   * When `disconnect()` is called meanwhile, the promise resolves without a
   * connection.
   */
  connect(): Promise<void> {
    if (this.attempt) {
      return this.attempt.promise;
    }
    return this.link ? Promise.resolve() : this.startAttempt();
  }

  /**
   * End the connection and stop reconnecting. No event is delivered afterwards,
   * and a `connect()` that is still waiting resolves.
   */
  disconnect(): void {
    const { attempt, link } = this;
    this.attempt = null;
    this.link = null;
    this.clearReconnectTimer();
    this.stopWatching();
    // A connection that was refused or dropped at once keeps its count, so that
    // a disconnect() and connect() per drop does not turn into a fast loop.
    if (!link || this.wasStable()) {
      this.reconnectAttempts = 0;
    }
    this.connectedAt = null;
    this.established = false;
    this.refusals = 0;

    link?.close();
    if (attempt) {
      attempt.end();
      attempt.link?.abort();
      // Not an error: the user wanted it. A rejection would end a process that
      // calls `connect().then(...)`, or an async function, without a `catch`.
      attempt.resolve();
    }
    this.setState("disconnected");
  }

  /** Replaces the open connection by a new one, without the usual delay. */
  protected redial(): void {
    const { link } = this;
    if (!link) {
      return;
    }
    this.link = null;
    this.connectedAt = null;
    this.stopWatching();
    link.close();
    markHandled(this.startAttempt());
  }

  /** Whether the client is connected or on its way there. */
  protected get active(): boolean {
    return (
      this.attempt !== null ||
      this.link !== null ||
      this.reconnectTimer !== null
    );
  }

  /** The token for one attempt, a new one when the server refused the last. */
  protected async getToken(signal?: AbortSignal): Promise<string> {
    const reason = this.renewToken;
    const force = reason !== null;
    this.renewToken = null;
    try {
      const token = await this.options.tokenProvider(force, signal);
      this.triedNewToken ||= force;
      this.tokenIsNew = force;
      this.providerFailures = 0;
      return token;
    } catch (cause) {
      const message = `Failed to acquire realtime token: ${cause}`;
      if (
        !isOutage(cause) &&
        (cause instanceof AuthenticationError ||
          cause instanceof AuthorizationError ||
          ++this.providerFailures >= MAX_PROVIDER_FAILURES)
      ) {
        this.providerFailures = 0;
        throw new FinalError(message, { cause });
      }
      if (reason === "guess" && !isOutage(cause)) {
        // There may be no new one to get, and the old one may still be right.
        this.triedNewToken = true;
      } else {
        this.renewToken ??= reason;
      }
      throw new Error(message, { cause });
    }
  }

  /** The connection that `attempt` was making is open. */
  protected opened(attempt: ConnectAttempt): void {
    if (this.attempt !== attempt || !attempt.link) {
      return;
    }
    this.attempt = null;
    attempt.end();
    this.link = attempt.link;
    this.connectedAt = Date.now();
    this.triedNewToken = false;
    this.established = true;
    this.startWatching(attempt.link);
    this.onOpened();
    this.setState("connected");
    attempt.resolve();
  }

  /** A connection ended, or did not get to open. */
  protected ended(link: RealtimeLink, end: LinkEnd): void {
    if (this.attempt && this.attempt.link === link) {
      this.failed(this.attempt, end);
    } else if (this.link === link) {
      this.link = null;
      this.stopWatching();
      if (this.wasStable()) {
        this.reconnectAttempts = 0;
        this.refusals = 0;
      }
      this.connectedAt = null;
      link.abort();
      this.reconnectOrStop(end);
    }
  }

  /** Something arrived on the connection. */
  protected heard(link: RealtimeLink): void {
    if (this.link === link) {
      this.lastHeard = Date.now();
      this.probed = false;
    }
  }

  private startAttempt(): Promise<void> {
    this.clearReconnectTimer();
    const attempt = new ConnectAttempt(() =>
      this.failed(attempt, {
        error: new Error(
          `Realtime connection failed: no answer within ${CONNECT_TIMEOUT_MS / 1000} seconds`,
        ),
      }),
    );
    this.attempt = attempt;
    this.setState("connecting");
    if (this.attempt === attempt) {
      this.run(attempt);
    }
    return attempt.promise;
  }

  private run(attempt: ConnectAttempt): void {
    this.dial(attempt).catch((error) =>
      this.failed(attempt, { error, final: error instanceof FinalError }),
    );
  }

  private failed(attempt: ConnectAttempt, end: LinkEnd): void {
    if (this.attempt !== attempt) {
      return;
    }
    if (end.refused && !this.established && !attempt.repeated) {
      // The token came from a cache. Only the refusal of a new one is a reason
      // to tell the user.
      attempt.repeated = true;
      attempt.link?.abort();
      attempt.link = undefined;
      this.renewToken = "refused";
      this.run(attempt);
      return;
    }
    this.attempt = null;
    attempt.end();
    attempt.link?.abort();
    this.reconnectOrStop(end);
    attempt.reject(end.error);
  }

  private reconnectOrStop(end: LinkEnd) {
    const { error, refused, unexplained, final, finished } = end;
    // A login per attempt would run into its rate limit in an outage. So a new
    // token only when the old one was refused, and only once in a row when that
    // is a guess.
    if (refused) {
      this.renewToken = "refused";
      this.refusals += this.tokenIsNew ? 1 : 0;
    } else if (unexplained && !this.triedNewToken) {
      this.renewToken = "guess";
    }

    const { autoReconnect, maxReconnectAttempts, retryInitialConnect } =
      this.options;
    if (
      final ||
      !(this.established || retryInitialConnect) ||
      this.refusals >= MAX_REFUSALS ||
      !autoReconnect ||
      this.reconnectAttempts >= maxReconnectAttempts
    ) {
      this.options.debug("Not reconnecting", error);
      this.established = false;
      this.refusals = 0;
      this.setState("disconnected", finished ? undefined : error);
      return;
    }

    this.reconnectAttempts++;
    const delay = this.nextDelay();
    this.options.debug(
      `Scheduling reconnect attempt ${this.reconnectAttempts} in ${delay}ms`,
      error,
    );
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      markHandled(this.startAttempt());
    }, delay);
    this.setState("reconnecting", error);
  }

  private nextDelay(): number {
    const { reconnectDelay, maxReconnectDelay } = this.options;
    // At least 1 ms to start from: zero would stay zero for ever.
    const delay = Math.min(
      Math.max(reconnectDelay, 1) * 2 ** (this.reconnectAttempts - 1),
      maxReconnectDelay,
    );
    // Up to 25% on top, so that many clients dropped at the same moment do not
    // come back at the same moment. Matches utils/retry.ts.
    return Math.min(
      Math.floor(delay + Math.random() * delay * 0.25),
      MAX_TIMER_MS,
    );
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private wasStable(): boolean {
    return (
      this.connectedAt !== null &&
      Date.now() - this.connectedAt >= STABLE_CONNECTION_MS
    );
  }

  private startWatching(link: RealtimeLink): void {
    this.stopWatching();
    if (link.observable) {
      this.lastHeard = Date.now();
      this.probed = false;
      this.watchIn(SILENCE_MS, link);
    }
  }

  private stopWatching(): void {
    if (this.watchTimer) {
      clearTimeout(this.watchTimer);
      this.watchTimer = null;
    }
  }

  private watchIn(ms: number, link: RealtimeLink): void {
    this.watchTimer = setTimeout(() => {
      this.watchTimer = null;
      const silence = Date.now() - this.lastHeard;
      if (!this.probed && silence < SILENCE_MS) {
        this.watchIn(Math.min(SILENCE_MS - silence, SILENCE_MS), link);
      } else if (!this.probed) {
        // Also after the process itself was stopped for a while (a suspended
        // laptop): what arrived meanwhile gets the time to be read.
        this.probed = true;
        link.probe?.();
        this.watchIn(GRACE_MS, link);
      } else {
        this.ended(link, {
          error: new Error(
            `The realtime connection is dead: nothing arrived for ${Math.round(silence / 1000)} seconds`,
          ),
        });
      }
    }, ms);
    (this.watchTimer as { unref?: () => void }).unref?.();
  }
}

/** The token could not be had because the API, or the way to it, is down. */
function isOutage(error: unknown): boolean {
  return (
    isUnreachable(error) ||
    error instanceof ServerError ||
    // What `fetch` throws, for a provider that calls it itself.
    error instanceof TypeError
  );
}
