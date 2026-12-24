/**
 * Realtime Module
 *
 * Provides WebSocket and SSE clients for real-time event streaming.
 */

export * from "./types.js";
export { WebSocketRealtimeClient } from "./websocket.js";
export { SseRealtimeClient } from "./sse.js";

import { WebSocketRealtimeClient } from "./websocket.js";
import { SseSubscriptions } from "./sse-subscriptions.js";
import type {
  EventHandler,
  GenericEventHandler,
  ListenableEventType,
  StateChangeHandler,
} from "./hub.js";
import type {
  RealtimeConnectionOptions,
  SubscriptionFilter,
  ConnectionState,
  WebSocketConstructor,
} from "./types.js";

/** Options for creating a SpooledRealtime instance */
export interface SpooledRealtimeOptions {
  /**
   * Connection type: 'websocket' or 'sse' (default: 'websocket').
   *
   * A WebSocket carries any number of subscriptions on one connection. With
   * 'sse' every subscription is an event stream of its own; a `{ jobId }`
   * subscription starts with the current status of the job and ends when the
   * job is finished.
   */
  type?: "websocket" | "sse";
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
}

/** Full options including internal fields */
type FullRealtimeOptions = SpooledRealtimeOptions & RealtimeConnectionOptions;

/**
 * Unified Realtime Client
 *
 * Wraps WebSocket and SSE clients with a common interface.
 */
export class SpooledRealtime {
  private readonly client: WebSocketRealtimeClient | SseSubscriptions;

  constructor({ type, ...options }: FullRealtimeOptions) {
    this.client =
      type === "sse"
        ? new SseSubscriptions(options)
        : new WebSocketRealtimeClient(options);
  }

  /**
   * Get current connection state. "disconnected" means that nothing is going
   * on: no connection, and no attempt to make one.
   */
  getState(): ConnectionState {
    return this.client.getState();
  }

  /**
   * Connect to the realtime server, and stay connected until `disconnect()`.
   *
   * When the first attempt fails, the promise rejects and nothing goes on in the
   * background, unless `retryInitialConnect` is set. Once connected, the client
   * reconnects after every drop; calling `connect()` while it waits for the next
   * attempt tries at once.
   */
  connect(): Promise<void> {
    return this.client.connect();
  }

  /**
   * Disconnect from the realtime server. No event is delivered afterwards, and
   * the subscriptions are forgotten. A `connect()` that is still waiting resolves
   * without a connection; what is subscribed to after that waits for the next
   * `connect()`.
   */
  disconnect(): void {
    this.client.disconnect();
  }

  /**
   * Subscribe to events matching a filter. Several subscriptions add up: an
   * event is delivered when it matches one of them. Without any subscription
   * all events of the organization are delivered.
   *
   * With `type: "sse"` this opens the event stream and rejects like
   * `connect()`; an event that two subscriptions ask for (a job and its queue)
   * arrives from both streams.
   *
   * @example
   * ```typescript
   * // Subscribe to all events from a queue
   * await realtime.subscribe({ queueName: 'my-queue' });
   *
   * // Subscribe to events for a specific job
   * await realtime.subscribe({ jobId: 'job-123' });
   * ```
   */
  subscribe(filter: SubscriptionFilter): Promise<void> {
    return this.client.subscribe(filter);
  }

  /**
   * Unsubscribe from events matching a filter that was given to `subscribe()`.
   * After the last one no event is delivered until the next subscribe.
   */
  unsubscribe(filter: SubscriptionFilter): Promise<void> {
    return this.client.unsubscribe(filter);
  }

  /**
   * Add an event listener for a specific event type
   *
   * @example
   * ```typescript
   * realtime.on('job.completed', (data) => {
   *   console.log('Job completed:', data.jobId);
   * });
   *
   * realtime.on('job.failed', (data) => {
   *   console.error('Job failed:', data.error);
   * });
   * ```
   */
  on<T extends ListenableEventType>(
    type: T,
    handler: EventHandler,
  ): () => void {
    return this.client.on(type, handler);
  }

  /**
   * Remove an event listener
   */
  off<T extends ListenableEventType>(type: T, handler: EventHandler): void {
    this.client.off(type, handler);
  }

  /**
   * Add a listener for all events
   *
   * The events about the service (`ping`, `error`, `system.health`) arrive here
   * too, see {@link RealtimeServiceEvent}.
   *
   * @example
   * ```typescript
   * realtime.onEvent((event) => {
   *   console.log(`Event: ${event.type}`, event.data);
   * });
   * ```
   */
  onEvent(handler: GenericEventHandler): () => void {
    return this.client.onEvent(handler);
  }

  /**
   * Add a listener for connection state changes. With `reconnecting`, and with a
   * `disconnected` you did not ask for, it also gets the error that led there.
   *
   * @example
   * ```typescript
   * realtime.onStateChange((state, error) => {
   *   console.log('Connection state:', state, error?.message ?? '');
   * });
   * ```
   */
  onStateChange(handler: StateChangeHandler): () => void {
    return this.client.onStateChange(handler);
  }

  /**
   * Like {@link onStateChange}, for the client that made this connection.
   *
   * @internal
   */
  watchState(handler: StateChangeHandler): void {
    this.client.watchState(handler);
  }
}
