/**
 * Worker Types
 *
 * Types for the worker runtime.
 */

import type { ClaimedJob } from "../types/jobs.js";
import type { JsonObject, JsonValue } from "../types/common.js";

/** Worker configuration options */
export interface SpooledWorkerOptions {
  /** Queue name to process */
  queueName: string;
  /**
   * Stable worker identifier (1-128 chars, `[A-Za-z0-9._-]`).
   *
   * Set this on any worker that restarts or redeploys: registration becomes an
   * upsert, so the process reuses one row instead of leaving the previous
   * registration to occupy the plan worker cap until it has been silent for
   * 90 seconds. Omit it and every new `SpooledWorker` gets a UUID. Ids belong to
   * your organization (API 0.1.134+); processes that run at the same time need
   * different ones.
   */
  workerId?: string;
  /** Worker hostname (default: auto-detected) */
  hostname?: string;
  /** Worker type identifier */
  workerType?: string;
  /** Maximum concurrent jobs (1-100, default: 5) */
  concurrency?: number;
  /**
   * Time between two claims in milliseconds (default: 1000). While the queue has
   * more work than fits into one claim, the next one follows sooner, unless this
   * is above 1000: raise it to slow the worker down.
   */
  pollInterval?: number;
  /** Lease duration in seconds (5-3600, default: 30) */
  leaseDuration?: number;
  /**
   * Heartbeat interval as a fraction of lease duration (above 0, default: 0.5).
   * 1 or more would renew a lease that has ended; 0.9 is used instead.
   */
  heartbeatFraction?: number;
  /**
   * Whether to start on construction (default: false). Nobody can call
   * `start()` again then, so registration is retried until it succeeds or the
   * server refuses it for good; each failure is an `error` event.
   */
  autoStart?: boolean;
  /** Worker version string */
  version?: string;
  /** Additional worker metadata */
  metadata?: JsonObject;
  /**
   * Graceful shutdown timeout in ms (default: 30000): how long `stop()` lets
   * running handlers finish before aborting and failing them. Reporting them
   * and deregistering may take up to 5 s more when the server does not answer.
   */
  shutdownTimeout?: number;
}

/** Worker state */
export type WorkerState =
  | "idle"
  | "starting"
  | "running"
  | "stopping"
  | "stopped"
  | "error";

/**
 * Job context passed to handlers.
 *
 * `TPayload` types `payload`; it defaults to `JsonValue` (any JSON). It is a
 * compile-time promise only: the SDK does not validate the payload at runtime.
 */
export interface JobContext<TPayload = JsonValue> {
  /** Job ID */
  jobId: string;
  /** Queue name */
  queueName: string;
  /** Job payload (any JSON, typed as `TPayload`) */
  payload: TPayload;
  /** Current retry count */
  retryCount: number;
  /** Maximum retries */
  maxRetries: number;
  /**
   * Abort signal. Aborted when the job exceeds its `timeoutSeconds`, when a
   * stop outlives `shutdownTimeout`, or when this worker loses the lease: a
   * heartbeat learns that the job is no longer this worker's, or none got
   * through until the lease ended. NOT aborted merely because a stop was
   * requested (the handler gets the grace period to finish and be acked).
   * `signal.reason` carries the cause. The job's slot is given to the next job
   * at once, so a handler that ignores the signal runs beside it, and its
   * later result is discarded.
   */
  signal: AbortSignal;
  /** Log local job progress (0-100); backend progress persistence is not yet available. */
  progress: (percent: number, message?: string) => Promise<void>;
  /** Log a message */
  log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: unknown,
  ) => void;
}

/** Job handler function. `TPayload` types `ctx.payload` (default `JsonValue`). */
export type JobHandler<TPayload = JsonValue> = (
  context: JobContext<TPayload>,
) => Promise<JsonValue | void>;

/** Job processing result */
export interface JobResult {
  success: boolean;
  result?: JsonValue;
  error?: string;
}

/** Worker event types */
export type WorkerEvent =
  | "started"
  | "stopped"
  | "error"
  | "job:claimed"
  | "job:started"
  | "job:completed"
  | "job:failed"
  | "job:timeout"
  | "job:lease_lost";

/** Worker event data types */
export interface WorkerEventData {
  started: { workerId: string; queueName: string };
  stopped: { workerId: string; reason: string };
  error: { error: Error };
  "job:claimed": { jobId: string; queueName: string };
  "job:started": { jobId: string; queueName: string };
  "job:completed": { jobId: string; queueName: string; result?: JsonValue };
  "job:failed": {
    jobId: string;
    queueName: string;
    error: string;
    willRetry: boolean;
  };
  "job:timeout": { jobId: string; queueName: string };
  /**
   * This worker no longer holds the job: it runs, or will run, somewhere else.
   * The handler was aborted and this execution reports nothing.
   */
  "job:lease_lost": {
    jobId: string;
    queueName: string;
    leaseId?: string | null;
    /** The request that found out */
    operation: "heartbeat" | "complete" | "fail";
    error: Error;
  };
}

/** Active job tracking */
export interface ActiveJob {
  readonly executionId: symbol;
  job: ClaimedJob;
  startedAt: Date;
  heartbeatTimer?: ReturnType<typeof setTimeout>;
  /**
   * When the lease ends at the earliest, on the monotonic clock in ms: its
   * length after the request that granted or renewed it was sent.
   */
  leaseUntil?: number;
  /** Ends the renewal of the lease that is under way */
  renewal?: AbortController;
  /** Fires when the job exceeds its `timeoutSeconds` */
  timeoutTimer?: ReturnType<typeof setTimeout>;
  abortController: AbortController;
  /**
   * The outcome of this execution is decided (acked, or about to be): nothing
   * else may ack it. Set when the handler settles or the shutdown fails it.
   */
  settled?: boolean;
  /**
   * The lease is gone and somebody else may run the job, so this execution must
   * not complete or fail it.
   */
  leaseLost?: boolean;
  /** The complete/fail request for this execution, once started. */
  ack?: Promise<void>;
}
