# Workers Guide

This guide covers the `SpooledWorker` runtime for processing jobs from queues.

## Basic Worker

```typescript
import { SpooledClient, SpooledWorker } from "@spooled/sdk";

const client = new SpooledClient({ apiKey: "sp_live_..." });

const worker = new SpooledWorker(client, {
  queueName: "emails",
  concurrency: 10,
  // No workerId: the server generates one (see Stable Worker IDs to keep one across restarts)
});

// The type argument types ctx.payload (it is not validated at runtime)
worker.process<{ to: string; subject: string }>(async (ctx) => {
  console.log(`Processing job ${ctx.jobId}`);
  const { to, subject } = ctx.payload;
  await sendEmail(to, subject);
  return { sent: true };
});

// Ctrl+C (SIGINT) and SIGTERM: drain running jobs, then deregister
const shutdown = async () => {
  await worker.stop();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await worker.start();
```

`ctx.payload` is `JsonValue` (any JSON) unless you pass a type argument to `process<T>()` or
annotate the handler's context as `JobContext<T>`.

## Configuration Options

```typescript
import { SpooledWorker } from "@spooled/sdk";

const worker = new SpooledWorker(client, {
  // Required
  queueName: "my-queue",

  // Concurrency
  concurrency: 10, // Max parallel jobs, 1-100 (default: 5)

  // Polling
  pollInterval: 1000, // Ask for jobs every N ms (default: 1000); more slows the worker down, see Polling

  // Lease Management
  leaseDuration: 30, // Lease duration in seconds, 5-3600 (default: 30)
  heartbeatFraction: 0.5, // Heartbeat at 50% of lease (default: 0.5)

  // Lifecycle
  autoStart: false, // Auto-start on construction (default: false)
  shutdownTimeout: 30000, // How long stop() lets running handlers finish (default: 30000)

  // Identification
  workerId: process.env.SPOOLED_WORKER_ID, // Stable id unique to you, see Stable Worker IDs (default: server-minted UUID)
  hostname: "web-7", // Worker hostname (default: os.hostname())
  workerType: "nodejs", // Worker type identifier
  version: "my-worker/2.3.0", // Optional application version (defaults to the SDK version)
  metadata: {
    // Custom metadata
    env: "production",
    region: "us-east-1",
  },
});
```

The runtime captures each claimed execution's immutable `leaseId` and echoes it on heartbeat, completion, and failure. If the same job is reclaimed, an older handler cannot settle or clean up the replacement lease.

An option that is `undefined` keeps its default. One that cannot work (`concurrency: 0`, a lease the API
does not accept, `NaN`) throws in the constructor.

### Polling

The worker asks for as many jobs as it has free slots, every `pollInterval`. When a claim is filled
completely, there is probably more work: the next claim then follows as soon as half of the slots are
free, at most ten times a second. After failed claims it waits longer, up to 10 seconds (or
`pollInterval`, if that is longer), and for as long as a `Retry-After` header asks.

The worker hurries only while there is room for it. It keeps to `pollInterval`, whatever waits in the queue:

- when `pollInterval` is above the default of 1000. Raise it to slow a worker down: it then runs at most
  `concurrency` jobs per interval;
- while less than half of the rate limit is left (`X-RateLimit-Remaining` of the last answer), because
  everything that uses your organization's API keys shares it;
- for 30 seconds after a claim was answered with a 429.

### Stable Worker IDs

Set `workerId` on any worker that restarts or redeploys. It must be 1-128 characters from
`[A-Za-z0-9._-]`, and it makes registration an upsert: the process reuses a single worker row, and
re-registering an id you already own is not charged against the plan worker cap.

Leave it unset and every new `SpooledWorker` registers under a fresh UUID, so each restart leaves the previous
registration counting against the cap until it has been silent for 90 seconds (two minutes before API 0.1.135). A worker
that crash-loops on a tight plan can exhaust its own worker limit that way and start failing to
register with HTTP 429.

Worker ids belong to your organization (API 0.1.134 or later; before that, all customers shared them
and an id somebody else used was refused with HTTP 409). Processes that run at the same time need
different ids. Build the id from a prefix, the host name and a random suffix, generate it once, and
keep it so every restart sends the same one:

```typescript
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { SpooledWorker } from "@spooled/sdk";

// Generated on the first start, then read back from the file on every restart.
function stableWorkerId(file = ".spooled-worker-id"): string {
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    const id = `myapp-${hostname()}-${randomBytes(6).toString("hex")}`; // e.g. myapp-web-1-3f9a0c12b7e4
    writeFileSync(file, id);
    return id;
  }
}

const worker = new SpooledWorker(client, {
  queueName: "emails",
  workerId: process.env.SPOOLED_WORKER_ID ?? stableWorkerId(),
});
```

A container loses that file on redeploy: generate the id once the same way and set it per replica as
`SPOOLED_WORKER_ID` in your deployment config instead.

## Job Context

The `process` handler receives a context object:

```typescript
interface JobContext {
  jobId: string; // Unique job ID
  queueName: string; // Queue name
  payload: any; // Job payload (your data)
  retryCount: number; // Current retry attempt (0-indexed)
  maxRetries: number; // Max retries configured

  signal: AbortSignal; // Aborted on job timeout, shutdown timeout or a lost lease (not when a job is cancelled on the server)

  // Local debug logging only: progress is NOT sent to the server or shown in the dashboard
  progress: (percent: number, message?: string) => Promise<void>;
  log: (
    level: "debug" | "info" | "warn" | "error",
    message: string,
    meta?: any,
  ) => void;
}
```

### Example Handler

```typescript
worker.process(async (ctx) => {
  ctx.log("info", `Starting job ${ctx.jobId}`);

  // Check retry count
  if (ctx.retryCount > 0) {
    ctx.log("warn", `Retry attempt ${ctx.retryCount}/${ctx.maxRetries}`);
  }

  // Process with abort awareness
  for (let i = 0; i < 100; i++) {
    if (ctx.signal.aborted) {
      throw new Error("Job was cancelled");
    }

    await doStep(i, ctx.payload);
    await ctx.progress(i + 1, `Step ${i + 1}/100`);
  }

  return { processedSteps: 100 };
});
```

## Event Handlers

Workers emit events throughout their lifecycle:

```typescript
// Worker lifecycle
worker.on("started", ({ workerId, queueName }) => {
  console.log(`Worker ${workerId} started on ${queueName}`);
});

worker.on("stopped", ({ workerId, reason }) => {
  console.log(`Worker stopped: ${reason}`);
});

worker.on("error", ({ error }) => {
  console.error("Worker error:", error);
});

// Job lifecycle
worker.on("job:claimed", ({ jobId, queueName }) => {
  console.log(`Claimed job ${jobId}`);
});

worker.on("job:started", ({ jobId, queueName }) => {
  console.log(`Started processing ${jobId}`);
});

worker.on("job:completed", ({ jobId, queueName, result }) => {
  console.log(`Completed ${jobId}:`, result);
});

worker.on("job:failed", ({ jobId, queueName, error, willRetry }) => {
  console.error(`Failed ${jobId}: ${error}`);
  if (willRetry) {
    console.log("Will retry");
  }
});

worker.on("job:timeout", ({ jobId, queueName }) => {
  console.warn(`Job ${jobId} ran longer than its timeoutSeconds`);
});

// This worker no longer holds the job, see Lost Leases
worker.on("job:lease_lost", ({ jobId, operation, error }) => {
  console.warn(`Lost job ${jobId} (${operation}): ${error.message}`);
});
```

Listen for `error`: it reports failed claims and results that could not be delivered. Without a
listener the SDK prints them as a Node.js process warning (`SpooledWorkerWarning`), each at most once a
minute.

An error thrown by a listener, or the rejection of an async one, does not reach the worker or the
process; it goes to the client's `debug` log.

### Removing Event Handlers

```typescript
const unsubscribe = worker.on("job:completed", handler);

// Later...
unsubscribe();

// Or explicitly
worker.off("job:completed", handler);
```

## Starting

`start()` registers the worker. While the server cannot be reached it is retried with the client's
`retry` settings (three retries, about 7 seconds, by default); then `start()` rejects and an `error`
event follows. You can call it again, also after `stop()`. When your plan allows no more workers it rejects
at once, with a `RateLimitError` whose `isQuota` is true.

With `autoStart: true` nobody can call it again, so the worker keeps trying until the server is there,
with an `error` event for each failure, a worker limit of the plan included. It gives up only when the
server refuses it for good, for example because of an invalid API key; the state is then `error`.

When the server has no record of a running worker any more, the worker registers again under the same
id.

## Graceful Shutdown

Proper shutdown ensures in-progress jobs complete:

```typescript
import { SpooledWorker } from "@spooled/sdk";

const worker = new SpooledWorker(client, {
  queueName: "emails",
  shutdownTimeout: 30000, // Wait up to 30 seconds
});

// Handle shutdown signals
process.on("SIGTERM", async () => {
  console.log("Received SIGTERM, shutting down...");
  await worker.stop();
  process.exit(0);
});

process.on("SIGINT", async () => {
  console.log("Received SIGINT, shutting down...");
  await worker.stop();
  process.exit(0);
});

await worker.start();
```

### Shutdown Behavior

`stop()` drains the worker:

1. The worker stops polling for new jobs. Jobs that are claimed but whose
   handler has not begun, such as those of a claim already on the wire, are given
   back (`release`): another worker gets them at once and no retry is counted.
   With a server before API 0.1.134 they run like the others.
2. Running handlers are left alone for up to `shutdownTimeout`. Their
   `ctx.signal` is **not** aborted merely because a stop was requested.
3. A handler that returns is completed, and one that throws is failed, even
   though the stop was requested meanwhile. A finished handler is never dropped.
4. Handlers still running when `shutdownTimeout` ends are aborted
   (`ctx.signal.reason` is "Worker shutdown timeout") and their jobs are failed
   with "Worker shutdown timeout". A result they produce later is discarded.
5. The worker heartbeat and each job's lease heartbeat keep running during the
   drain, so neither the worker nor a lease expires while handlers finish.
6. Acks already in flight are awaited, then the worker deregisters last.

A server that does not answer cannot hold `stop()` up: it returns after `shutdownTimeout` and at most
5 seconds more, and nothing of the worker keeps the process alive after that. A handler that ignores
its signal can still do so itself.

A running handler cannot be stopped from outside. One that ignores `ctx.signal` keeps running after
its job was failed or given up and its slot was freed, so for that time more than `concurrency`
handlers can run. Watch the signal, or pass it on to what the handler waits for.

`stop()` may be called more than once, for example by a SIGTERM and a SIGINT handler: every call waits
for the same drain. Called during `start()`, it ends the start, and `start()` resolves without having
started the worker.

## Job Timeouts

If a job has `timeoutSeconds` (the default is 300 on the server), the worker
aborts the handler after that long: `ctx.signal` is aborted with the reason
"Job timeout exceeded", the worker emits `job:timeout`, and the job is failed
with "Job timeout exceeded" (retried or dead-lettered per its `maxRetries`). The
lease is no longer extended and the concurrency slot is freed, even if the
handler ignores the signal and never returns; a result it produces later is
discarded.

```typescript
worker.on("job:timeout", ({ jobId, queueName }) => {
  console.warn(`Job ${jobId} on ${queueName} timed out`);
});
```

## Delivery of Results

A finished job is reported until the server answers or the job's lease has ended. If the server is away
for a moment, the result waits in the worker and the lease is renewed as soon as possible; the circuit
breaker does not hold these requests back. If the answer to a report gets lost, the repeated request
tells the worker so, and the job counts as completed (or failed) once.

A report or renewal without an answer is sent again when half of the lease that is left has passed, at
least 5 seconds. The first request stays open beside the second, because the server may only be slow: it
ends with the lease, or after the client's `timeout` (30 seconds by default). A result that takes longer than
that to upload needs a larger `timeout`; the lease is renewed meanwhile.

A result that cannot be delivered at all fails the job, with the reason as its error: a value that has no
JSON form (a `BigInt`, a cycle), or one the server refuses, for example because it is too large. A 500 may
pass, so it counts as a refusal only when the server has answered with it for almost 30 seconds.

If the server stays away until the lease has ended, the worker emits `error` (or `job:lease_lost`, when the
handler is still running) and the job runs again, so keep handlers idempotent.

The error text sent with a failure is always made acceptable to the API: an empty
message becomes "Job failed" and a message over 4096 bytes is cut and marked with
`... [truncated]`.

## Lost Leases

A worker holds a job for `leaseDuration` seconds and renews that lease while the handler runs. It loses
the job when no renewal gets through in that time: the process was blocked or suspended, or the network
was gone. The server then gives the job to another worker.

As soon as the worker knows, from an answer of the server or because the lease has run out by its own
clock, it aborts `ctx.signal`, emits `job:lease_lost`, gives the slot to the next job and reports nothing
for this one. A handler that ignores the signal runs on beside the new one, so for that time more than
`concurrency` handlers can be running. The same holds after a job timeout. Pass `ctx.signal` on to
whatever the handler waits for.

A handler that blocks the event loop also blocks the renewal. Move long computations to a worker thread,
or set a longer `leaseDuration`.

## Abort-Aware Processing

Jobs receive an `AbortSignal` that the worker aborts itself. There is no server push: cancelling
a job with `DELETE /jobs/{id}` only works on pending or scheduled jobs and does not abort a handler
that is already running. The signal is aborted when
the job exceeds its `timeoutSeconds`, when its lease is lost and when a stop outlives
`shutdownTimeout` (see above), not when a stop is merely requested:

```typescript
worker.process(async (ctx) => {
  // Check at key points
  if (ctx.signal.aborted) {
    throw new Error("Job aborted");
  }

  // Use with fetch
  const response = await fetch("https://api.example.com", {
    signal: ctx.signal,
  });

  // Use with async iteration
  for await (const item of loadItems()) {
    if (ctx.signal.aborted) {
      break;
    }
    await processItem(item);
  }
});
```

### AbortController Example

```typescript
worker.process(async (ctx) => {
  // Create child abort controller
  const childController = new AbortController();

  // Propagate parent abort
  ctx.signal.addEventListener("abort", () => {
    childController.abort();
  });

  await longRunningOperation({
    signal: childController.signal,
  });
});
```

## Error Handling

### Throwing Errors

Throwing an error marks the job as failed:

```typescript
worker.process<{ userId: string; template: string }>(async (ctx) => {
  const user = await db.users.find(ctx.payload.userId);

  if (!user) {
    throw new Error(`User not found: ${ctx.payload.userId}`);
  }

  await sendEmail(user.email, ctx.payload.template);
});
```

### Errors That Should Not Be Retried

Every failed job is retried until `maxRetries` is used up: the API has no way to fail a job for good on
its first error, and the worker does not look at properties such as `retryable` on the error. If an
attempt cannot succeed the next time, choose one of these:

- Return a result that says so. The job is completed and does not run again:

  ```typescript
  worker.process(async (ctx) => {
    if (!isValidPayload(ctx.payload)) {
      return { rejected: "Invalid payload format" };
    }
    // ...
  });
  ```

- Create jobs that must never run twice with `maxRetries: 0`. Their first failure puts them in the
  dead-letter queue.
- Process the queue over gRPC, where `Fail` takes `retry: false` (see [grpc.md](./grpc.md)).

## Worker State

Check worker status programmatically:

```typescript
console.log("State:", worker.getState());
// 'idle' | 'starting' | 'running' | 'stopping' | 'stopped' | 'error'

console.log("Worker ID:", worker.getWorkerId());
// null before start, string after

console.log("Active jobs:", worker.getActiveJobCount());
// Number of jobs currently being processed
```

## Multiple Workers

Run multiple workers for different queues:

```typescript
import { SpooledWorker } from "@spooled/sdk";

const emailWorker = new SpooledWorker(client, {
  queueName: "emails",
  concurrency: 10,
});

const reportWorker = new SpooledWorker(client, {
  queueName: "reports",
  concurrency: 2, // Reports are CPU-intensive
});

emailWorker.process(async (ctx) => sendEmail(ctx.payload));
reportWorker.process(async (ctx) => generateReport(ctx.payload));

await Promise.all([emailWorker.start(), reportWorker.start()]);

// Graceful shutdown for all
process.on("SIGTERM", async () => {
  await Promise.all([emailWorker.stop(), reportWorker.stop()]);
});
```

## Concurrency Patterns

### CPU-Bound Work

For CPU-intensive tasks, limit concurrency:

```typescript
import { SpooledWorker } from "@spooled/sdk";

const worker = new SpooledWorker(client, {
  queueName: "image-processing",
  concurrency: 2, // Match CPU cores - 2
});
```

### I/O-Bound Work

For I/O-heavy tasks (HTTP, database), increase concurrency:

```typescript
import { SpooledWorker } from "@spooled/sdk";

const worker = new SpooledWorker(client, {
  queueName: "api-calls",
  concurrency: 50, // Many parallel I/O operations
});
```

### Dynamic Concurrency

Adjust based on system load:

```typescript
import { SpooledWorker } from "@spooled/sdk";
import os from "os";

const cpuCount = os.cpus().length;
const loadAvg = os.loadavg()[0]; // 1-minute load average

const worker = new SpooledWorker(client, {
  queueName: "mixed-workload",
  concurrency: Math.max(1, Math.floor(cpuCount - loadAvg)),
});
```

## Logging Best Practices

```typescript
worker.process(async (ctx) => {
  const startTime = Date.now();

  try {
    ctx.log("info", "Starting job", { payload: ctx.payload });

    const result = await processJob(ctx.payload);

    ctx.log("info", "Job completed", {
      duration: Date.now() - startTime,
      result,
    });

    return result;
  } catch (error) {
    ctx.log("error", "Job failed", {
      duration: Date.now() - startTime,
      error: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    throw error;
  }
});
```
