/**
 * Spooled Worker
 *
 * Worker runtime for processing jobs from a queue.
 */

import { randomUUID } from "crypto";
import { hostname as osHostname } from "os";
import type { SpooledRestClient } from "../rest-client.js";
import { DEFAULT_CONFIG, SDK_VERSION, definedOptions } from "../config.js";
import {
  ConflictError,
  PayloadTooLargeError,
  RateLimitError,
  ServerError,
  SpooledError,
  TimeoutError,
  isRetryableError,
} from "../errors.js";
import type { JsonValue } from "../types/common.js";
import type { ClaimedJob } from "../types/jobs.js";
import type { RegisterWorkerResponse } from "../types/workers.js";
import {
  INVALID_RESPONSE,
  cannotRelease,
  isAlreadyCompleted,
  isAlreadyFailed,
  isJobFinished,
  isLeaseLost,
  isNotFound,
  isUnreachable,
  isVerdict,
  mayHaveArrived,
} from "../utils/ack.js";
import { coerceFailureMessage, describeThrown } from "../utils/failure.js";
import type { RequestOptions } from "../utils/http.js";
import { MAX_TIMER_MS, calculateDelay, withRetry } from "../utils/retry.js";
import type {
  SpooledWorkerOptions,
  WorkerState,
  JobHandler,
  JobContext,
  WorkerEvent,
  WorkerEventData,
  ActiveJob,
} from "./types.js";

/** Default options */
const DEFAULT_OPTIONS = {
  concurrency: 5,
  pollInterval: 1000,
  leaseDuration: 30,
  heartbeatFraction: 0.5,
  autoStart: false,
  shutdownTimeout: 30000,
} as const;

/**
 * Options with every defaultable field filled in. `workerId` stays optional:
 * without one, every start of a process registers a new worker.
 */
type ResolvedWorkerOptions = Required<Omit<SpooledWorkerOptions, "workerId">> &
  Pick<SpooledWorkerOptions, "workerId">;

/** Event handler type. What an async handler returns is awaited for errors. */
type EventHandler<E extends WorkerEvent> = (data: WorkerEventData[E]) => void;

type AckOperation = "complete" | "fail";

/** Failure text sent when a handler outlives the job's `timeoutSeconds`. */
const JOB_TIMEOUT_MESSAGE = "Job timeout exceeded";

/** Failure text sent for a handler still running when the shutdown grace ends. */
const SHUTDOWN_TIMEOUT_MESSAGE = "Worker shutdown timeout";

/** How long `stop()` waits for the last answers once the grace period is over. */
const LAST_ANSWERS_MS = 5000;

/** Time a heartbeat or ack gets even when the lease should have ended already. */
const MIN_ANSWER_MS = 5000;

/** Heartbeat interval when the server names none. */
const DEFAULT_WORKER_HEARTBEAT_SECS = 10;

/** Shortest pause between two claims while the queue has more work. */
const MIN_CLAIM_GAP_MS = 100;

/** After a claim ran into the rate limit, claims keep to `pollInterval` this long. */
const CALM_AFTER_LIMIT_MS = 30_000;

/** Longest pause after failed claims or automatic starts, unless the server asks for more. */
const MAX_CLAIM_PAUSE_MS = 10_000;

/** Longest pause between two attempts to renew a lease or report a job. */
const MAX_ACK_PAUSE_MS = 5000;

/**
 * A server that answers an ack with a 500 for this long will not take it. With
 * the default lease of 30 seconds that leaves time to report the failure.
 */
const REFUSED_ACK_MS = 25_000;

/** Attempts of one heartbeat or ack that may wait for their answers side by side. */
const MAX_OPEN_ATTEMPTS = 4;

/** The same warning is not repeated within this time. */
const WARNING_INTERVAL_MS = 60_000;

/** How a handler run ended. Decided once per execution. */
type HandlerOutcome =
  | { kind: "returned"; value: JsonValue | void }
  | { kind: "threw"; error: unknown }
  | { kind: "timeout" };

/** A claimed job whose handler has not begun. */
interface Unstarted {
  job: ClaimedJob;
  /** `job:claimed` was emitted for it */
  announced: boolean;
}

/** What became of a request that was sent until it got through. */
type Delivery =
  /** `sentAt`: when the attempt that got through was sent, on the clock of `now()` */
  | { delivered: true; sentAt: number }
  | {
      delivered: false;
      error: unknown;
      /** An attempt before the one with this error may have reached the server */
      doubtful: boolean;
    };

/** Milliseconds on a clock that does not jump when the system time is set. */
const now = (): number => globalThis.performance.now();

/**
 * Spooled Worker
 *
 * @example
 * ```typescript
 * const worker = new SpooledWorker(client, {
 *   queueName: 'my-queue',
 *   concurrency: 10,
 * });
 *
 * worker.process(async (ctx) => {
 *   console.log('Processing job:', ctx.jobId);
 *   await doSomeWork(ctx.payload);
 *   return { success: true };
 * });
 *
 * await worker.start();
 *
 * // Graceful shutdown
 * process.on('SIGTERM', () => worker.stop());
 * ```
 */
export class SpooledWorker {
  private readonly client: SpooledRestClient;
  private readonly options: ResolvedWorkerOptions;
  private readonly debug: (msg: string, meta?: unknown) => void;

  private state: WorkerState = "idle";
  private workerId: string | null = null;
  /**
   * The id to register with. Generated here when the caller gives none, so that
   * a registration whose answer got lost can be repeated without leaving a
   * second worker behind.
   */
  private readonly registrationId: string;
  private handler: JobHandler | null = null;
  private activeJobs: Map<symbol, ActiveJob> = new Map();

  private autoStartTimer: ReturnType<typeof setImmediate> | null = null;
  private startPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;

  /** Aborted by stop(): ends every wait for the next attempt of something. */
  private stopping = new AbortController();
  /** Aborted when stop() no longer waits for a registration or a claim. */
  private intake = new AbortController();
  /**
   * Everything that waits for the server, or for the next attempt. One
   * controller each: Node 18 and 20 warn about a leak when more than ten
   * requests listen to the same signal.
   */
  private readonly waiting = new Set<AbortController>();
  /** Set when stop() is done: nothing of this run may outlive it. */
  private ended: Error | null = null;

  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the timer above fires. */
  private nextPollAt = 0;
  private lastPollAt = 0;
  /** The claim request currently on the wire, so a stop can wait for its jobs. */
  private pollInFlight: Promise<void> | null = null;
  private failedPolls = 0;
  /** Jobs that a stop keeps from starting, while they are given back. */
  private givingBack: Promise<unknown> | null = null;
  /** When the grace period of the current stop() ends. */
  private stopDeadline = Infinity;
  /** Until then no claim follows another at once (on the clock of `now()`). */
  private calmUntil = 0;
  /** The last claim got as many jobs as it asked for: there are likely more. */
  private moreWaiting = false;

  private workerHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private workerHeartbeatInFlight: Promise<void> | null = null;

  /** Wakes the shutdown drain when the last active job has been acked. */
  private drainWaiter: (() => void) | null = null;

  /** Warnings of the last minute, with the time they were given. */
  private readonly recentWarnings = new Map<string, number>();

  // Event handlers
  private eventHandlers: Map<WorkerEvent, Set<EventHandler<WorkerEvent>>> =
    new Map();

  constructor(client: SpooledRestClient, options: SpooledWorkerOptions) {
    this.client = client;
    this.options = resolveWorkerOptions(options);
    this.registrationId = this.options.workerId ?? randomUUID();

    // Get debug from client config
    const config = client.getConfig();
    this.debug = config.debug ?? (() => {});

    if (this.options.autoStart) {
      // Defer to next tick to allow process() to be called.
      this.autoStartTimer = setImmediate(() => {
        this.autoStartTimer = null;
        this.begin(true).catch((error) => {
          this.debug("Auto-start failed", error);
          // A failed registration was reported already. This one never got that
          // far: no handler, for example.
          if (this.state === "idle") {
            this.emit("error", { error: error as Error });
          }
        });
      });
    }
  }

  /**
   * Get current worker state
   */
  getState(): WorkerState {
    return this.state;
  }

  /**
   * Get worker ID (available after start)
   */
  getWorkerId(): string | null {
    return this.workerId;
  }

  /**
   * Get number of active jobs
   */
  getActiveJobCount(): number {
    return this.activeJobs.size;
  }

  /**
   * Register job handler.
   *
   * Pass a payload type to read `ctx.payload` without casting. It is not
   * checked at runtime, so validate payloads you do not control:
   *
   * ```typescript
   * worker.process<{ to: string; subject: string }>(async (ctx) => {
   *   const { to, subject } = ctx.payload;
   *   await sendEmail(to, subject);
   *   return { sent: true };
   * });
   * ```
   */
  process<TPayload = JsonValue>(handler: JobHandler<TPayload>): void {
    if (!this.canStart()) {
      throw new Error("Cannot set handler after worker has started");
    }
    // The handler is called with the claimed job's payload as-is; TPayload is
    // the caller's compile-time view of it.
    this.handler = handler as unknown as JobHandler;
  }

  /**
   * Start the worker
   *
   * Registers the worker and begins to claim jobs. While the server cannot be
   * reached, registration is retried within the client's `retry` settings; then
   * the call rejects. It may be called again after that, and after `stop()`.
   *
   * When `stop()` is called meanwhile, the call resolves without having started
   * the worker.
   */
  async start(): Promise<void> {
    this.cancelAutoStart();
    return this.begin(false);
  }

  private canStart(): boolean {
    return ["idle", "stopped", "error"].includes(this.state);
  }

  /** @param persistent - Nobody watches this start: keep trying. */
  private async begin(persistent: boolean): Promise<void> {
    if (!this.canStart()) {
      throw new Error(`Cannot start worker in state: ${this.state}`);
    }

    if (!this.handler) {
      throw new Error("No job handler registered. Call process() first.");
    }

    this.state = "starting";
    this.stopping = new AbortController();
    this.intake = new AbortController();
    this.ended = null;
    this.failedPolls = 0;
    this.moreWaiting = false;
    this.givingBack = null;
    this.stopDeadline = Infinity;

    this.startPromise = this.registerAndRun(persistent);
    try {
      await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async registerAndRun(persistent: boolean): Promise<void> {
    this.debug(`Starting worker for queue: ${this.options.queueName}`);
    const { signal: stopping } = this.stopping;

    try {
      const registration = await this.registerWithRetry(persistent);
      this.workerId = registration.id;
      this.debug(`Worker registered: ${this.workerId}`, registration);

      if (stopping.aborted) {
        return; // stop() is waiting for this, and deregisters
      }

      // Start worker heartbeat
      const { heartbeatIntervalSecs } = registration;
      const heartbeatInterval =
        (heartbeatIntervalSecs > 0
          ? heartbeatIntervalSecs
          : DEFAULT_WORKER_HEARTBEAT_SECS) * 1000;
      this.workerHeartbeatTimer = setInterval(
        () => this.beat(heartbeatInterval),
        Math.min(heartbeatInterval, MAX_TIMER_MS),
      );

      // Start polling
      this.state = "running";
      this.emit("started", {
        workerId: this.workerId,
        queueName: this.options.queueName,
      });
      this.schedulePoll(this.options.pollInterval);
    } catch (error) {
      if (stopping.aborted) {
        this.debug("Stopped before the worker was registered", error);
        return;
      }
      this.state = "error";
      this.emit("error", { error: error as Error });
      throw error;
    }
  }

  private async register(workerId: string): Promise<RegisterWorkerResponse> {
    const registration = await this.client.workers.register(
      {
        queueName: this.options.queueName,
        workerId,
        hostname: this.options.hostname,
        workerType: this.options.workerType,
        maxConcurrency: this.options.concurrency,
        metadata: this.options.metadata,
        version: this.options.version,
      },
      // One request at a time: the waits in between belong to the worker, so
      // that stop() can end them.
      { signal: this.intake.signal, skipRetry: true },
    );
    if (!registration?.id) {
      // Without an id the worker would run and never claim a job.
      throw new SpooledError(
        "The server's answer to the registration names no worker. Is baseUrl right?",
        200,
        INVALID_RESPONSE,
      );
    }
    return registration;
  }

  private registerWithRetry(persistent: boolean) {
    const retry = {
      ...DEFAULT_CONFIG.retry,
      ...definedOptions(this.client.getConfig().retry),
    };
    if (persistent) {
      retry.maxRetries = Infinity;
      retry.maxDelay = Math.min(retry.maxDelay, MAX_CLAIM_PAUSE_MS);
    }
    return withRetry(() => this.register(this.registrationId), {
      signal: this.stopping.signal,
      config: {
        ...retry,
        // A plan's worker limit clears by itself, but not soon: the place of a
        // worker that crashed is free again after about 90 seconds.
        retryOn: (error) =>
          error instanceof RateLimitError
            ? persistent || !error.isQuota
            : isRetryableError(error) || isUnreachable(error),
      },
      onRetry: (attempt, error, delayMs) => {
        this.debug(`Registration failed, attempt ${attempt}`, {
          error,
          delayMs,
        });
        if (persistent) {
          this.emit("error", { error });
        }
      },
    });
  }

  private cancelAutoStart(): void {
    if (this.autoStartTimer) {
      clearImmediate(this.autoStartTimer);
      this.autoStartTimer = null;
    }
  }

  /**
   * Stop the worker gracefully.
   *
   * Drains: the worker stops claiming, then lets running handlers finish for
   * up to `shutdownTimeout`. Jobs that were claimed but whose handler has not
   * begun are not started: they are given back, so that another worker gets
   * them at once (with a server before API 0.1.134 they run like the others). A handler that returns completes its job and one
   * that throws fails it, even though a stop was requested meanwhile; its
   * `signal` is NOT aborted during the grace period. Only handlers still
   * running when the timeout ends are aborted and failed with "Worker shutdown
   * timeout". The worker deregisters last.
   *
   * A server that does not answer cannot hold it up: the call takes at most
   * `shutdownTimeout` and 5 seconds. Calling it again returns the same promise;
   * calling it during `start()` ends the start.
   */
  async stop(): Promise<void> {
    this.cancelAutoStart();
    if (!this.shutdownPromise) {
      if (this.state !== "running" && this.state !== "starting") {
        return;
      }
      this.shutdownPromise = this.doStop().finally(() => {
        this.shutdownPromise = null;
      });
    }
    return this.shutdownPromise;
  }

  private async doStop(): Promise<void> {
    const deadline = now() + this.options.shutdownTimeout;
    this.stopDeadline = deadline;
    this.state = "stopping";
    this.debug("Stopping worker...");
    this.stopping.abort();

    // Stop polling
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }

    // A registration already on the wire gives the worker a place to give back.
    await settledBy(deadline, this.startPromise);

    // A claim already on the wire still returns jobs this worker now holds
    // leases for. Let it land first so they join the drain below instead of
    // starting after the worker has deregistered.
    await settledBy(deadline, this.pollInFlight);
    this.intake.abort();

    // Drain: the worker heartbeat and every job heartbeat keep running while
    // handlers finish, so neither the worker nor a lease expires mid-drain.
    if (this.activeJobs.size > 0) {
      this.debug(
        `Waiting for ${this.activeJobs.size} active jobs to complete...`,
      );
      await settledBy(
        deadline,
        new Promise<void>((resolve) => (this.drainWaiter = resolve)),
      );
      this.drainWaiter = null;
    }

    // The grace period is over; what is left are requests, not handlers.
    const lastAnswer = now() + LAST_ANSWERS_MS;

    // Whatever is still running outlived the grace period: abort and fail it.
    // A job whose handler returned just before the deadline is already
    // settled (its ack is in flight) and is only awaited, not failed. Acks
    // must land before the worker deregisters.
    const unfinished = Array.from(this.activeJobs.values());
    const acks = Promise.all(
      unfinished.map((active) =>
        active.settled ? active.ack : this.abandonJob(active),
      ),
    );
    await settledBy(lastAnswer, acks);
    await settledBy(lastAnswer, this.givingBack);

    // Stop worker heartbeat
    if (this.workerHeartbeatTimer) {
      clearInterval(this.workerHeartbeatTimer);
      this.workerHeartbeatTimer = null;
    }
    // One on the wire may be about to register the worker again.
    await settledBy(lastAnswer, this.workerHeartbeatInFlight);

    // Deregister worker
    const workerId = this.workerId;
    if (workerId) {
      try {
        await this.answerWithin(Math.max(lastAnswer - now(), 1000), (signal) =>
          this.client.workers.deregister(workerId, { signal }),
        );
        this.debug("Worker deregistered");
      } catch (error) {
        this.debug("Failed to deregister worker", error);
      }
    }

    // End what still waits for an answer; an ack among it reports that it
    // could not be delivered.
    const ended = new TimeoutError(
      "The worker stopped before the server answered",
    );
    this.ended = ended;
    this.waiting.forEach((controller) => controller.abort(ended));
    await acks;
    this.activeJobs.forEach((active) => this.cleanupJob(active));

    this.state = "stopped";
    this.workerId = null;
    this.emit("stopped", { workerId: workerId ?? "", reason: "graceful" });
  }

  /**
   * Add event listener
   */
  on<E extends WorkerEvent>(event: E, handler: EventHandler<E>): () => void {
    if (!this.eventHandlers.has(event)) {
      this.eventHandlers.set(event, new Set());
    }
    this.eventHandlers.get(event)!.add(handler as EventHandler<WorkerEvent>);
    return () => this.off(event, handler);
  }

  /**
   * Remove event listener
   */
  off<E extends WorkerEvent>(event: E, handler: EventHandler<E>): void {
    const handlers = this.eventHandlers.get(event);
    if (handlers) {
      handlers.delete(handler as EventHandler<WorkerEvent>);
    }
  }

  // Private methods

  private emit<E extends WorkerEvent>(
    event: E,
    data: WorkerEventData[E],
  ): void {
    const handlers = this.eventHandlers.get(event);
    if (event === "error" && !handlers?.size) {
      this.warnUnheard((data as WorkerEventData["error"]).error);
    }
    const report = (error: unknown) =>
      this.debug("Event handler error", { event, error });
    handlers?.forEach((handler) => {
      try {
        // An async listener returns a promise although its type says void.
        const result: unknown = handler(data);
        Promise.resolve(result).catch(report);
      } catch (error) {
        report(error);
      }
    });
  }

  /** An error without a listener must not disappear without a trace. */
  private warnUnheard(error: unknown): void {
    const text = `Spooled worker for queue "${this.options.queueName}": ${describeThrown(error)}`;
    const at = now();
    for (const [given, since] of this.recentWarnings) {
      if (at - since >= WARNING_INTERVAL_MS) this.recentWarnings.delete(given);
    }
    if (this.recentWarnings.has(text)) return;
    this.recentWarnings.set(text, at);
    process.emitWarning(
      `${text} (listen with worker.on("error", ...) to handle this)`,
      "SpooledWorkerWarning",
    );
  }

  /**
   * Call the server, and give up after `limitMs` or when the worker has
   * stopped, even if the call does not react to its signal.
   */
  private async answerWithin<T>(
    limitMs: number,
    call: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    return this.untilEnded(async (controller) => {
      const { signal } = controller;
      const timer = setTimeout(
        () =>
          controller.abort(
            new TimeoutError(
              `No answer within ${Math.round(limitMs)}ms`,
              limitMs,
            ),
          ),
        Math.min(limitMs, MAX_TIMER_MS),
      );
      try {
        return await Promise.race([
          call(signal),
          new Promise<never>((_resolve, reject) => {
            if (signal.aborted) {
              reject(signal.reason);
            }
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            });
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    });
  }

  /** Run something that stop() aborts through the controller if it lasts. */
  private async untilEnded<T>(
    wait: (controller: AbortController) => Promise<T>,
    controller = new AbortController(),
  ): Promise<T> {
    if (this.ended) {
      controller.abort(this.ended);
    }
    this.waiting.add(controller);
    try {
      return await wait(controller);
    } finally {
      this.waiting.delete(controller);
    }
  }

  /**
   * Send a request that has to get through while a lease lasts, again and again
   * if need be.
   *
   * An attempt without an answer may be on a dead connection, so after half of
   * the time left another one goes out. It goes out beside the first, which is
   * not cut off: the server may only be slow, or the result large, and every
   * attempt would then end the same way.
   *
   * @param leaseEnd - When the lease ends, as far as known by now. The last
   *   attempt goes out then at the latest and has 5 seconds.
   * @param mayPass - Whether the same request may succeed later
   * @param controller - Aborts it from outside
   */
  private async deliver(
    send: (options: RequestOptions) => Promise<unknown>,
    leaseEnd: () => number,
    mayPass: (error: unknown, attempt: number) => boolean,
    controller?: AbortController,
  ): Promise<Delivery> {
    return this.untilEnded(async (over) => {
      const { signal } = over;
      const aborted = new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
      });
      const open = new Set<Promise<void>>();
      const answers: Array<{ sentAt: number; failure?: { error: unknown } }> =
        [];
      const startedAt = now();
      let attempt = 0;
      let sentAt = startedAt;
      let nextAt = startedAt;
      let lastError: { error: unknown } | undefined;
      let doubtful = false;
      const undelivered = (error: unknown): Delivery => ({
        delivered: false,
        error,
        doubtful,
      });

      const sendOnce = async (at: number): Promise<void> => {
        try {
          await send({ signal, skipRetry: true });
          answers.push({ sentAt: at });
        } catch (error) {
          answers.push({ sentAt: at, failure: { error } });
        }
      };

      try {
        while (!signal.aborted) {
          if (now() >= nextAt && open.size < MAX_OPEN_ATTEMPTS) {
            doubtful ||= open.size > 0;
            attempt++;
            sentAt = now();
            nextAt =
              sentAt + Math.max(MIN_ANSWER_MS, (leaseEnd() - sentAt) / 2);
            const run = sendOnce(sentAt).then(() => void open.delete(run));
            open.add(run);
          }
          const giveUpAt = () => Math.max(leaseEnd(), sentAt + MIN_ANSWER_MS);
          if (answers.length === 0) {
            const wakeAt =
              open.size < MAX_OPEN_ATTEMPTS
                ? Math.min(nextAt, giveUpAt())
                : giveUpAt();
            await settledBy(wakeAt, Promise.race([aborted, ...open]));
          }

          const answer = answers.shift();
          if (answer && !answer.failure) {
            return { delivered: true, sentAt: answer.sentAt };
          }
          if (signal.aborted) break;
          if (answer?.failure) {
            lastError = answer.failure;
            const { error } = lastError;
            if (!mayPass(error, attempt)) return undelivered(error);
            doubtful ||= mayHaveArrived(error);
            const at = now();
            if (at < leaseEnd()) {
              nextAt = Math.min(at + ackPause(error, attempt), leaseEnd());
            } else if (open.size > 0) {
              nextAt = Infinity;
            } else {
              return undelivered(error);
            }
          } else if (now() >= giveUpAt()) {
            const waited = Math.round(now() - startedAt);
            return undelivered(
              lastError
                ? lastError.error
                : new TimeoutError(`No answer within ${waited}ms`, waited),
            );
          }
        }
        return undelivered(lastError ? lastError.error : signal.reason);
      } finally {
        over.abort(); // the attempts that are still open
      }
    }, controller);
  }

  private schedulePoll(delayMs: number): void {
    if (this.state !== "running") {
      return;
    }
    if (this.pollTimer) {
      clearTimeout(this.pollTimer);
    }

    this.nextPollAt = now() + delayMs;
    this.pollTimer = setTimeout(
      () => {
        this.pollTimer = null;
        const run = this.poll();
        this.pollInFlight = run;
        const done = () => {
          if (this.pollInFlight === run) {
            this.pollInFlight = null;
          }
        };
        run.then(done, done);
      },
      Math.min(delayMs, MAX_TIMER_MS),
    );
  }

  /** When to claim next, if the last claim did not fail. */
  private pollDelay(): number {
    const { concurrency, pollInterval } = this.options;
    const free = concurrency - this.activeJobs.size;
    if (
      !this.moreWaiting ||
      // A claim is a request too: make it once it can fill half of the slots.
      free < Math.ceil(concurrency / 2) ||
      !this.mayHurry()
    ) {
      return pollInterval;
    }
    const gap = Math.min(MIN_CLAIM_GAP_MS, pollInterval);
    return Math.max(0, this.lastPollAt + gap - now());
  }

  /**
   * Whether a claim may follow a full one at once.
   *
   * Not with a `pollInterval` above the default: it is there to slow the worker
   * down. And not while the rate limit is short: everything else that uses the
   * organization's API keys draws on it too.
   */
  private mayHurry(): boolean {
    if (this.options.pollInterval > DEFAULT_OPTIONS.pollInterval) return false;
    if (now() < this.calmUntil) return false;
    // A client made by hand, for a test, may not have the method.
    const { limit, remaining } = this.client.getRateLimitInfo?.() ?? {};
    return (
      limit === undefined || remaining === undefined || remaining >= limit / 2
    );
  }

  /** A slot became free: do not wait for the interval while jobs are waiting. */
  private pollSooner(): void {
    if (this.pollTimer && this.moreWaiting) {
      const delay = this.pollDelay();
      if (now() + delay < this.nextPollAt) {
        this.schedulePoll(delay);
      }
    }
  }

  private async poll(): Promise<void> {
    if (this.state !== "running" || !this.workerId) {
      return;
    }

    // Check if we have capacity
    const availableSlots = this.options.concurrency - this.activeJobs.size;
    if (availableSlots <= 0) {
      this.schedulePoll(this.options.pollInterval);
      return;
    }

    const { signal } = this.intake;
    const { workerId } = this;
    const claimedAt = now();
    this.lastPollAt = claimedAt;
    let delay: number;
    try {
      // Claim jobs
      const result = await this.client.jobs.claim(
        {
          queueName: this.options.queueName,
          workerId,
          limit: availableSlots,
          leaseDurationSecs: this.options.leaseDuration,
        },
        { signal, skipRetry: true },
      );
      if (signal.aborted) {
        this.debug("Claim answered after the stop; giving its jobs back");
        const late = result.jobs.map((job) => ({ job, announced: false }));
        this.givingBack = this.giveBack(late, workerId, claimedAt, signal);
        return;
      }

      this.failedPolls = 0;
      this.moreWaiting = result.jobs.length >= availableSlots;

      // Process claimed jobs. After a stop() none of them is started.
      const notStarted: Unstarted[] = [];
      for (const job of result.jobs) {
        if (this.state !== "running") {
          notStarted.push({ job, announced: false });
          continue;
        }
        this.emit("job:claimed", { jobId: job.id, queueName: job.queueName });
        // A listener may have called stop().
        if (this.getState() === "running") {
          this.processJob(job, claimedAt);
        } else {
          notStarted.push({ job, announced: true });
        }
      }
      if (notStarted.length > 0) {
        this.givingBack = this.giveBack(
          notStarted,
          workerId,
          claimedAt,
          signal,
        );
        await this.givingBack;
      }
      delay = this.pollDelay();
    } catch (error) {
      if (signal.aborted) {
        return;
      }
      this.debug("Poll failed", error);
      delay = this.delayAfterFailedPoll(error);
    }

    // Schedule next poll
    this.schedulePoll(delay);
  }

  private delayAfterFailedPoll(error: unknown): number {
    const { pollInterval } = this.options;
    this.failedPolls++;
    this.moreWaiting = false;

    const retryAfter = retryAfterMs(error);
    const isPassingLimit = error instanceof RateLimitError && !error.isQuota;
    if (error instanceof RateLimitError) {
      this.calmUntil = now() + CALM_AFTER_LIMIT_MS;
    }
    // A rate limit that clears after a few waits is routine, not an error.
    if (!isPassingLimit || this.failedPolls > DEFAULT_CONFIG.retry.maxRetries) {
      this.emit("error", { error: error as Error });
    }

    const pause = calculateDelay(this.failedPolls, {
      ...DEFAULT_CONFIG.retry,
      baseDelay: Math.max(pollInterval, MIN_CLAIM_GAP_MS),
      maxDelay: Math.max(pollInterval, MAX_CLAIM_PAUSE_MS),
    });
    return Math.max(
      pause,
      // A proxy's maintenance page may ask for hours: look again every minute.
      isPassingLimit ? retryAfter : Math.min(retryAfter, 60_000),
    );
  }

  /**
   * Give back jobs that a stop keeps from starting. A server that cannot take
   * them back leaves them to this worker, which runs them as long as it still
   * waits for jobs.
   */
  private async giveBack(
    jobs: Unstarted[],
    workerId: string,
    claimedAt: number,
    intake: AbortSignal,
  ): Promise<void> {
    await Promise.all(
      jobs.map(async ({ job, announced }) => {
        if (await this.release(job, workerId)) return;
        if (intake.aborted || now() >= this.stopDeadline) return;
        if (!announced) {
          this.emit("job:claimed", { jobId: job.id, queueName: job.queueName });
        }
        this.processJob(job, claimedAt);
      }),
    );
  }

  /**
   * Try once to give a job back, within the time the stop has left.
   *
   * @returns `false` if the server cannot do that, so that nothing has changed.
   *   After anything else the job must not be run here: it was given back, is
   *   not held any more, or nobody knows, and then its lease ends by itself.
   */
  private async release(job: ClaimedJob, workerId: string): Promise<boolean> {
    const { leaseId } = job;
    if (!leaseId || typeof this.client.jobs.release !== "function") {
      return false;
    }
    const limit = this.stopDeadline + LAST_ANSWERS_MS - now();
    if (limit <= 0) return true;
    try {
      await this.answerWithin(limit, (signal) =>
        this.client.jobs.release(
          job.id,
          { workerId, leaseId },
          { signal, skipRetry: true },
        ),
      );
      this.debug(`Gave job ${job.id} back`);
    } catch (error) {
      this.debug(`Could not give job ${job.id} back`, error);
      return !cannotRelease(error);
    }
    return true;
  }

  private processJob(job: ClaimedJob, claimedAt = now()): void {
    const abortController = new AbortController();
    const activeJob: ActiveJob = {
      executionId: Symbol(job.id),
      job,
      startedAt: new Date(),
      abortController,
      settled: false,
      leaseUntil: claimedAt + this.leaseMs(),
    };

    this.activeJobs.set(activeJob.executionId, activeJob);

    // Capture the immutable execution so a replacement lease cannot be borrowed.
    this.scheduleJobHeartbeat(activeJob, claimedAt + this.heartbeatMs());

    // Execute handler
    this.executeHandler(activeJob).catch((error) => {
      this.debug(`Execution of job ${job.id} failed`, error);
      this.emit("error", { error: error as Error });
    });
  }

  private leaseMs(): number {
    return this.options.leaseDuration * 1000;
  }

  private heartbeatMs(): number {
    return this.leaseMs() * this.options.heartbeatFraction;
  }

  private async executeHandler(activeJob: ActiveJob): Promise<void> {
    const { job, abortController } = activeJob;
    const { signal } = abortController;

    this.emit("job:started", { jobId: job.id, queueName: job.queueName });

    const context: JobContext = {
      jobId: job.id,
      queueName: job.queueName,
      payload: job.payload,
      retryCount: job.retryCount,
      maxRetries: job.maxRetries,
      signal,
      progress: async (percent: number, message?: string) => {
        const boundedPercent = Math.max(0, Math.min(100, percent));
        this.debug(`[${job.id}] progress ${boundedPercent}%`, message);
      },
      log: (level, message, meta) => {
        this.debug(`[${job.id}] [${level}] ${message}`, meta);
      },
    };

    try {
      const outcome = await this.runHandler(activeJob, context);

      // A lost lease means another worker may already be running this job.
      // Acking it would be refused and must not happen.
      if (activeJob.leaseLost) {
        this.debug(`Job ${job.id} lost its lease; dropping late result`);
        return;
      }
      // The shutdown drain already failed this job while its handler was still
      // running; the lease is gone, so a late result must not be sent.
      if (activeJob.settled) {
        this.debug(`Job ${job.id} was already settled; dropping late result`);
        return;
      }
      activeJob.settled = true;

      // The abort signal is only a hint to the handler. Whatever the handler
      // did decides the ack: a result that arrives after a stop was requested
      // is still sent, never silently dropped.
      switch (outcome.kind) {
        case "returned":
          activeJob.ack = this.completeJob(
            activeJob,
            outcome.value ?? undefined,
          );
          break;
        case "threw":
          activeJob.ack = this.failJob(
            activeJob,
            describeThrown(outcome.error),
          );
          break;
        case "timeout":
          // Stop the handler if it listens, then fail the job: extending the
          // lease of a hung handler forever would keep the job and its
          // concurrency slot stuck.
          abortController.abort(new Error(JOB_TIMEOUT_MESSAGE));
          this.emit("job:timeout", {
            jobId: job.id,
            queueName: job.queueName,
          });
          activeJob.ack = this.failJob(activeJob, JOB_TIMEOUT_MESSAGE);
          break;
      }
      await activeJob.ack;
    } finally {
      this.cleanupJob(activeJob);
    }
  }

  /**
   * Run the handler, racing it against the job's `timeoutSeconds`.
   * Never rejects: a throw (sync or async) is reported as an outcome.
   */
  private runHandler(
    activeJob: ActiveJob,
    context: JobContext,
  ): Promise<HandlerOutcome> {
    const run = (async (): Promise<HandlerOutcome> => {
      try {
        return { kind: "returned", value: await this.handler!(context) };
      } catch (error) {
        return { kind: "threw", error };
      }
    })();

    const { timeoutSeconds } = activeJob.job;
    if (typeof timeoutSeconds !== "number" || !(timeoutSeconds > 0)) {
      return run;
    }

    return new Promise<HandlerOutcome>((resolve) => {
      activeJob.timeoutTimer = setTimeout(
        () => resolve({ kind: "timeout" }),
        Math.min(timeoutSeconds * 1000, MAX_TIMER_MS),
      );
      run.then((outcome) => {
        this.clearTimeoutTimer(activeJob);
        resolve(outcome);
      });
    });
  }

  /** Abort a handler that outlived the shutdown grace period and fail its job. */
  private async abandonJob(activeJob: ActiveJob): Promise<void> {
    this.debug(`Force-failing job ${activeJob.job.id} due to shutdown timeout`);
    // Mark first: the handler may react to the abort, or finish later, and its
    // outcome must not be acked on top of this failure.
    activeJob.settled = true;
    activeJob.abortController.abort(new Error(SHUTDOWN_TIMEOUT_MESSAGE));
    activeJob.ack = this.failJob(activeJob, SHUTDOWN_TIMEOUT_MESSAGE);
    await activeJob.ack;
    // The handler's finally may never run if user code ignores the abort
    // signal, so explicitly clear this exact execution's timers.
    this.cleanupJob(activeJob);
  }

  private async completeJob(
    activeJob: ActiveJob,
    result?: JsonValue,
  ): Promise<void> {
    const { job } = activeJob;

    // Without this the job would stay `processing` until its lease ran out, and
    // then run again to the same end.
    const problem = encodingProblem(result);
    if (problem !== undefined) {
      return this.failJob(
        activeJob,
        `The job result cannot be written as JSON: ${problem}`,
      );
    }

    const outcome = await this.settle(
      activeJob,
      "complete",
      isAlreadyCompleted,
      (params, options) =>
        this.client.jobs.complete(job.id, { ...params, result }, options),
    );
    if (outcome === "recorded") {
      this.emit("job:completed", {
        jobId: job.id,
        queueName: job.queueName,
        result,
      });
    } else if (outcome !== "lost") {
      if (isRefusedResult(outcome)) {
        return this.failJob(
          activeJob,
          `The server did not accept the job result: ${outcome.message}`,
        );
      }
      this.reportUnsettled(activeJob, outcome);
    }
  }

  private async failJob(
    activeJob: ActiveJob,
    errorMessage: string,
  ): Promise<void> {
    const { job } = activeJob;
    const message = coerceFailureMessage(errorMessage);

    const outcome = await this.settle(
      activeJob,
      "fail",
      isAlreadyFailed,
      (params, options) =>
        this.client.jobs.fail(job.id, { ...params, error: message }, options),
    );
    if (outcome === "recorded") {
      this.emit("job:failed", {
        jobId: job.id,
        queueName: job.queueName,
        error: message,
        willRetry: job.retryCount < job.maxRetries,
      });
    } else if (outcome !== "lost") {
      this.reportUnsettled(activeJob, outcome);
    }
  }

  /** The job is over but the server does not know: it will run again. */
  private reportUnsettled(activeJob: ActiveJob, error: Error): void {
    this.debug(`Could not report the end of job ${activeJob.job.id}`, error);
    this.emit("error", { error });
  }

  /**
   * Report the end of a job, for as long as its lease may last.
   *
   * The result exists only here. A server that is away for a moment must not
   * cost it, so the request is repeated until the server answers or the lease
   * has ended. The job's heartbeat goes on meanwhile.
   */
  private async settle(
    activeJob: ActiveJob,
    operation: AckOperation,
    isAlreadyRecorded: (error: unknown) => boolean,
    send: (
      params: { workerId: string; leaseId?: string },
      options: RequestOptions,
    ) => Promise<unknown>,
  ): Promise<"recorded" | "lost" | Error> {
    const { workerId } = this;
    if (!workerId || activeJob.leaseLost) return "lost";
    const { leaseId } = activeJob.job;
    const params = { workerId, ...(leaseId != null && { leaseId }) };

    // Heartbeats that get through do not prolong this for ever, but a slow
    // answer has as long as the client allows any other.
    const timeout = this.client.getConfig().timeout ?? DEFAULT_CONFIG.timeout;
    const startedAt = now();
    const latest = startedAt + Math.max(this.leaseMs(), timeout);

    const outcome = await this.deliver(
      (options) => send(params, options),
      () => Math.min(activeJob.leaseUntil ?? latest, latest),
      (error, attempt) => {
        this.debug(`Attempt ${attempt} to ${operation} job failed`, error);
        return (
          isUnreachable(error) ||
          (error instanceof ServerError && now() - startedAt < REFUSED_ACK_MS)
        );
      },
    );
    if (outcome.delivered) return "recorded";

    // The answer to an earlier attempt got lost, not the attempt itself.
    if (outcome.doubtful && isAlreadyRecorded(outcome.error)) {
      return "recorded";
    }
    if (isLeaseLost(outcome.error)) {
      this.noteLeaseLost(activeJob, outcome.error, operation);
      return "lost";
    }
    return toError(outcome.error);
  }

  private clearTimeoutTimer(activeJob: ActiveJob): void {
    if (activeJob.timeoutTimer) {
      clearTimeout(activeJob.timeoutTimer);
      activeJob.timeoutTimer = undefined;
    }
  }

  private cleanupJob(activeJob: ActiveJob): void {
    this.clearHeartbeatTimer(activeJob);
    activeJob.renewal?.abort();
    this.clearTimeoutTimer(activeJob);

    if (this.activeJobs.get(activeJob.executionId) === activeJob) {
      this.activeJobs.delete(activeJob.executionId);
      if (this.activeJobs.size === 0) {
        this.drainWaiter?.();
      }
      this.pollSooner();
    }
  }

  private clearHeartbeatTimer(activeJob: ActiveJob): void {
    if (activeJob.heartbeatTimer) {
      clearTimeout(activeJob.heartbeatTimer);
      activeJob.heartbeatTimer = undefined;
    }
  }

  /** @param at - On the clock of `now()` */
  private scheduleJobHeartbeat(activeJob: ActiveJob, at: number): void {
    // The job may have ended while its last heartbeat was on the wire.
    if (!this.activeJobs.has(activeJob.executionId)) return;
    this.clearHeartbeatTimer(activeJob);
    activeJob.heartbeatTimer = setTimeout(
      () => {
        activeJob.heartbeatTimer = undefined;
        void this.sendJobHeartbeat(activeJob);
      },
      Math.max(0, at - now()),
    );
  }

  /**
   * Renew the lease, and plan the next renewal.
   *
   * It is tried until the lease ends. Without an answer by then the job counts
   * as lost, because the server now gives it to somebody else.
   */
  private async sendJobHeartbeat(activeJob: ActiveJob): Promise<void> {
    if (!this.workerId || activeJob.leaseLost) return;
    const { workerId } = this;
    const { job } = activeJob;
    const leaseUntil = activeJob.leaseUntil ?? now() + this.leaseMs();
    const isOver = (error: unknown) =>
      isLeaseLost(error) || isJobFinished(error);

    activeJob.renewal = new AbortController();
    const outcome = await this.deliver(
      (options) =>
        this.client.jobs.heartbeat(
          job.id,
          {
            workerId,
            leaseDurationSecs: this.options.leaseDuration,
            ...(job.leaseId != null && { leaseId: job.leaseId }),
          },
          options,
        ),
      () => leaseUntil,
      (error) => {
        this.debug(`Job heartbeat failed for ${job.id}`, error);
        return !isOver(error);
      },
      activeJob.renewal,
    );
    // The job ended while its last heartbeat was on the wire.
    if (!this.activeJobs.has(activeJob.executionId)) return;

    if (outcome.delivered) {
      activeJob.leaseUntil = outcome.sentAt + this.leaseMs();
      this.scheduleJobHeartbeat(activeJob, outcome.sentAt + this.heartbeatMs());
      return;
    }
    // Its ack is on the wire and may be what ended the lease. The answer to the
    // ack decides; there is nothing left to renew.
    if (activeJob.settled) return;
    this.noteLeaseLost(
      activeJob,
      isOver(outcome.error)
        ? outcome.error
        : new ConflictError(
            `Job lease ended before a heartbeat got through: ${describeThrown(outcome.error)}`,
            "LEASE_EXPIRED",
          ),
      "heartbeat",
    );
  }

  /**
   * The lease is gone. Abort the handler if it listens, stop renewing, and
   * refuse a later complete/fail with the stale lease.
   */
  private noteLeaseLost(
    activeJob: ActiveJob,
    cause: unknown,
    operation: "heartbeat" | AckOperation,
  ): void {
    if (activeJob.leaseLost) return;
    activeJob.leaseLost = true;
    const { job } = activeJob;
    const error = toError(cause);
    this.debug(`Job lease lost for ${job.id}; stopping handler`, error);
    // Free the slot now, and stop the timers: a timeout must not fail a job
    // that somebody else holds. The abort is only a hint: a handler that ignores
    // it (or whose I/O never returns) would otherwise hold a concurrency slot
    // forever. Its late result is dropped by the leaseLost check in
    // executeHandler.
    activeJob.settled = true;
    activeJob.abortController.abort(error);
    this.cleanupJob(activeJob);
    this.emit("job:lease_lost", {
      jobId: job.id,
      queueName: job.queueName,
      leaseId: job.leaseId,
      operation,
      error,
    });
  }

  /** Send the worker's heartbeat, unless the last one is still on the wire. */
  private beat(timeoutMs: number): void {
    if (this.workerHeartbeatInFlight) return;
    const beat = this.sendWorkerHeartbeat(timeoutMs).finally(() => {
      this.workerHeartbeatInFlight = null;
    });
    this.workerHeartbeatInFlight = beat;
  }

  private async sendWorkerHeartbeat(timeoutMs: number): Promise<void> {
    // Keep beating through the shutdown drain: a long `shutdownTimeout` would
    // otherwise let the stale-worker reaper take the worker (and its jobs).
    const { workerId } = this;
    if (!workerId || (this.state !== "running" && this.state !== "stopping")) {
      return;
    }

    try {
      await this.answerWithin(timeoutMs, (signal) =>
        this.client.workers.heartbeat(
          workerId,
          {
            currentJobs: this.activeJobs.size,
            status: "healthy",
          },
          { signal, skipRetry: true }, // the next beat is the retry
        ),
      );
    } catch (error) {
      this.debug("Worker heartbeat failed", error);
      // The server has forgotten the worker (removed after days offline, or by
      // hand). Jobs still flow, but the worker is missing everywhere else.
      if (isNotFound(error) && this.state === "running") {
        await this.registerAgain(workerId);
      }
    }
  }

  private async registerAgain(workerId: string): Promise<void> {
    try {
      // The same id: running jobs are leased to it.
      await this.answerWithin(MIN_ANSWER_MS, () => this.register(workerId));
      this.debug(`Worker registered again: ${workerId}`);
    } catch (error) {
      this.debug("Registering the worker again failed", error);
      if (!this.stopping.signal.aborted) {
        this.emit("error", { error: toError(error) });
      }
    }
  }
}

/** Fill in the defaults and refuse what cannot work. */
function resolveWorkerOptions(
  options: SpooledWorkerOptions,
): ResolvedWorkerOptions {
  const resolved = {
    ...DEFAULT_OPTIONS,
    hostname: osHostname(),
    workerType: "nodejs",
    version: SDK_VERSION,
    metadata: {},
    ...definedOptions(options),
  } as ResolvedWorkerOptions;

  const check = (
    name: keyof typeof DEFAULT_OPTIONS,
    rule: string,
    isValid: (value: number) => boolean,
  ): number => {
    const value = Number(resolved[name]);
    if (!isValid(value)) {
      throw new Error(`${name} must be ${rule}, got ${String(resolved[name])}`);
    }
    return value;
  };
  const wholeFrom = (min: number, max: number) => (value: number) =>
    Number.isInteger(value) && value >= min && value <= max;

  return {
    ...resolved,
    // What the API accepts.
    concurrency: check(
      "concurrency",
      "a whole number from 1 to 100",
      wholeFrom(1, 100),
    ),
    leaseDuration: check(
      "leaseDuration",
      "a whole number of seconds from 5 to 3600",
      wholeFrom(5, 3600),
    ),
    pollInterval: check("pollInterval", "0 or more", (value) => value >= 0),
    shutdownTimeout: check(
      "shutdownTimeout",
      "a number of milliseconds",
      (value) => !Number.isNaN(value),
    ),
    heartbeatFraction: Math.min(
      check("heartbeatFraction", "above 0", (value) => value > 0),
      0.9,
    ),
  };
}

/** Resolves when `work` has settled, or at `deadline` (on the clock of `now()`). */
async function settledBy(
  deadline: number,
  work: Promise<unknown> | null,
): Promise<void> {
  if (!work) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeUp = new Promise<void>((resolve) => {
    const left = Math.max(0, deadline - now());
    timer = setTimeout(resolve, Math.min(left, MAX_TIMER_MS));
  });
  // The timer is always cleared, so a clean stop leaves nothing that keeps the
  // process alive.
  await Promise.race([work.catch(() => {}), timeUp]);
  clearTimeout(timer);
}

/**
 * The server read the result and will not take it, now or later. A 413 counts
 * whoever sent it: the limit of a proxy is just as final.
 */
function isRefusedResult(error: Error): boolean {
  return (
    error instanceof PayloadTooLargeError ||
    (isVerdict(error) && [400, 422, 500].includes(error.statusCode))
  );
}

/** Why a value has no JSON form, or `undefined` when it has one. */
function encodingProblem(value: unknown): string | undefined {
  try {
    JSON.stringify(value);
    return undefined;
  } catch (error) {
    return describeThrown(error);
  }
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(describeThrown(value));
}

/** The `Retry-After` of an error in milliseconds, 0 when it has none. */
function retryAfterMs(error: unknown): number {
  const seconds =
    error instanceof RateLimitError
      ? error.rateLimitInfo.retryAfter
      : error instanceof ServerError
        ? error.retryAfter
        : undefined;
  return (seconds ?? 0) * 1000;
}

/** How long to wait before a heartbeat or an ack is sent again. */
function ackPause(error: unknown, attempt: number): number {
  return (
    retryAfterMs(error) ||
    calculateDelay(attempt, {
      ...DEFAULT_CONFIG.retry,
      maxDelay: MAX_ACK_PAUSE_MS,
    })
  );
}
