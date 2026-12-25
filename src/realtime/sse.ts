/**
 * SSE Realtime Client
 *
 * Provides real-time event streaming over Server-Sent Events.
 */

import type { RealtimeEvent, SubscriptionFilter } from "./types.js";
import {
  FinalError,
  RealtimeConnection,
  type ConnectAttempt,
  type RealtimeLink,
} from "./connection.js";
import { isServiceEvent, matchesFilter } from "./filter.js";
import { isApiAnswer, parseJson } from "../utils/api-answer.js";
import { idSegment } from "../utils/path.js";

/**
 * Every SSE `event:` name the API sends. The server always names its frames
 * (`event: job.completed`), and an EventSource delivers named frames only to
 * `addEventListener(name, ...)` — `onmessage` sees unnamed frames alone — so
 * without these listeners the client received nothing at all.
 */
export const SSE_EVENT_NAMES = [
  "job.created",
  "job.status",
  "job.completed",
  "job.failed",
  "queue.stats",
  "worker.heartbeat",
  "worker.registered",
  "worker.deregistered",
  "system.health",
  "ping",
  "error",
] as const;

/**
 * Job statuses after which the API closes a job stream
 * (`/events/jobs/{id}` ends once the job reaches one of these).
 */
const TERMINAL_JOB_STATUSES = new Set([
  "completed",
  "failed",
  "deadletter",
  "cancelled",
]);

/**
 * SSE Realtime Client
 *
 * One event stream of the Spooled API: all events, those of a queue, or the
 * status of a job, chosen by the filter given to `connect()`. It stays
 * connected until `disconnect()`, or until the job of a job stream is finished.
 */
export class SseRealtimeClient extends RealtimeConnection {
  private filter: SubscriptionFilter | null = null;
  /** The server finished this stream on purpose (terminal job); do not reconnect. */
  private streamEnded = false;
  /** The server refused this filter in a way that trying again cannot change. */
  private refusedForGood = false;

  /**
   * Connect to the SSE server with a subscription filter.
   *
   * A call without a filter keeps the one of the stream that is being
   * reconnected. To change the filter of an open stream use
   * {@link reconnect}. For the rest see {@link RealtimeConnection.connect}.
   */
  override connect(filter?: SubscriptionFilter): Promise<void> {
    if (!this.active || filter) {
      try {
        this.buildSseUrl(filter); // refuses a job id that is not one path segment
      } catch (error) {
        this.refusedForGood = true;
        return Promise.reject(error);
      }
    }
    if (!this.active) {
      this.filter = filter ?? null;
      this.streamEnded = false;
      this.refusedForGood = false;
    } else if (filter && this.getState() === "reconnecting") {
      this.filter = filter;
    }
    return super.connect();
  }

  /**
   * Disconnect from the SSE server
   */
  override disconnect(): void {
    super.disconnect();
    this.filter = null;
    this.streamEnded = false;
  }

  /**
   * Reconnect with a new filter (SSE requires reconnection to change subscriptions)
   */
  reconnect(filter?: SubscriptionFilter): Promise<void> {
    this.disconnect();
    return this.connect(filter);
  }

  /**
   * Whether there is no more to come from this stream: its job is finished, or
   * the server refused the filter.
   *
   * @internal
   */
  get over(): boolean {
    return !this.active && (this.streamEnded || this.refusedForGood);
  }

  protected override wants(event: RealtimeEvent): boolean {
    return (
      !this.filter || isServiceEvent(event) || matchesFilter(event, this.filter)
    );
  }

  protected override dispatch(event: RealtimeEvent): void {
    // A job stream ends once the job is terminal; remember it so the close
    // that follows is not treated as a dropped connection.
    if (this.filter?.jobId && isStreamEndingEvent(event)) {
      this.streamEnded = true;
    }
    super.dispatch(event);
  }

  protected override async dial(attempt: ConnectAttempt): Promise<void> {
    const url = this.buildSseUrl(this.filter ?? undefined);
    // Logged before the credential is added. A platform EventSource puts the
    // token on the query string, and that must not land in debug output.
    this.options.debug(`Connecting to SSE: ${url}`);

    // The platform EventSource (browser, and Node's undici global) ignores a
    // `fetch` option, so an Authorization header passed that way is never
    // sent. The `eventsource` package is the one that honors `fetch`. Prefer
    // the package when there is no platform constructor, or when the user has a
    // `fetch` of their own.
    const usingPlatformEventSource =
      typeof EventSource !== "undefined" && !this.options.fetch;
    const EventSourceImpl = usingPlatformEventSource
      ? EventSource
      : await loadEventSource();
    // The provider caches the token itself, so asking on every (re)connect is
    // cheap, and a stale token never blocks recovery.
    const token = await this.getToken(attempt.signal);
    if (attempt.signal.aborted) {
      return;
    }

    const link: RealtimeLink = {
      // A platform EventSource does not show the server's keep-alive comments.
      observable: !usingPlatformEventSource,
      close: () => source.close(),
      abort: () => source.close(),
    };
    // Platform EventSource cannot set a header. The API accepts `?token=`
    // for that case (the same credential the WebSocket client sends). The
    // `eventsource` package can set Authorization, so it keeps the header
    // and the token stays off the URL.
    const source = usingPlatformEventSource
      ? new EventSourceImpl(appendSseToken(url, token))
      : new EventSourceImpl(url, {
          fetch: async (
            input: Parameters<typeof fetch>[0],
            init?: RequestInit,
          ) => {
            const send = this.options.fetch ?? fetch;
            const response = await send(input, {
              ...init,
              // The token is for this address only.
              redirect: "manual",
              headers: { ...init?.headers, Authorization: `Bearer ${token}` },
            });
            if (!response.ok) {
              answeredByApi = isApiAnswer(
                response.headers.get("X-Api-Version"),
                parseJson(await response.text().catch(() => "")),
              );
            }
            return observed(response, () => this.heard(link));
          },
        });
    attempt.link = link;

    // An answer of a proxy whose backend restarts says nothing about a job or a
    // token. A platform EventSource does not show whose it was: a status it tells
    // is believed.
    let answeredByApi = usingPlatformEventSource;
    let opened = false;
    source.onopen = () => {
      opened = true;
      this.options.debug("SSE connected");
      this.opened(attempt);
    };
    const onData = (event: { data?: unknown }) => {
      // "error" also fires for connection failures, which carry no data
      // and are handled by onerror below.
      if (this.link === link && typeof event?.data === "string") {
        this.handleMessage(event.data);
      }
    };
    source.onmessage = onData;
    for (const name of SSE_EVENT_NAMES) {
      source.addEventListener(name, onData);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    source.onerror = (event: any) => {
      if (typeof event?.data === "string") {
        return; // the server's own `error` event, see above
      }
      // The `eventsource` package reports the HTTP status of a refused
      // connection as `code`.
      const status: number | undefined = event?.code;
      const reason = event?.message ? `: ${event.message}` : "";
      this.refusedForGood =
        answeredByApi &&
        (status === 400 || (status === 404 && !!this.filter?.jobId));
      this.options.debug(`SSE error${reason}`);
      this.ended(link, {
        error: new Error(
          `SSE connection failed${reason}` +
            (status && status >= 300 && status < 400
              ? ". The server redirects, which the client does not follow: correct the baseUrl"
              : ""),
        ),
        refused: answeredByApi && status === 401,
        // 403 can also be a queue outside the key's scope: a login for every
        // attempt would not change that.
        unexplained:
          (answeredByApi && status === 403) ||
          (usingPlatformEventSource && !opened),
        final: this.streamEnded || this.refusedForGood,
        finished: this.streamEnded,
      });
    };
  }

  private buildSseUrl(filter?: SubscriptionFilter): string {
    // Backend SSE endpoints:
    // - GET /api/v1/events (every org event; ?queue= narrows it to one queue)
    // - GET /api/v1/events/jobs/{id} (single job status stream)
    // - GET /api/v1/events/queues/{name} (queue.stats counters only)
    //
    // A queue subscription uses /events?queue=: the per-queue route carries only
    // queue.stats, so `on('job.created')` after `subscribe({ queueName })` would
    // never fire there. Requires API 0.1.114+.
    if (filter?.jobId) {
      return `${this.options.baseUrl}/api/v1/events/jobs/${idSegment(filter.jobId, "job id")}`;
    }
    if (filter?.queueName) {
      return `${this.options.baseUrl}/api/v1/events?queue=${encodeURIComponent(filter.queueName)}`;
    }
    return `${this.options.baseUrl}/api/v1/events`;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function loadEventSource(): Promise<any> {
  // Dynamic import for ESM compatibility
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const mod = (await import("eventsource")) as any;
    return mod.default || mod.EventSource || mod;
  } catch {
    throw new FinalError(
      "eventsource package is required for SSE in Node.js. Install it with: npm install eventsource",
    );
  }
}

/** The same response, with a call for every piece of its body that arrives. */
function observed(response: Response, onData: () => void): Response {
  const { body, status, headers, url, redirected } = response;
  if (!body) {
    return response;
  }
  return {
    status,
    headers,
    url,
    redirected,
    body: {
      getReader() {
        const reader = body.getReader();
        return {
          async read() {
            const chunk = await reader.read();
            onData();
            return chunk;
          },
        };
      },
    },
  } as unknown as Response;
}

/**
 * Credential for a platform EventSource, which cannot send Authorization.
 * Appended after the subscription query (`?queue=`), so the separator depends
 * on whether the URL already has a query string.
 */
function appendSseToken(url: string, token: string): string {
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}token=${encodeURIComponent(token)}`;
}

/**
 * Whether an inbound event means the API is about to close this job stream:
 * the job reached a terminal status, or the server sent its own `error` (e.g.
 * "Job not found"), which it follows by closing the stream.
 */
function isStreamEndingEvent({ type, data }: RealtimeEvent): boolean {
  if ((type as string) === "error" || type === "job.completed") {
    return true;
  }
  return (
    type === "job.status_changed" && TERMINAL_JOB_STATUSES.has(data.newStatus)
  );
}
