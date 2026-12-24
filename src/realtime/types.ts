/**
 * Realtime Types
 *
 * Types for WebSocket and SSE realtime connections.
 */

import type { JsonObject, JobStatus } from "../types/common.js";

/**
 * Subscription filter. An event has to match every field that is set, so one
 * that does not carry such a field does not match: a worker event has no job,
 * and a job event does not name a worker. An empty filter matches every event.
 *
 * `ping`, `error` and `system.health` events pass every filter.
 */
export interface SubscriptionFilter {
  /** Queue name to subscribe to */
  queueName?: string;
  /** Job ID to subscribe to */
  jobId?: string;
  /**
   * Worker ID to subscribe to: matches `worker.*` events only. The server
   * cannot filter by it, the client does.
   */
  workerId?: string;
  /**
   * Schedule ID to subscribe to
   *
   * @deprecated No event names a schedule, so nothing matches this filter.
   */
  scheduleId?: string;
}

/** Base realtime event */
export interface RealtimeEventBase {
  /** Event type */
  type: string;
  /** Time of the event (the API sends it inside `data`, the client copies it) */
  timestamp: string;
}

/** Job created event */
export interface JobCreatedEvent extends RealtimeEventBase {
  type: "job.created";
  data: {
    jobId: string;
    queueName: string;
    priority: number;
  };
}

/**
 * Job started event
 *
 * @deprecated The API never sends it.
 */
export interface JobStartedEvent extends RealtimeEventBase {
  type: "job.started";
  data: {
    jobId: string;
    queueName: string;
    workerId: string;
  };
}

/** Job completed event */
export interface JobCompletedEvent extends RealtimeEventBase {
  type: "job.completed";
  data: {
    jobId: string;
    queueName: string;
    result?: JsonObject;
    durationMs: number;
  };
}

/** Job failed event */
export interface JobFailedEvent extends RealtimeEventBase {
  type: "job.failed";
  data: {
    jobId: string;
    queueName: string;
    error: string;
    retryCount: number;
    /**
     * @deprecated The API does not send it, so it is always `undefined`: do not
     * read that as "will not retry". The `job.status_changed` event says what
     * comes next (`pending` or `deadletter`).
     */
    willRetry: boolean;
  };
}

/**
 * Job progress event
 *
 * @deprecated The API never sends it.
 */
export interface JobProgressEvent extends RealtimeEventBase {
  type: "job.progress";
  data: {
    jobId: string;
    queueName: string;
    progress: number;
    message?: string;
  };
}

/** Job status changed event */
export interface JobStatusChangedEvent extends RealtimeEventBase {
  type: "job.status_changed";
  data: {
    jobId: string;
    queueName: string;
    oldStatus: JobStatus;
    newStatus: JobStatus;
  };
}

/**
 * Queue stats update event (backend `QueueStats`)
 *
 * The API sends it on `/events/queues/{name}` alone, a stream this client does
 * not open: `client.queues.getStats()` has the same numbers.
 */
export interface QueueStatsEvent extends RealtimeEventBase {
  type: "queue.stats";
  data: {
    queueName: string;
    pending: number;
    processing: number;
    completed: number;
    failed: number;
  };
}

/**
 * Worker heartbeat event (backend `WorkerHeartbeat`)
 *
 * The three `worker.*` events are sent by newer versions of the API only, and
 * never to an API key that is limited to certain queues (except
 * `worker.registered`).
 */
export interface WorkerHeartbeatEvent extends RealtimeEventBase {
  type: "worker.heartbeat";
  data: {
    workerId: string;
    status: string;
    currentJobId?: string;
  };
}

/**
 * Queue paused event
 *
 * @deprecated The API never sends it.
 */
export interface QueuePausedEvent extends RealtimeEventBase {
  type: "queue.paused";
  data: {
    queueName: string;
    reason?: string;
  };
}

/**
 * Queue resumed event
 *
 * @deprecated The API never sends it.
 */
export interface QueueResumedEvent extends RealtimeEventBase {
  type: "queue.resumed";
  data: {
    queueName: string;
  };
}

/** Worker registered event */
export interface WorkerRegisteredEvent extends RealtimeEventBase {
  type: "worker.registered";
  data: {
    workerId: string;
    queueName: string;
    /** @deprecated The API does not send it: see `client.workers.get()`. */
    hostname: string;
  };
}

/** Worker deregistered event */
export interface WorkerDeregisteredEvent extends RealtimeEventBase {
  type: "worker.deregistered";
  data: {
    workerId: string;
    /** @deprecated The API does not send it. */
    queueName: string;
  };
}

/**
 * Schedule triggered event
 *
 * @deprecated The API never sends it. The job that a schedule makes is a
 * `job.created` event.
 */
export interface ScheduleTriggeredEvent extends RealtimeEventBase {
  type: "schedule.triggered";
  data: {
    scheduleId: string;
    jobId: string;
  };
}

/**
 * Heartbeat event (for connection keep-alive)
 *
 * @deprecated The API never sends it. The keep-alive event is `ping`.
 */
export interface HeartbeatEvent extends RealtimeEventBase {
  type: "heartbeat";
  data: {
    serverTime: string;
  };
}

/**
 * State of the service, every 10 seconds on the SSE stream of all events or of
 * a queue
 */
export interface SystemHealthEvent extends RealtimeEventBase {
  type: "system.health";
  data: {
    database: boolean;
    redis: boolean;
    timestamp: string;
  };
}

/** Keep-alive of a WebSocket, every 30 seconds */
export interface PingEvent extends RealtimeEventBase {
  type: "ping";
  data: {
    timestamp: string;
  };
}

/**
 * A message of the server about this connection: a command it did not accept,
 * or the reason why it closes the connection (the client then reconnects)
 */
export interface RealtimeErrorEvent extends RealtimeEventBase {
  type: "error";
  data: {
    message: string;
    timestamp: string;
  };
}

/**
 * Events about the service and the connection. `on()` takes their names, and a
 * listener of `onEvent()` receives them besides the ones in
 * {@link RealtimeEvent}.
 */
export type RealtimeServiceEvent =
  | SystemHealthEvent
  | PingEvent
  | RealtimeErrorEvent;

/** Names of the events about the service */
export type RealtimeServiceEventType = RealtimeServiceEvent["type"];

/** All realtime event types about jobs, queues and workers */
export type RealtimeEvent =
  | JobCreatedEvent
  | JobStartedEvent
  | JobCompletedEvent
  | JobFailedEvent
  | JobProgressEvent
  | JobStatusChangedEvent
  | QueueStatsEvent
  | QueuePausedEvent
  | QueueResumedEvent
  | WorkerRegisteredEvent
  | WorkerDeregisteredEvent
  | WorkerHeartbeatEvent
  | ScheduleTriggeredEvent
  | HeartbeatEvent;

/** Event type names */
export type RealtimeEventType = RealtimeEvent["type"];

/** Extract event data type from event type name */
export type RealtimeEventData<T extends RealtimeEventType> = Extract<
  RealtimeEvent,
  { type: T }
>["data"];

/** Connection state */
export type ConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting";

/** What the client needs of a WebSocket: the standard one, or that of `ws`. */
export interface WebSocketLike {
  /* eslint-disable @typescript-eslint/no-explicit-any -- event types differ */
  onopen: any;
  onmessage: any;
  onerror: any;
  onclose: any;
  /* eslint-enable @typescript-eslint/no-explicit-any */
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Drops the connection at once (`ws` has it) */
  terminate?(): void;
}

/** A class that opens a WebSocket */
export type WebSocketConstructor = new (url: string) => WebSocketLike;

/** Realtime connection options */
export interface RealtimeConnectionOptions {
  /** Base URL for the REST API (e.g., https://api.spooled.cloud) - used for SSE */
  baseUrl: string;
  /** WebSocket URL for realtime connection (e.g., wss://api.spooled.cloud) - used for WebSocket */
  wsUrl: string;
  /** JWT token for authentication (used as a fallback when tokenProvider is not supplied) */
  token: string;
  /**
   * Async provider that supplies a valid JWT for each (re)connect.
   *
   * JWTs are short-lived, so a static token captured once will be stale by the
   * time a long-running connection needs to reconnect. When provided, this is
   * invoked before every connect/reconnect to obtain a valid token. The
   * provider is expected to cache and reuse the token itself (re-minting only
   * near expiry), so calling it on every reconnect does not hammer the login
   * endpoint. `forceRefresh` asks it to bypass that cache — the transport sets
   * this after the server rejects a token (e.g. a 401 on the WS upgrade).
   * `signal` is aborted when the token is no longer needed, because the user
   * disconnected or the attempt took too long.
   */
  tokenProvider?: (
    forceRefresh?: boolean,
    signal?: AbortSignal,
  ) => Promise<string>;
  /** `fetch` for the SSE streams outside the browser (default: the global one) */
  fetch?: typeof fetch;
  /** Auto-reconnect on disconnect (default: true) */
  autoReconnect?: boolean;
  /**
   * Go on trying in the background when the first `connect()` fails, until
   * `disconnect()` (default: false, it rejects and nothing goes on). The promise
   * tells how the first attempt ended either way.
   */
  retryInitialConnect?: boolean;
  /**
   * The WebSocket class to use (default: that of the runtime, or the `ws` package
   * where there is none, as in Node.js 18 and 20). Pass `WebSocket` of the `ws`
   * package to learn why a connection was refused and to let a process end at
   * once after `disconnect()` on a dead connection. It does not go through a
   * proxy or use certificates that your program set for `fetch`.
   */
  WebSocket?: WebSocketConstructor;
  /**
   * Failed reconnect attempts in a row before the client gives up (default: no
   * limit, it tries until `disconnect()`)
   */
  maxReconnectAttempts?: number;
  /** Initial reconnect delay in ms (default: 1000) */
  reconnectDelay?: number;
  /** Maximum reconnect delay in ms (default: 30000) */
  maxReconnectDelay?: number;
  /** Debug logger */
  debug?: (message: string, meta?: unknown) => void;
}

/**
 * WebSocket command sent to the server.
 *
 * Matches the backend `ClientCommand` enum, which is
 * `#[serde(tag = "cmd")]` with default (PascalCase) variant names and
 * snake_case fields. The server does not reply with any acknowledgement, so
 * commands are fire-and-forget.
 */
export interface WebSocketCommand {
  /** Command tag — the backend serde variant name. */
  cmd: "Subscribe" | "Unsubscribe" | "Ping";
  /** Queue name filter (backend `queue`). Omitted when not filtering. */
  queue?: string;
  /** Job ID filter (backend `job_id`). Omitted when not filtering. */
  job_id?: string;
}
