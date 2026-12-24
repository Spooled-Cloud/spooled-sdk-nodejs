/**
 * gRPC Streaming Helpers
 *
 * Utilities for working with gRPC streaming in a TypeScript-friendly way.
 */

import type * as grpc from "@grpc/grpc-js";
import { status as grpcStatus } from "@grpc/grpc-js";
import {
  decodeJob,
  decodeProcessResponse,
  encodeProcessRequest,
} from "./encode.js";
import type {
  GrpcJob,
  GrpcProcessRequest,
  GrpcProcessResponse,
} from "./types.js";

/**
 * Options for streaming operations
 */
export interface StreamOptions {
  /** Abort signal for cancellation */
  signal?: AbortSignal;
  /** Called when the server has accepted the stream (each call of it) */
  onConnected?: () => void;
  /** Called when an error occurs */
  onError?: (error: Error) => void;
  /** Called when the stream ends */
  onEnd?: () => void;
}

/** One `for await` loop over a stream. */
interface Reader<T> {
  readonly queue: T[];
  wake: () => void;
}

/**
 * Follows a gRPC call from the moment it was made, whether or not somebody
 * iterates over it yet: an `error` event without a listener ends the process.
 *
 * What arrives is only read once a loop asks for it.
 */
class StreamReader<T> {
  private readonly readers = new Set<Reader<T>>();
  /** Arrived while no loop was running. */
  private readonly backlog: T[] = [];
  private reading = false;
  private connected = false;
  private ended = false;
  private error: Error | null = null;
  /**
   * `cancel()` or the abort signal asked for the end. grpc-js answers with an
   * `error` event that carries CANCELLED; that is no failure then.
   */
  private cancelRequested = false;
  /** The call was cancelled because the loop over it was left. */
  left = false;
  private readonly cancelCall = () => this.cancel();

  constructor(
    private readonly call: grpc.ClientReadableStream<T>,
    private readonly options: StreamOptions = {},
    private readonly decode: (item: T) => T = (item) => item,
    /** Called when the call is over, whichever way. */
    private readonly onOver: () => void = () => {},
  ) {
    call.on("metadata", () => this.markConnected());
    call.on("status", (status: grpc.StatusObject) => {
      if (status.code === grpcStatus.OK) {
        this.markConnected();
      }
      this.onOver();
    });
    call.on("error", (error: Error) => this.onCallError(error));
    call.on("end", () => this.finish());

    const { signal } = options;
    if (signal?.aborted) {
      this.cancel();
    } else {
      signal?.addEventListener("abort", this.cancelCall, { once: true });
    }
  }

  cancel(): void {
    this.cancelRequested = true;
    this.releaseSignal();
    this.call.cancel?.();
    this.wake();
  }

  /**
   * @param cancelOnLeave End the call when the loop is left early. The server
   *   goes on leasing jobs to an open StreamJobs call that nobody reads.
   */
  async *iterate(cancelOnLeave: boolean): AsyncGenerator<T, void, undefined> {
    const reader: Reader<T> = { queue: this.backlog.splice(0), wake: () => {} };
    this.readers.add(reader);
    this.startReading();
    try {
      while (true) {
        if (reader.queue.length > 0) {
          yield reader.queue.shift()!;
        } else if (this.error && !this.hasUnread()) {
          throw this.error;
        } else if (this.ended || this.cancelRequested) {
          // Cancelled: do not wait for the event, it may have come already.
          this.finish();
          return;
        } else {
          await new Promise<void>((resolve) => (reader.wake = resolve));
        }
      }
    } finally {
      this.readers.delete(reader);
      if (this.readers.size === 0) {
        this.backlog.unshift(...reader.queue);
        if (
          cancelOnLeave &&
          !this.ended &&
          !this.error &&
          !this.cancelRequested
        ) {
          this.left = true;
          this.cancel();
        }
      }
    }
  }

  private startReading(): void {
    if (this.reading) {
      return;
    }
    this.reading = true;
    this.call.on("data", (data: T) => {
      this.markConnected();
      // After a decode failure the call is being cancelled; what the server
      // still has in flight is dropped, so no item is yielded out of order.
      if (this.error) {
        return;
      }
      try {
        this.push(this.decode(data));
      } catch (error) {
        // The iteration ends with this error, so stop the call instead of
        // leaving it open and receiving jobs nobody reads.
        this.error = error instanceof Error ? error : new Error(String(error));
        this.cancel();
      }
    });
  }

  private push(item: T): void {
    if (this.readers.size === 0) {
      this.backlog.push(item);
    }
    for (const { queue } of this.readers) {
      queue.push(item);
    }
    this.wake();
  }

  private onCallError(error: Error): void {
    this.releaseSignal();
    // The CANCELLED that our own cancel() causes must not replace a decode
    // error or reach onError.
    const { code } = error as Partial<grpc.ServiceError>;
    if (this.cancelRequested && (this.error || code === grpcStatus.CANCELLED)) {
      this.finish();
      return;
    }
    this.error = error;
    this.options.onError?.(error);
    this.wake();
  }

  private finish(): void {
    this.releaseSignal();
    if (!this.ended) {
      this.ended = true;
      if (!this.error) {
        this.options.onEnd?.();
      }
    }
    this.wake();
  }

  private markConnected(): void {
    if (!this.connected) {
      this.connected = true;
      this.options.onConnected?.();
    }
  }

  /** The call failed, and items that came before that wait to be read. */
  private hasUnread(): boolean {
    return !this.ended && this.call.readableLength > 0;
  }

  private wake(): void {
    for (const reader of this.readers) {
      reader.wake();
    }
  }

  private releaseSignal(): void {
    this.options.signal?.removeEventListener("abort", this.cancelCall);
  }
}

/** Another loop that ended at once would look like a queue without work. */
function leftStreamError(): Error {
  return new Error(
    "This stream was cancelled when the loop over it was left. Make a new call to go on.",
  );
}

/**
 * Async iterable wrapper for gRPC readable streams (server streaming).
 *
 * Leaving the loop early (`break`, `return`, an exception) cancels the call, and
 * another loop over it throws.
 */
export function asyncIterableFromStream<T>(
  stream: grpc.ClientReadableStream<T>,
  options?: StreamOptions,
): AsyncGenerator<T, void, undefined> {
  const reader = new StreamReader(stream, options);
  const items = reader.iterate(true);
  return Object.assign(items, {
    [Symbol.asyncIterator]: () => {
      if (reader.left) {
        throw leftStreamError();
      }
      return items;
    },
  });
}

/**
 * Bidirectional stream wrapper for ProcessJobs
 *
 * The stream stays open until `end()`, `cancel()` or the client's `close()`.
 */
export interface ProcessJobsStream {
  /** Send a request to the server */
  send(request: GrpcProcessRequest): void;
  /**
   * Get async iterable for receiving responses. Leaving the loop keeps the
   * stream open: a later `receive()` goes on with the next response.
   */
  receive(): AsyncIterable<GrpcProcessResponse>;
  /** Signal that no more requests will be sent */
  end(): void;
  /** Cancel the stream. A `receive()` loop ends without an error. */
  cancel(): void;
}

/**
 * Create a ProcessJobsStream from a gRPC duplex stream
 */
export function createProcessJobsStream(
  call: grpc.ClientDuplexStream<GrpcProcessRequest, GrpcProcessResponse>,
  options?: StreamOptions,
  onOver?: () => void,
): ProcessJobsStream {
  const reader = new StreamReader<GrpcProcessResponse>(
    call,
    options,
    decodeProcessResponse,
    onOver,
  );

  return {
    send(request: GrpcProcessRequest): void {
      call.write(encodeProcessRequest(request));
    },

    receive(): AsyncIterable<GrpcProcessResponse> {
      return {
        [Symbol.asyncIterator]: () => reader.iterate(false),
      };
    },

    end(): void {
      call.end();
    },

    cancel(): void {
      reader.cancel();
    },
  };
}

/**
 * Job stream for server-side streaming (StreamJobs)
 *
 * Leaving a `for await` loop over it early (`break`, `return`, an exception)
 * cancels the call. The server would otherwise lease the next job to it. Another
 * loop makes a new call, so a program can take a few jobs and come back.
 */
export interface JobStream extends AsyncIterable<GrpcJob> {
  /** Cancel the stream. A `for await` loop over it ends without an error. */
  cancel(): void;
}

/**
 * Create a JobStream from a gRPC server stream
 *
 * @param callAgain - Makes the same call once more, for a loop that begins after
 *   an earlier one was left. Without it such a loop throws.
 */
export function createJobStream(
  call: grpc.ClientReadableStream<GrpcJob>,
  options?: StreamOptions,
  onOver?: () => void,
  callAgain?: () => grpc.ClientReadableStream<GrpcJob>,
): JobStream {
  const read = (from: typeof call): StreamReader<GrpcJob> => {
    const latest = new StreamReader<GrpcJob>(from, options, decodeJob, () => {
      // The end of an earlier call can arrive when the next one is open.
      if (latest === reader) {
        onOver?.();
      }
    });
    return latest;
  };
  let reader = read(call);
  let cancelled = false;

  return {
    [Symbol.asyncIterator]: () => {
      if (reader.left && !cancelled) {
        if (!callAgain) {
          throw leftStreamError();
        }
        reader = read(callAgain());
      }
      return reader.iterate(true);
    },
    cancel: () => {
      cancelled = true;
      reader.cancel();
    },
  };
}
