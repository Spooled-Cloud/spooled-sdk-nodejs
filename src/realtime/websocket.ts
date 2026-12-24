/**
 * WebSocket Realtime Client
 *
 * Provides real-time event streaming over WebSocket.
 */

import type {
  RealtimeEvent,
  SubscriptionFilter,
  WebSocketCommand,
} from "./types.js";
import {
  FinalError,
  RealtimeConnection,
  type ConnectAttempt,
  type LinkEnd,
  type RealtimeLink,
} from "./connection.js";
import { isApiAnswer, parseJson } from "../utils/api-answer.js";
import { filterId, isServiceEvent, matchesFilter } from "./filter.js";

/** Close code for an expired token or a revoked session or key. */
const CLOSE_POLICY = 1008;

/** How long the server gets to answer a close before the socket is dropped. */
const CLOSE_GRACE_MS = 1000;

/** What the `ws` package has on top of the standard WebSocket. */
type Socket = WebSocket & {
  terminate?: () => void;
  on?: (
    event: "unexpected-response",
    listener: (request: unknown, response: HandshakeAnswer) => void,
  ) => void;
};

/** An answer of `node:http` to the handshake that did not accept it. */
interface HandshakeAnswer {
  statusCode?: number;
  headers: Record<string, string | string[] | undefined>;
  on(event: string, listener: (chunk: unknown) => void): void;
}

/**
 * WebSocket Realtime Client
 *
 * Connects to the Spooled API WebSocket endpoint and emits typed events. It
 * stays connected until `disconnect()`: see {@link RealtimeConnection.connect}.
 */
export class WebSocketRealtimeClient extends RealtimeConnection {
  private readonly subscriptions = new Map<string, SubscriptionFilter>();
  /**
   * True from the first subscribe on: without a subscription left, no event is
   * delivered. Before it, all are.
   */
  private filtered = false;

  private socket: Socket | null = null;
  /** What the server filters by on the open connection. */
  private readonly serverFilters = new Map<string, SubscriptionFilter>();
  /**
   * The server had a filter on this connection. It has no command to go back to
   * sending everything.
   */
  private narrowed = false;

  /**
   * Disconnect from the WebSocket server and forget the subscriptions
   */
  override disconnect(): void {
    this.subscriptions.clear();
    this.filtered = false;
    super.disconnect();
  }

  /**
   * Subscribe to events matching a filter.
   *
   * From the first subscribe on, an event is delivered when it matches at least
   * one subscription; an empty filter matches every event. Works at any time:
   * a filter given while the client is not connected applies from the start of
   * the next connection, and every reconnect installs it again.
   *
   * The server sends no acknowledgement, so this resolves as soon as the command
   * has been written to the socket.
   */
  async subscribe(filter: SubscriptionFilter): Promise<void> {
    this.subscriptions.set(filterId(filter), { ...filter });
    this.filtered = true;
    this.updateServer();
  }

  /**
   * Unsubscribe from events matching a filter that was given to
   * {@link subscribe}. After the last one no event is delivered until the next
   * subscribe.
   */
  async unsubscribe(filter: SubscriptionFilter): Promise<void> {
    if (this.subscriptions.delete(filterId(filter))) {
      this.updateServer();
    }
  }

  /**
   * The server applies the filters too, but it sends every event until it has
   * read the first command, some versions also after the last unsubscribe, and
   * it does not know a worker filter.
   */
  protected override wants(event: RealtimeEvent): boolean {
    if (!this.filtered || isServiceEvent(event)) {
      return true;
    }
    for (const filter of this.subscriptions.values()) {
      if (matchesFilter(event, filter)) {
        return true;
      }
    }
    return false;
  }

  protected override async dial(attempt: ConnectAttempt): Promise<void> {
    const url = await this.buildWsUrl(attempt.signal);
    const WebSocketImpl = await this.getWebSocketImpl();
    if (attempt.signal.aborted) {
      return;
    }
    // The token in the URL must never land in a log or an error message.
    this.options.debug(`Connecting to ${redactToken(url)}`);
    let socket: Socket;
    try {
      socket = new WebSocketImpl(url);
    } catch (error) {
      throw new FinalError(
        redactToken(`WebSocket connection failed: ${error}`),
      );
    }

    const link: RealtimeLink = {
      observable: true,
      close: () => {
        socket.close(1000, "Client disconnect");
        // On a dead connection the answer never comes, and the open socket
        // would keep the process alive.
        const { terminate } = socket;
        if (terminate) {
          setTimeout(() => terminate.call(socket), CLOSE_GRACE_MS).unref?.();
        }
      },
      abort: () => {
        if (socket.terminate) {
          socket.terminate();
        } else {
          socket.close();
        }
      },
      probe: () => this.send(socket, { cmd: "Ping" }),
    };
    attempt.link = link;

    // The runtime's own WebSocket does not tell why a handshake failed.
    const unexplained = !socket.terminate;
    let opened = false;
    socket.onopen = () => {
      opened = true;
      this.socket = socket;
      this.options.debug("WebSocket connected");
      this.opened(attempt);
    };
    socket.onmessage = (event: { data: unknown }) => {
      if (this.link === link) {
        this.heard(link);
        this.handleMessage(String(event.data));
      }
    };
    // The `ws` package shows the whole answer to a refused handshake.
    socket.on?.("unexpected-response", (_request, response) => {
      void isAnswerOfApi(response).then((fromApi) => {
        const { statusCode: status } = response;
        this.ended(link, {
          error: new Error(
            `WebSocket connection failed: Unexpected server response: ${status}`,
          ),
          refused: fromApi && status === 401,
          // It can also be a firewall in front of the API, or a queue that the
          // key may not see: a login for every attempt would not change that.
          unexplained: fromApi && status === 403,
        });
      });
    });
    // Whichever comes first ends the connection: some runtimes report a refused
    // handshake with `error` and never with `close`.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    socket.onerror = (event: any) => {
      this.options.debug("WebSocket error", event?.message);
      const end: LinkEnd = {
        error: new Error(
          `WebSocket connection failed: ${event?.message || "Unknown error"}`,
        ),
        refused: isAuthFailureEvent(event) && !isForbidden(event),
        // 403 can also be a firewall in front of the API: a login for every
        // attempt would not change that.
        unexplained: isForbidden(event) || (unexplained && !opened),
      };
      this.ended(link, end);
    };
    socket.onclose = (event: { code: number; reason: string }) => {
      this.options.debug(`WebSocket closed: ${event.code} ${event.reason}`);
      const end: LinkEnd = {
        error: new Error(
          `WebSocket connection failed: ${event.reason || "Unknown error"}`,
        ),
        refused: event.code === CLOSE_POLICY,
        unexplained: unexplained && !opened,
      };
      this.ended(link, end);
    };
  }

  protected override onOpened(): void {
    this.serverFilters.clear();
    this.narrowed = false;
    this.updateServer();
  }

  /**
   * The one the user chose, else that of the runtime. In Node.js 22 and later the
   * latter goes through the dispatcher the program set for `fetch`, with its
   * proxy and certificates, which the `ws` package knows nothing of.
   */
  private async getWebSocketImpl(): Promise<new (url: string) => Socket> {
    const chosen =
      this.options.WebSocket ??
      (typeof WebSocket !== "undefined"
        ? WebSocket
        : // Dynamic import for ESM compatibility
          (await import("ws")).default);
    return chosen as unknown as new (url: string) => Socket;
  }

  private async buildWsUrl(signal?: AbortSignal): Promise<string> {
    const token = await this.getToken(signal);
    return `${this.options.wsUrl}/api/v1/ws?token=${encodeURIComponent(token)}`;
  }

  /**
   * Brings the filters of the server in line with the subscriptions.
   *
   * The server combines a queue and a job id with "and", several commands with
   * "or". It ignores a command that names neither.
   */
  private updateServer(): void {
    const { socket } = this;
    if (!socket || !this.link) {
      return;
    }
    const wanted = new Map<string, SubscriptionFilter>();
    for (const { queueName, jobId } of this.subscriptions.values()) {
      if (!queueName && !jobId) {
        // Wants more than the server can filter by: it has to send everything.
        if (this.narrowed) {
          this.redial();
        }
        return;
      }
      wanted.set(filterId({ queueName, jobId }), { queueName, jobId });
    }

    for (const [id, filter] of wanted) {
      if (!this.serverFilters.has(id)) {
        this.serverFilters.set(id, filter);
        this.narrowed = true;
        this.send(socket, {
          cmd: "Subscribe",
          queue: filter.queueName,
          job_id: filter.jobId,
        });
      }
    }
    for (const [id, filter] of this.serverFilters) {
      if (wanted.has(id)) {
        continue;
      }
      // In an unsubscribe a missing field means "any", so it would take a
      // narrower filter along. While one is needed, this one stays.
      const { queueName, jobId } = filter;
      const takesAlong = [...wanted.values()].some(
        (other) =>
          (!queueName || queueName === other.queueName) &&
          (!jobId || jobId === other.jobId),
      );
      if (!takesAlong) {
        this.serverFilters.delete(id);
        this.send(socket, {
          cmd: "Unsubscribe",
          queue: queueName,
          job_id: jobId,
        });
      }
    }
  }

  /** A command that cannot be sent is not lost: the reconnect sends them all. */
  private send(socket: Socket, command: WebSocketCommand): void {
    try {
      socket.send(JSON.stringify(command));
    } catch (error) {
      this.options.debug(`Failed to send ${command.cmd}`, error);
    }
  }
}

/**
 * Redact sensitive auth query params (token/api_key) from a URL for logging.
 */
export function redactToken(url: string): string {
  return url.replace(/([?&](?:token|api_key)=)[^&]*/gi, "$1***");
}

/** The most of a body that is read to see whose it is. */
const MAX_ANSWER_CHARS = 10_000;

function isAnswerOfApi(response: HandshakeAnswer): Promise<boolean> {
  return new Promise((resolve) => {
    let body = "";
    const decide = () =>
      resolve(isApiAnswer(response.headers["x-api-version"], parseJson(body)));
    response.on("data", (chunk) => {
      body += String(chunk);
      if (body.length > MAX_ANSWER_CHARS) decide();
    });
    for (const end of ["end", "close", "error"]) response.on(end, decide);
  });
}

/** Whether the upgrade was refused with a 403, as far as the runtime tells. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isForbidden(event: any): boolean {
  const status = event?.status ?? event?.statusCode ?? event?.error?.status;
  const text = String(event?.message ?? event?.error?.message ?? "");
  return status === 403 || /\b403\b/.test(text);
}

/**
 * Detect whether a WebSocket error event represents an auth rejection on the
 * upgrade (HTTP 401/403). The Node `ws` package reports these as an error whose
 * message is like "Unexpected server response: 401"; different runtimes may put
 * the text on `message`, `error.message`, or `reason`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isAuthFailureEvent(event: any): boolean {
  if (!event) {
    return false;
  }
  const status = event.status ?? event.statusCode ?? event.error?.status;
  if (status === 401 || status === 403) {
    return true;
  }
  const text = String(
    event.message ?? event.error?.message ?? event.reason ?? "",
  );
  return /\b(401|403)\b/.test(text);
}
