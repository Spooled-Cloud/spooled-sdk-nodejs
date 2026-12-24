/**
 * What every realtime client offers its user: event listeners, state
 * listeners, and the way from a message of the server to a listener.
 */

import type {
  ConnectionState,
  RealtimeEvent,
  RealtimeEventType,
  RealtimeServiceEventType,
} from "./types.js";
import { convertResponse } from "../utils/casing.js";
import { parseApiJson } from "../utils/json.js";
import { mapEventType } from "./event-map.js";

/** Event handler type - simplified for internal use */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type EventHandler = (data: any) => void;

/** Generic event handler */
export type GenericEventHandler = (event: RealtimeEvent) => void;

/**
 * Hears every change of the connection state. `error` is why the connection
 * ended, or did not get to open: with `reconnecting`, and with a `disconnected`
 * that you did not ask for.
 */
export type StateChangeHandler = (
  state: ConnectionState,
  error?: Error,
) => void;

/** Names that `on()` accepts. */
export type ListenableEventType = RealtimeEventType | RealtimeServiceEventType;

export abstract class RealtimeHub {
  protected abstract readonly options: {
    debug: (message: string, meta?: unknown) => void;
  };

  private state: ConnectionState = "disconnected";
  private readonly eventHandlers = new Map<string, Set<EventHandler>>();
  private readonly allEventsHandlers = new Set<GenericEventHandler>();
  private readonly stateChangeHandlers = new Set<StateChangeHandler>();
  private watcher: StateChangeHandler | undefined;
  /** A connection was open since the last `disconnected`. */
  protected wasConnected = false;
  /** State changes the listeners have not been told about yet. */
  private readonly unreportedStates: Array<Parameters<StateChangeHandler>> = [];

  /**
   * Get current connection state
   */
  getState(): ConnectionState {
    return this.state;
  }

  /**
   * Add an event listener for a specific event type
   */
  on<T extends ListenableEventType>(
    type: T,
    handler: EventHandler,
  ): () => void {
    const handlers = this.eventHandlers.get(type) ?? new Set();
    this.eventHandlers.set(type, handlers.add(handler));
    return () => this.off(type, handler);
  }

  /**
   * Remove an event listener
   */
  off<T extends ListenableEventType>(type: T, handler: EventHandler): void {
    this.eventHandlers.get(type)?.delete(handler);
  }

  /**
   * Add a listener for all events
   */
  onEvent(handler: GenericEventHandler): () => void {
    this.allEventsHandlers.add(handler);
    return () => this.allEventsHandlers.delete(handler);
  }

  /**
   * Add a listener for state changes
   */
  onStateChange(handler: StateChangeHandler): () => void {
    this.stateChangeHandlers.add(handler);
    return () => this.stateChangeHandlers.delete(handler);
  }

  /**
   * A listener of the SDK itself. It does not count when somebody has to hear
   * that a connection is lost for good.
   *
   * @internal
   */
  watchState(handler: StateChangeHandler): void {
    this.watcher = handler;
  }

  /**
   * Listeners hear every change in the order it happened, also when one of them
   * causes the next change by calling `connect()` or `disconnect()`.
   */
  protected setState(state: ConnectionState, error?: Error): void {
    if (this.state === state) {
      return;
    }
    this.state = state;
    if (state === "connected") {
      this.wasConnected = true;
    } else if (state === "disconnected") {
      if (error && this.wasConnected && this.stateChangeHandlers.size === 0) {
        warn(`Realtime events have ended: ${error.message}`);
      }
      this.wasConnected = false;
    }
    if (this.unreportedStates.push(error ? [state, error] : [state]) > 1) {
      return; // the loop below is running and will get to it
    }
    while (this.unreportedStates.length > 0) {
      const change = this.unreportedStates[0];
      this.watcher?.(...change);
      this.callAll(this.stateChangeHandlers, ...change);
      this.unreportedStates.shift();
    }
  }

  /** A message of the server, as text. */
  protected handleMessage(text: string): void {
    const event = this.parseEvent(text);
    if (event && this.wants(event)) {
      this.dispatch(event);
    }
  }

  /** Whether an event is one the user asked for. */
  protected wants(_event: RealtimeEvent): boolean {
    return true;
  }

  protected dispatch(event: RealtimeEvent): void {
    this.callAll(this.eventHandlers.get(event.type), event.data);
    this.callAll(this.allEventsHandlers, event);
  }

  private parseEvent(text: string): RealtimeEvent | undefined {
    try {
      // The API sends snake_case. User blobs (`result`, `payload`) keep their
      // keys, see SKIP_CONVERSION_KEYS.
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const event = convertResponse(parseApiJson(text)) as any;
      // The API tags events with the PascalCase variant name (`JobCompleted`),
      // listeners use the dotted one (`job.completed`).
      event.type = mapEventType(String(event.type));
      // The API puts the time inside `data`.
      event.timestamp ??= event.data?.timestamp;
      this.options.debug(`Received event: ${event.type}`, event);
      return event;
    } catch (error) {
      this.options.debug("Failed to parse message", { data: text, error });
      return undefined;
    }
  }

  /** A listener that throws must not keep the others from hearing. */
  private callAll<T extends unknown[]>(
    handlers: Set<(...args: T) => void> | undefined,
    ...args: T
  ): void {
    for (const handler of [...(handlers ?? [])]) {
      try {
        handler(...args);
      } catch (error) {
        this.options.debug("Listener error", error);
      }
    }
  }
}

/** For a connection that ends by itself while nobody listens for its state. */
function warn(message: string): void {
  // Not in a browser.
  const { process } = globalThis as {
    process?: { emitWarning?: (warning: string, type: string) => void };
  };
  process?.emitWarning?.(
    `${message} (listen with realtime.onStateChange(...) to handle this)`,
    "SpooledRealtimeWarning",
  );
}
