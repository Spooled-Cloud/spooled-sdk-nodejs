# gRPC Guide

Spooled provides a high-performance gRPC API for scenarios requiring maximum throughput and streaming capabilities.

## Performance

The gRPC API is **~28x faster** than the HTTP API when Redis caching is enabled:

- **HTTP API**: ~1400ms per request (first) → ~100ms (cached)
- **gRPC API**: ~50ms per request (cached)
- **Throughput**: Suitable for 1000+ jobs/second per worker

Performance optimizations:

- ✅ **Redis API key caching** eliminates bcrypt verification on cache hits
- ✅ **Batch operations** reduce round trips
- ✅ **Connection pooling** reuses HTTP/2 streams
- ✅ **Binary serialization** with Protobuf

## Plan Limits

All gRPC operations automatically enforce tier-based limits:

- ✅ **Enqueue operations** check daily and active job limits
- ✅ **Worker registration** enforces worker limits
- ✅ **Batch operations** validate all jobs in the batch

When a limit is exceeded, the server answers with gRPC status `RESOURCE_EXHAUSTED`. The SDK client
turns that into a `RateLimitError`, the same class REST uses for a 429. A plan cap carries
`code: "QUOTA_EXCEEDED"` and `isQuota: true` (it is never retried); per-second rate limiting keeps
`code: "RATE_LIMIT_EXCEEDED"`:

```typescript
import { RateLimitError } from "@spooled/sdk";

try {
  await grpcClient.queue.enqueue({
    queueName: "emails",
    payload: { to: "user@example.com" },
  });
} catch (error) {
  if (error instanceof RateLimitError && error.isQuota) {
    // error.code === "QUOTA_EXCEEDED"
    console.log("Plan limit exceeded:", error.message);
    // Example: "active jobs limit reached (10/10). Upgrade to starter for higher limits."
  }
}
```

## When to Use gRPC

| Use Case                   | Recommended API |
| -------------------------- | --------------- |
| Web/mobile apps            | REST            |
| Dashboard/admin interfaces | REST            |
| High-throughput workers    | **gRPC**        |
| Streaming job delivery     | **gRPC**        |
| Low-latency operations     | **gRPC**        |
| Batch processing           | **gRPC**        |

## SDK gRPC Client (recommended)

`@spooled/sdk` ships a typed gRPC client, `SpooledGrpcClient`, that loads the bundled proto, converts
`payload` and `result` to and from `google.protobuf.Struct`, applies `timeout` as the deadline of every
unary call and maps the status codes of unary calls to the SDK's error classes. `client.grpc` on a
`SpooledClient` is the same client with the key, address and timeout of that one.

```typescript
import { hostname } from "node:os";
import { SpooledGrpcClient } from "@spooled/sdk";

const grpcClient = new SpooledGrpcClient({
  address: "grpc.spooled.cloud:443",
  apiKey: process.env.SPOOLED_API_KEY!,
  timeout: 30_000, // per unary call; without it a call has no deadline
});

// No workerId: the server generates one and returns it. A stable workerId
// (proto field 7) makes a restart update the same worker instead of adding one
// that counts against the plan's worker limit, but ids are global across all
// accounts (another account's id is ALREADY_EXISTS / 409), so it must be unique
// to you: see "Stable Worker IDs" in workers.md.
const { workerId } = await grpcClient.workers.register({
  queueName: "emails",
  hostname: hostname(),
});

await grpcClient.queue.enqueue({
  queueName: "emails",
  payload: { to: "user@example.com" },
});

const { jobs } = await grpcClient.queue.dequeue({
  queueName: "emails",
  workerId,
  batchSize: 10,
  leaseDurationSecs: 300,
});

for (const job of jobs) {
  const leaseId = job.leaseId as string; // required on complete/fail/renewLease
  try {
    await grpcClient.queue.complete({
      jobId: job.id,
      workerId,
      leaseId,
      result: { sent: true },
    });
  } catch (error) {
    await grpcClient.queue.fail({
      jobId: job.id,
      workerId,
      leaseId,
      error: String(error),
      // retry defaults to true: retried until maxRetries run out.
      // retry: false dead-letters the job now.
    });
  }
}
```

### Settlement Rules

- **`leaseId` is required** on `Complete`, `Fail` and `RenewLease`: a call without it fails with
  `INVALID_ARGUMENT` (`ValidationError`), and a stale lease with `FAILED_PRECONDITION`.
- **`Fail.retry` is `optional bool` (field 4).** Omitted or `true`: the job is retried until its
  `maxRetries` run out, the same as REST. `false`: the job goes to the dead-letter queue now. The SDK
  sends `retry: true` when you do not set it, because servers before API 0.1.118 declared a plain
  `bool` and read an absent field as `false`. Calling the service yourself, set `retry` explicitly
  and use the current `proto/spooled.proto`: it declares the field `optional`, so every protobuf
  library puts an explicit `false` on the wire.
- **Omitted lease = 300 s.** `leaseDurationSecs` 0 or omitted uses the server default (300 s on
  Spooled Cloud); otherwise 5-3600 s. `renewLease()` without `extensionSecs` keeps the length of the
  current lease; older servers make it 300 s, so pass it if yours is longer.

### Payload and Result Are `google.protobuf.Struct`

Over gRPC `payload` and `result` are `google.protobuf.Struct` messages, which limits them compared
with REST (a limitation of the server):

- **Only a JSON object travels.** A job whose payload is an array, string, number, boolean or `null`
  (possible over REST) arrives over gRPC as an empty object, and the SDK's `enqueue` types only
  accept an object.
- **Numbers are doubles.** Integers at or above 2^53 lose precision over gRPC (REST keeps them):
  send such ids as strings. A `BigInt` is sent as its digits.
- **Values are written as in JSON,** the same as over REST: a `Date` as its ISO string, an object with
  `toJSON()` as what that returns, and `undefined` is left out.

`scheduledAt` takes a `Date`, an ISO 8601 string or a `{ seconds, nanos }` timestamp.

Use REST (`client.jobs.*`) for jobs that need non-object payloads or exact large integers.

### Queue Stats

`queue.getQueueStats()` returns its int64 counters (`pending`, `processing`, `total`, ...) as numbers. A
counter above `Number.MAX_SAFE_INTEGER` would stay a decimal string, which is why the type is
`number | string`.

### Streams

`queue.streamJobs()` gives you one job after the other: the server sends the next one when the job
before it is settled.

```typescript
const controller = new AbortController();
const stream = grpcClient.queue.streamJobs(
  { queueName: "emails", workerId },
  { signal: controller.signal },
);
process.once("SIGTERM", () => controller.abort());

for await (const job of stream) {
  // handle the job, then complete or fail it with job.leaseId
}
// The loop ends here after abort(); no CANCELLED error is thrown.
```

- **Leaving the loop cancels the call,** with `break`, `return` or an exception. Leave it before you
  settle the job: as soon as that is done the server leases the next one to an open stream, and that job
  then waits for its lease to end. Another loop over the same stream makes a new call, so you can take a few
  jobs and come back.
- Read a stream with one loop at a time. Two loops over the same stream both get every job.
- `stream.cancel()`, the `signal` option and `grpcClient.close()` end the loop normally: nothing is thrown
  and `onError` is not called. A `CANCELLED` status the client did not ask for is still thrown.
- **A stream that fails throws the error of `@grpc/grpc-js`,** not a class of the SDK: `error.code` is the
  number of the gRPC status, for example `status.UNAVAILABLE` (14) when the connection dropped. Open a
  new stream then; the client reconnects by itself.
- `onConnected` is called when the server has accepted the stream, `onError` when it fails, also while no
  loop is reading it, and `onEnd` when it has ended.

`queue.processJobs()` is a stream in both directions: `send()` requests, read the answers from
`receive()`. Leaving a `receive()` loop keeps this stream open, and a later `receive()` goes on with the
next answer; end it with `end()` or `cancel()`.

### Forward Compatibility

A `Job.status` enum value newer than the SDK's proto arrives as its number in a string (for example
`"42"`), never as an error. Handle a `default` case when you switch over it.

## Prerequisites

The rest of this guide calls `@grpc/grpc-js` directly, for languages or setups that cannot use the
SDK client.

```bash
npm install @grpc/grpc-js @grpc/proto-loader
```

The proto file is included in the SDK package at `node_modules/@spooled/sdk/proto/spooled.proto`.

## Basic Setup

```typescript
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";
import { join } from "path";

// Load the proto file
const PROTO_PATH = join(
  require.resolve("@spooled/sdk"),
  "../../proto/spooled.proto",
);

const packageDefinition = protoLoader.loadSync(PROTO_PATH, {
  keepCase: false,
  longs: String,
  enums: String,
  defaults: true,
  oneofs: true,
});

const spooled = (grpc.loadPackageDefinition(packageDefinition) as any).spooled
  .v1;

// Create clients
// For Spooled Cloud:
const GRPC_ADDRESS = "grpc.spooled.cloud:443";
// For self-hosted: 'your-server.com:443' or 'localhost:50051'

const queueClient = new spooled.QueueService(
  GRPC_ADDRESS,
  grpc.credentials.createSsl(),
);

const workerClient = new spooled.WorkerService(
  GRPC_ADDRESS,
  grpc.credentials.createSsl(),
);

// For local development without TLS:
// const localClient = new spooled.QueueService(
//   'localhost:50051',
//   grpc.credentials.createInsecure()
// );

// Create metadata with API key
function createMetadata(apiKey: string): grpc.Metadata {
  const metadata = new grpc.Metadata();
  metadata.add("x-api-key", apiKey);
  return metadata;
}

const metadata = createMetadata("sp_live_your_api_key");

// payload/result are google.protobuf.Struct messages. proto-loader does not
// convert plain objects, so encode and decode them yourself (or use
// SpooledGrpcClient, which does this for you).
function toValue(v: unknown): any {
  if (v === null || v === undefined) return { nullValue: 0 };
  if (Array.isArray(v)) return { listValue: { values: v.map(toValue) } };
  switch (typeof v) {
    case "number":
      return { numberValue: v };
    case "string":
      return { stringValue: v };
    case "boolean":
      return { boolValue: v };
    default:
      return { structValue: toStruct(v as Record<string, unknown>) };
  }
}
function toStruct(obj: Record<string, unknown>): any {
  return {
    fields: Object.fromEntries(
      Object.entries(obj).map(([k, v]) => [k, toValue(v)]),
    ),
  };
}
function fromValue(v: any): unknown {
  if (v.structValue) return fromStruct(v.structValue);
  if (v.listValue) return (v.listValue.values ?? []).map(fromValue);
  if ("stringValue" in v) return v.stringValue;
  if ("numberValue" in v) return v.numberValue;
  if ("boolValue" in v) return v.boolValue;
  return null;
}
function fromStruct(s: any): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(s?.fields ?? {}).map(([k, v]) => [k, fromValue(v)]),
  );
}
```

## Enqueue Jobs

```typescript
// Single job
queueClient.Enqueue(
  {
    queueName: "emails",
    payload: toStruct({ to: "user@example.com", subject: "Hello" }),
    priority: 5,
    maxRetries: 3,
  },
  metadata,
  (error: any, response: any) => {
    if (error) {
      console.error("Enqueue failed:", error);
      return;
    }
    console.log("Job ID:", response.jobId);
    console.log("Created:", response.created);
  },
);
```

### Promise Wrapper

```typescript
function enqueue(request: any): Promise<any> {
  return new Promise((resolve, reject) => {
    queueClient.Enqueue(request, metadata, (error: any, response: any) => {
      if (error) reject(error);
      else resolve(response);
    });
  });
}

// Usage
const result = await enqueue({
  queueName: "emails",
  payload: toStruct({ to: "user@example.com" }),
});
```

## Dequeue Jobs (Batch)

```typescript
queueClient.Dequeue(
  {
    queueName: "emails",
    workerId: "worker-1",
    batchSize: 10,
    leaseDurationSecs: 300,
  },
  metadata,
  (error: any, response: any) => {
    if (error) {
      console.error("Dequeue failed:", error);
      return;
    }

    for (const job of response.jobs) {
      console.log(`Job ${job.id}:`, fromStruct(job.payload));
      processJob(job);
    }
  },
);
```

## Streaming Jobs (Server-Side Streaming)

The most powerful feature: receive jobs as a continuous stream.

```typescript
const stream = queueClient.StreamJobs(
  {
    queueName: "emails",
    workerId: "worker-1",
    leaseDurationSecs: 300,
  },
  metadata,
);

stream.on("data", (job: any) => {
  console.log(`Received job: ${job.id}`);
  const payload = fromStruct(job.payload);

  processJob(job.id, payload)
    .then((result: any) => completeJob(job.id, "worker-1", job.leaseId, result))
    .catch((error: any) =>
      failJob(job.id, "worker-1", job.leaseId, error.message),
    );
});

stream.on("error", (error: any) => {
  console.error("Stream error:", error);
});

stream.on("end", () => {
  console.log("Stream ended");
});

// Cancel stream when done
// stream.cancel();
```

**`StreamJobs` delivers one job at a time per stream.** The server sends the next job only after
the previous one on that stream is completed, failed, released, or its lease has run out, so settle
every job with `Complete` or `Fail`. To process several jobs at once, open one stream per job slot
(at most 100 open streams per organization per server). A lease is whatever you send in
`leaseDurationSecs` (5-3600 s); when it is omitted or `0` the server's default applies (300 s on
Spooled Cloud). A job that may run longer than its lease must be renewed with `RenewLease`
(`jobId`, `workerId`, `leaseId`, `extensionSecs`) before it expires.

## Bidirectional Streaming (ProcessJobs)

Full duplex streaming on `QueueService.ProcessJobs`. Each request is one of `dequeue`, `complete`,
`fail` or `renewLease`; each response one of `job`, `complete`, `fail`, `renewLease` or `error`:

```typescript
const call = queueClient.ProcessJobs(metadata);

// Handle incoming jobs from server
call.on("data", (response: any) => {
  if (response.job) {
    console.log(`Received job: ${response.job.id}`);

    processJobAsync(response.job)
      .then((result: any) => {
        // Send completion back to server
        call.write({
          complete: {
            jobId: response.job.id,
            workerId: "worker-1",
            leaseId: response.job.leaseId, // required by the server
            result: toStruct(result),
          },
        });
      })
      .catch((error: any) => {
        // Send failure back to server
        call.write({
          fail: {
            jobId: response.job.id,
            workerId: "worker-1",
            leaseId: response.job.leaseId, // required by the server
            error: error.message,
            retry: true, // false dead-letters the job now
          },
        });
      });
  }

  if (response.error) {
    console.error("Stream request failed:", response.error.message);
  }
});

// Ask for jobs (repeat after settling them)
call.write({
  dequeue: {
    queueName: "emails",
    workerId: "worker-1",
    leaseDurationSecs: 300,
    batchSize: 10,
  },
});

// Worker heartbeats are a separate unary call: WorkerService.Heartbeat.

// Handle stream events
call.on("error", (error: any) => {
  console.error("Stream error:", error);
});

call.on("end", () => {
  console.log("Stream ended");
});
```

## Complete and Fail Jobs

```typescript
function completeJob(
  jobId: string,
  workerId: string,
  leaseId: string,
  result?: any,
): Promise<void> {
  return new Promise((resolve, reject) => {
    queueClient.Complete(
      {
        jobId,
        workerId,
        leaseId, // required by the server
        result: result ? toStruct(result) : undefined,
      },
      metadata,
      (error: any, response: any) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

function failJob(
  jobId: string,
  workerId: string,
  leaseId: string,
  errorMessage: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    queueClient.Fail(
      {
        jobId,
        workerId,
        leaseId, // required by the server
        error: errorMessage,
        // optional bool: true (or omitted, on API 0.1.118+) retries until
        // maxRetries run out; false dead-letters the job now.
        retry: true,
      },
      metadata,
      (error: any, response: any) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}
```

## Renew Lease

Keep jobs alive during long processing. Preserve the dequeued job's `leaseId` and send it with every renew/complete/fail operation; a stale token is rejected with gRPC `FAILED_PRECONDITION`.

```typescript
function renewLease(
  jobId: string,
  workerId: string,
  leaseId: string,
  durationSecs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    queueClient.RenewLease(
      {
        jobId,
        workerId,
        leaseId, // required by the server
        extensionSecs: durationSecs,
      },
      metadata,
      (error: any, response: any) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

// Usage: Renew lease every 30 seconds during processing
async function processWithLeaseRenewal(job: any) {
  const renewalInterval = setInterval(() => {
    renewLease(job.id, workerId, job.leaseId, 60).catch(console.error);
  }, 30000);

  try {
    await longRunningProcess(job);
    await completeJob(job.id, workerId, job.leaseId);
  } finally {
    clearInterval(renewalInterval);
  }
}
```

## Queue Statistics

```typescript
queueClient.GetQueueStats(
  { queueName: "emails" },
  metadata,
  (error: any, response: any) => {
    if (error) {
      console.error("GetQueueStats failed:", error);
      return;
    }

    console.log("Queue:", response.queueName);
    console.log("Pending:", response.pending);
    console.log("Processing:", response.processing);
    console.log("Completed:", response.completed);
    console.log("Failed:", response.failed);
  },
);
```

## Error Handling

gRPC errors have status codes:

```typescript
import { status } from "@grpc/grpc-js";

stream.on("error", (error: any) => {
  switch (error.code) {
    case status.UNAUTHENTICATED:
      console.error("Invalid API key");
      break;
    case status.PERMISSION_DENIED:
      console.error("Access denied");
      break;
    case status.UNAVAILABLE:
      console.error("Service unavailable, retrying...");
      reconnect();
      break;
    case status.DEADLINE_EXCEEDED:
      console.error("Request timed out");
      break;
    default:
      console.error("gRPC error:", error.message);
  }
});
```

## Connection Management

### Keepalive Settings

```typescript
const channelOptions = {
  "grpc.keepalive_time_ms": 30000, // Send keepalive every 30s
  "grpc.keepalive_timeout_ms": 10000, // Wait 10s for keepalive ack
  "grpc.keepalive_permit_without_calls": 1, // Allow keepalive without active calls
  "grpc.http2.min_time_between_pings_ms": 10000,
};

const queueClient = new spooled.QueueService(
  "grpc.spooled.cloud:443",
  grpc.credentials.createSsl(),
  channelOptions,
);
```

### Reconnecting

A `@grpc/grpc-js` client reconnects by itself, with a growing delay. Make one and keep it: a unary call
during an outage fails with `UNAVAILABLE` and can be repeated on the same client, and a stream has to be
opened again. To wait until the server is there:

```typescript
queueClient.waitForReady(Date.now() + 5000, (error?: Error) => {
  if (error) console.error("gRPC server not reachable:", error.message);
  else console.log("Connected to gRPC server");
});
```

## Full Streaming Worker Example

This example uses `toStruct` and `fromStruct` from [Basic Setup](#basic-setup). The worker id has to be
the same in every call: the server refuses to settle or renew a job for a worker that does not hold it.

```typescript
import * as grpc from "@grpc/grpc-js";
import * as protoLoader from "@grpc/proto-loader";

// Unique per process, and the same in all calls below
const workerId = `emails-${process.pid}`;

async function main() {
  // Load proto
  const protoPath = "node_modules/@spooled/sdk/proto/spooled.proto";
  const packageDefinition = protoLoader.loadSync(protoPath, {
    keepCase: false,
    longs: String,
    enums: String,
    defaults: true,
    oneofs: true,
  });

  const spooled = (grpc.loadPackageDefinition(packageDefinition) as any).spooled
    .v1;

  // Create client
  const client = new spooled.QueueService(
    "grpc.spooled.cloud:443",
    grpc.credentials.createSsl(),
  );

  const metadata = new grpc.Metadata();
  metadata.add("x-api-key", process.env.SPOOLED_API_KEY!);

  // Start streaming
  const stream = client.StreamJobs(
    {
      queueName: "emails",
      workerId,
      leaseDurationSecs: 300,
    },
    metadata,
  );

  const activeJobs = new Map<string, NodeJS.Timeout>();

  stream.on("data", async (job: any) => {
    console.log(`Received job: ${job.id}`);

    // Start lease renewal
    const renewalTimer = setInterval(() => {
      client.RenewLease(
        {
          jobId: job.id,
          workerId,
          leaseId: job.leaseId,
          extensionSecs: 300,
        },
        metadata,
        (error: any) => {
          if (error) console.error(`Renewal failed for ${job.id}:`, error);
        },
      );
    }, 60000);
    activeJobs.set(job.id, renewalTimer);

    try {
      const payload = fromStruct(job.payload);
      const result = await processEmail(payload);

      client.Complete(
        {
          jobId: job.id,
          workerId,
          leaseId: job.leaseId, // required by the server
          result: toStruct(result),
        },
        metadata,
        (err: any) => {
          if (err) console.error(`Complete failed for ${job.id}:`, err);
          else console.log(`Completed: ${job.id}`);
        },
      );
    } catch (error: any) {
      client.Fail(
        {
          jobId: job.id,
          workerId,
          leaseId: job.leaseId, // required by the server
          error: error.message,
          retry: true, // false would dead-letter the job now
        },
        metadata,
        (err: any) => {
          if (err) console.error(`Fail failed for ${job.id}:`, err);
          else console.log(`Failed: ${job.id}`);
        },
      );
    } finally {
      clearInterval(activeJobs.get(job.id));
      activeJobs.delete(job.id);
      closeWhenIdle();
    }
  });

  stream.on("error", (error: any) => {
    if (stopping) return; // CANCELLED, from our own stream.cancel()
    console.error("Stream error:", error);
    process.exit(1);
  });

  // Graceful shutdown: take no new job, finish the running one
  let stopping = false;
  const closeWhenIdle = () => {
    if (stopping && activeJobs.size === 0) client.close();
  };
  process.on("SIGTERM", () => {
    console.log("Shutting down...");
    stopping = true;
    stream.cancel();
    closeWhenIdle();
  });
}

async function processEmail(payload: any) {
  // Your email sending logic
  console.log("Sending email to:", payload.to);
  await new Promise((r) => setTimeout(r, 1000)); // Simulate work
  return { sent: true };
}

main().catch(console.error);
```

## Self-Hosted gRPC

For self-hosted deployments, point the SDK to your server. TLS is on unless the address is localhost; a
server that speaks plain HTTP/2 on another host needs `grpcUseTls: false` (`useTls` on
`SpooledGrpcClient`):

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: process.env.SPOOLED_API_KEY!,
  baseUrl: "http://spooled.internal:8080",
  grpcAddress: "spooled.internal:50051",
  grpcUseTls: false, // the API key crosses the network unencrypted
});
```

`SpooledGrpcClient` also takes `credentials` (a certificate authority of your own, for example) and
`channelOptions` of `@grpc/grpc-js`. With `@grpc/grpc-js` directly:

```typescript
// Self-hosted with TLS
const client = new spooled.QueueService(
  "grpc.your-company.com:443",
  grpc.credentials.createSsl(),
);

// Self-hosted without TLS (development only)
const devClient = new spooled.QueueService(
  "localhost:50051",
  grpc.credentials.createInsecure(),
);

// With custom root certificate
const fs = require("fs");
const rootCert = fs.readFileSync("/path/to/ca.pem");
const credentials = grpc.credentials.createSsl(rootCert);
const customTlsClient = new spooled.QueueService(
  "grpc.your-company.com:443",
  credentials,
);
```

### Environment-Based Configuration

```typescript
const grpcAddress =
  process.env.SPOOLED_GRPC_ADDRESS || "grpc.spooled.cloud:443";
const useTls = !grpcAddress.startsWith("localhost");

const client = new spooled.QueueService(
  grpcAddress,
  useTls ? grpc.credentials.createSsl() : grpc.credentials.createInsecure(),
);
```

### gRPC TLS with Cloudflare Tunnel

Cloudflare Tunnel **requires HTTPS** for HTTP/2 connections (which gRPC uses). You cannot use plaintext HTTP for gRPC through Cloudflare Tunnel.

#### Required Configuration

1. **Enable TLS on the backend** (default in `docker-compose.prod.yml`):

   ```yaml
   environment:
     GRPC_TLS_ENABLED: "true"
   ```

2. **Configure Cloudflare Tunnel**:
   - Service Type: `HTTPS`
   - URL: `backend:50051`
   - HTTP2 connection: `ON`
   - No TLS Verify: `ON` (required for self-signed certs)

3. **Connect with TLS from SDK**:
   ```typescript
   const client = new spooled.QueueService(
     "grpc.your-domain.com:443",
     grpc.credentials.createSsl(),
   );
   ```

Production Compose generates a private self-signed origin certificate into a Docker volume (`grpc_tls`) and renews it automatically. Historical `./certs/` PEMs in Git/images must not be reused. Cloudflare Tunnel "No TLS Verify" remains appropriate for that private origin cert.

### Disabling gRPC TLS

For local development or when TLS terminates at a load balancer:

```bash
# Backend
GRPC_TLS_ENABLED=false cargo run

# Or in docker-compose:
environment:
  GRPC_TLS_ENABLED: "false"
```

Then connect without TLS:

```typescript
const client = new spooled.QueueService(
  "localhost:50051",
  grpc.credentials.createInsecure(),
);
```

## Proto File Reference

The full proto file is available at:

- SDK: `node_modules/@spooled/sdk/proto/spooled.proto`
- GitHub: [spooled-backend/proto/spooled.proto](https://github.com/Spooled-Cloud/spooled-backend/blob/main/proto/spooled.proto)

Key services:

- `QueueService`: Enqueue, Dequeue, Complete, Fail, RenewLease, GetJob, GetQueueStats,
  StreamJobs (server streaming), ProcessJobs (bidirectional streaming)
- `WorkerService`: Register, Heartbeat, Deregister

The SDK's copy is the backend's `proto/spooled.proto` unchanged (`FailRequest.retry` and
`RegisterWorkerRequest.worker_id` are `optional`, so they carry field presence).
