/**
 * Several SSE subscriptions behind one realtime client.
 *
 * An event stream carries what its address asks for and cannot be changed, so
 * every subscription gets a stream of its own.
 */

import type {
  RealtimeConnectionOptions,
  RealtimeEvent,
  SubscriptionFilter,
} from "./types.js";
import {
  resolveRealtimeOptions,
  type ResolvedRealtimeOptions,
} from "./connection.js";
import { filterId, isServiceEvent, matchesFilter } from "./filter.js";
import { RealtimeHub } from "./hub.js";
import { SseRealtimeClient } from "./sse.js";

interface Subscription {
  filter: SubscriptionFilter;
  stream: SseRealtimeClient;
}

export class SseSubscriptions extends RealtimeHub {
  private readonly subscriptions = new Map<string, Subscription>();
  /**
   * The stream of all events that `connect()` opens. It ends when there is an
   * open stream for every subscription; until then it stands in for them, so
   * that a first subscribe loses no event.
   */
  private everything: SseRealtimeClient | null = null;
  protected readonly options: ResolvedRealtimeOptions;
  /** Calls of connect() and subscribe() that have not ended yet. */
  private waiting = 0;
  /**
   * `disconnect()` cut such a call off. The code behind it goes on and may
   * subscribe next: that must not open a new stream.
   */
  private cutOff = false;

  constructor(options: RealtimeConnectionOptions) {
    super();
    this.options = resolveRealtimeOptions(options);
  }

  connect(): Promise<void> {
    this.cutOff = false;
    if (this.subscriptions.size === 0) {
      this.everything ??= this.openStream((event) => this.standsInFor(event));
      return this.tracked(this.everything.connect());
    }
    const connects = [...this.subscriptions.values()].map(
      ({ filter, stream }) => stream.connect(filter),
    );
    return this.tracked(Promise.all(connects).then(() => {}));
  }

  disconnect(): void {
    this.cutOff = this.waiting > 0;
    const streams = this.streams();
    if (this.everything) {
      streams.push(this.everything);
    }
    this.subscriptions.clear();
    this.everything = null;
    for (const stream of streams) {
      stream.disconnect();
    }
    // Not simply "disconnected": a listener may have connected again by now.
    this.update();
  }

  /**
   * Opens a stream for the filter. Resolves when it is open; rejects when the
   * first attempt failed. It is then tried again only while the client is
   * connected otherwise, or by the next `connect()`. A subscription that the
   * server refuses for good (a job that does not exist) is forgotten.
   */
  subscribe(filter: SubscriptionFilter): Promise<void> {
    const id = filterId(filter);
    let subscription = this.subscriptions.get(id);
    if (!subscription) {
      const stream = this.openStream(() => true);
      subscription = { filter: { ...filter }, stream };
      this.subscriptions.set(id, subscription);
    }
    if (this.cutOff) {
      return Promise.resolve(); // the next connect() opens it
    }
    const connecting = subscription.stream.connect(subscription.filter);
    this.update();
    return this.tracked(connecting);
  }

  unsubscribe(filter: SubscriptionFilter): Promise<void> {
    const id = filterId(filter);
    const subscription = this.subscriptions.get(id);
    if (subscription) {
      this.subscriptions.delete(id);
      if (this.subscriptions.size === 0) {
        this.everything?.disconnect();
        this.everything = null;
      }
      subscription.stream.disconnect();
      this.update();
    }
    return Promise.resolve();
  }

  private async tracked(call: Promise<void>): Promise<void> {
    this.waiting++;
    try {
      await call;
    } finally {
      this.waiting--;
    }
  }

  private openStream(
    delivers: (event: RealtimeEvent) => boolean,
  ): SseRealtimeClient {
    const stream = new SseRealtimeClient({
      ...this.options,
      // One more stream of a connection that is up already.
      retryInitialConnect:
        this.options.retryInitialConnect || this.wasConnected,
    });
    stream.onEvent((event) => {
      if (delivers(event)) {
        this.dispatch(event);
      }
    });
    stream.onStateChange((_state, error) => this.update(error));
    return stream;
  }

  private streams(): SseRealtimeClient[] {
    return [...this.subscriptions.values()].map(({ stream }) => stream);
  }

  private standsInFor(event: RealtimeEvent): boolean {
    return (
      this.subscriptions.size === 0 ||
      isServiceEvent(event) ||
      [...this.subscriptions.values()].some(
        ({ filter, stream }) =>
          stream.getState() !== "connected" && matchesFilter(event, filter),
      )
    );
  }

  /** Something changed about a stream: tidy up and publish the common state. */
  private update(error?: Error): void {
    for (const [id, { stream }] of this.subscriptions) {
      if (stream.over) {
        this.subscriptions.delete(id);
      }
    }
    const states = this.streams().map((stream) => stream.getState());
    const { everything } = this;
    if (everything) {
      if (states.length > 0 && states.every((state) => state === "connected")) {
        this.everything = null;
        everything.disconnect();
      } else {
        states.push(everything.getState());
      }
    }

    // "disconnected" only when nothing is left that connects or reconnects.
    if (states.every((state) => state === "disconnected")) {
      this.setState("disconnected", error);
    } else if (states.includes("reconnecting")) {
      this.setState("reconnecting", error);
    } else if (states.includes("connecting")) {
      this.setState("connecting");
    } else {
      this.setState("connected");
    }
  }
}
