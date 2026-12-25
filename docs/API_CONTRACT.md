# Spooled Cloud API Contract

This document describes the API endpoints and request/response shapes that the SDK implements.
Source of truth: `spooled-backend/src/api/mod.rs` (routes) and `spooled-backend/src/models/*.rs` (types).

## Base URLs

| Service   | Spooled Cloud               | Self-Hosted Example        |
| --------- | --------------------------- | -------------------------- |
| REST API  | `https://api.spooled.cloud` | `https://your-server.com`  |
| WebSocket | `wss://api.spooled.cloud`   | `wss://your-server.com`    |
| gRPC      | `grpc.spooled.cloud:443`    | `grpc.your-server.com:443` |

For self-hosted deployments, configure the SDK with your custom endpoints:

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: "sp_live_...",
  baseUrl: "https://your-server.com", // REST API
  wsUrl: "wss://your-server.com", // WebSocket (optional, derived from baseUrl)
  grpcAddress: "grpc.your-server.com:443", // gRPC
});
```

## Authentication

All protected endpoints require `Authorization: Bearer <token>` header.
Token can be either:

- **API Key**: `sp_live_...` or `sp_test_...` (legacy `sk_live_...` / `sk_test_...` prefixes are also accepted)
- **JWT Access Token**: obtained via `POST /api/v1/auth/login`

REST endpoints do **not** accept credentials in the query string. `?api_key=` and `?token=` are
rejected with `401`; move the credential into the `Authorization` header. Query strings are recorded
by reverse-proxy and CDN access logs, tracing spans, browser history and the `Referer` header, and
API keys do not expire by default (CWE-598).

Query-string credentials are still accepted on exactly four realtime routes, because browser
`EventSource` and `WebSocket` cannot set request headers:

| Path                           | Description             |
| ------------------------------ | ----------------------- |
| `/api/v1/ws`                   | WebSocket connection    |
| `/api/v1/events`               | SSE stream (all events) |
| `/api/v1/events/jobs/{id}`     | SSE for specific job    |
| `/api/v1/events/queues/{name}` | SSE for specific queue  |

The WebSocket endpoint takes a JWT: `/api/v1/ws?token=<jwt>`. The SDK's own SSE client runs outside
the browser and authenticates by header.

---

## Health (Public)

| Method | Path            | Description                        |
| ------ | --------------- | ---------------------------------- |
| GET    | `/health`       | Health check                       |
| GET    | `/health/live`  | Liveness probe                     |
| GET    | `/health/ready` | Readiness probe                    |
| GET    | `/metrics`      | Prometheus metrics (optional auth) |

---

## Auth

| Method | Path                           | Description                                |
| ------ | ------------------------------ | ------------------------------------------ |
| POST   | `/api/v1/auth/login`           | Exchange API key for JWT tokens            |
| POST   | `/api/v1/auth/refresh`         | Refresh access token                       |
| POST   | `/api/v1/auth/logout`          | Invalidate token (protected)               |
| GET    | `/api/v1/auth/me`              | Get current user info                      |
| POST   | `/api/v1/auth/validate`        | Validate a token                           |
| POST   | `/api/v1/auth/email/start`     | Send a login code by email                 |
| POST   | `/api/v1/auth/email/verify`    | Check the code: login or signup token      |
| POST   | `/api/v1/auth/signup/complete` | Create an organization with a signup token |
| GET    | `/api/v1/auth/check-email`     | Whether email signup is open               |

### POST /api/v1/auth/login

**Request:**

```typescript
type LoginRequest = {
  api_key: string; // min 10 chars
};
```

**Response:**

```typescript
type LoginResponse = {
  access_token: string;
  refresh_token: string;
  token_type: "Bearer";
  expires_in: number; // seconds
  refresh_expires_in: number; // seconds
};
```

### POST /api/v1/auth/refresh

**Request:**

```typescript
type RefreshRequest = {
  refresh_token: string;
};
```

**Response:**

```typescript
type RefreshResponse = {
  access_token: string;
  token_type: "Bearer";
  expires_in: number;
};
```

### GET /api/v1/auth/me

**Response:**

```typescript
type MeResponse = {
  organization_id: string;
  api_key_id: string;
  queues: string[];
  issued_at: string; // ISO8601
  expires_at: string; // ISO8601
};
```

---

## Jobs

| Method | Path                          | Description            |
| ------ | ----------------------------- | ---------------------- |
| GET    | `/api/v1/jobs`                | List jobs              |
| POST   | `/api/v1/jobs`                | Create job             |
| GET    | `/api/v1/jobs/{id}`           | Get job                |
| DELETE | `/api/v1/jobs/{id}`           | Cancel job             |
| POST   | `/api/v1/jobs/{id}/retry`     | Retry failed job       |
| PUT    | `/api/v1/jobs/{id}/priority`  | Boost priority         |
| GET    | `/api/v1/jobs/stats`          | Job statistics         |
| GET    | `/api/v1/jobs/status`         | Batch status lookup    |
| POST   | `/api/v1/jobs/bulk`           | Bulk enqueue           |
| POST   | `/api/v1/jobs/claim`          | Claim jobs for worker  |
| POST   | `/api/v1/jobs/{id}/complete`  | Complete job           |
| POST   | `/api/v1/jobs/{id}/fail`      | Fail job               |
| POST   | `/api/v1/jobs/{id}/heartbeat` | Extend job lease       |
| GET    | `/api/v1/jobs/dlq`            | List dead-letter queue |
| POST   | `/api/v1/jobs/dlq/retry`      | Retry DLQ jobs         |
| POST   | `/api/v1/jobs/dlq/purge`      | Purge DLQ              |

### POST /api/v1/jobs

**Request:**

```typescript
type CreateJobRequest = {
  queue_name: string; // 1-100 chars, alphanumeric/-/_/.
  payload: object;
  priority?: number; // -100 to 100, default 0
  max_retries?: number; // 0-100, default 3
  timeout_seconds?: number; // 1-86400, default 300
  scheduled_at?: string; // ISO8601
  expires_at?: string; // ISO8601
  idempotency_key?: string; // max 255 chars
  tags?: object;
  parent_job_id?: string;
  completion_webhook?: string; // HTTPS URL
};
```

**Response:**

```typescript
type CreateJobResponse = {
  id: string;
  created: boolean; // false if idempotent hit
};
```

### GET /api/v1/jobs

**Query params:**

- `queue_name?: string`
- `status?: string` — one of `pending`, `scheduled`, `processing`, `completed`, `failed`,
  `deadletter`, `cancelled`, or a comma list of them (`failed,deadletter`; API 0.1.122+)
- `tag?: string` — filter by a single tag (matches Postgres `tags ? tag` semantics)
- `q?: string` — search text: id prefix, or substring of `queue_name` or `payload.job_type`
  (case-insensitive, at most 255 bytes; API 0.1.122+)
- `job_type?: string` — exact `payload.job_type` (API 0.1.122+)
- `created_after?: string` (RFC 3339, inclusive) / `created_before?: string` (RFC 3339, exclusive)
  (API 0.1.122+)
- `limit?: number` (default 50, max 100)
- `offset?: number`
- `order_by?: string`
- `order_dir?: 'asc' | 'desc'`

An invalid filter value is a `400`. `GET /api/v1/jobs/dlq` takes the same filters except `status`.

**Response:** `JobSummary[]`, with the header `X-Has-More: true|false` (API 0.1.122+) saying whether
another page follows. SDK: `jobs.list()` returns the array, `jobs.listPage()` returns
`{ data, hasMore }`.

### GET /api/v1/jobs/{id}/history

The recorded lifecycle events of a job (API 0.1.122+), oldest first.

**Query params:** `order?: 'asc' | 'desc'` (alias of `order_dir`), `limit?: number` (default 100,
1-500), `offset?: number`. Header `X-Has-More` as on the job list. An unknown job is `404`.

**Response:** `JobHistoryEvent[]`

```typescript
interface JobHistoryEvent {
  id: string;
  job_id: string;
  event_type: string; // processing | completed | retry_scheduled | deadlettered | ...
  worker_id: string | null;
  details: object;
  created_at: string;
}
```

Events are written by REST claim, complete and fail and by the scheduler's dead-letter sweeps, so a
job settled over gRPC has sparse history. SDK: `jobs.history(id, { order, limit, offset })`.

### Job Model

```typescript
interface Job {
  id: string;
  organization_id: string;
  queue_name: string;
  status: string;
  payload: object;
  result?: object;
  retry_count: number;
  max_retries: number;
  last_error?: string;
  created_at: string;
  scheduled_at?: string;
  started_at?: string;
  completed_at?: string;
  expires_at?: string;
  priority: number;
  tags?: object;
  timeout_seconds: number;
  parent_job_id?: string;
  completion_webhook?: string;
  assigned_worker_id?: string;
  lease_id?: string | null;
  lease_expires_at?: string;
  idempotency_key?: string;
  updated_at: string;
  workflow_id?: string;
  dependency_mode?: string;
  dependencies_met?: boolean;
}

interface JobSummary {
  id: string;
  queue_name: string;
  status: string;
  priority: number;
  retry_count: number;
  created_at: string;
  scheduled_at?: string;
  started_at?: string;
  completed_at?: string;
  updated_at?: string; // API 0.1.135+
}

interface JobStats {
  pending: number;
  scheduled: number;
  processing: number;
  completed: number;
  failed: number;
  deadletter: number;
  cancelled: number;
  total: number;
}
```

### POST /api/v1/jobs/claim

**Request:**

```typescript
type ClaimJobsRequest = {
  queue_name: string;
  worker_id: string;
  limit?: number; // 1-100, default 1
  lease_duration_secs?: number; // 5-3600, default 30
};
```

**Response:**

```typescript
type ClaimJobsResponse = {
  jobs: ClaimedJob[];
};

interface ClaimedJob {
  id: string;
  queue_name: string;
  payload: object;
  retry_count: number;
  max_retries: number;
  timeout_seconds: number;
  lease_expires_at?: string;
  lease_id?: string | null; // fencing token for this claim
}
```

`lease_id` is required on complete, fail and heartbeat: a call without it is a `422` (since
2026-07; earlier servers answered `409`). The SDK's `SpooledWorker` sends it for you.

### POST /api/v1/jobs/{id}/complete

**Request:**

```typescript
type CompleteJobRequest = {
  worker_id: string;
  lease_id: string; // required (422 without it); stale token => 409 LEASE_EXPIRED
  result?: object;
};
```

**Response:** `{ success: true }`

### POST /api/v1/jobs/{id}/fail

**Request:**

```typescript
type FailJobRequest = {
  worker_id: string;
  lease_id: string; // required (422 without it); stale token => 409 LEASE_EXPIRED
  error: string; // any text; the API stores up to 4096 bytes
};
```

**Response:** `{ success: true }` or `{ success: false, error: string }`

### POST /api/v1/jobs/{id}/release

Gives a claimed job back, without counting a retry (API 0.1.134+).

```typescript
type ReleaseJobRequest = {
  worker_id: string;
  lease_id: string; // required; stale token => 409 LEASE_EXPIRED
};
```

**Response:** `{ success: true }`

### POST /api/v1/jobs/{id}/heartbeat

**Request:**

```typescript
type JobHeartbeatRequest = {
  worker_id: string;
  lease_id: string; // required (422 without it); stale token => 409 LEASE_EXPIRED
  lease_duration_secs: number; // 5-3600
};
```

**Response:** `{ success: true }`

### POST /api/v1/jobs/bulk

**Request:**

```typescript
type BulkEnqueueRequest = {
  queue_name: string;
  jobs: BulkJobItem[]; // max 100
  default_priority?: number;
  default_max_retries?: number;
  default_timeout_seconds?: number;
};

interface BulkJobItem {
  payload: object;
  priority?: number;
  idempotency_key?: string;
  scheduled_at?: string;
}
```

**Response:**

```typescript
type BulkEnqueueResponse = {
  succeeded: {
    index: number;
    job_id: string;
    created: boolean;
  }[];
  failed: {
    index: number;
    error: string;
  }[];
  total: number;
  success_count: number;
  failure_count: number;
};
```

---

## Queues

| Method | Path                           | Description         |
| ------ | ------------------------------ | ------------------- |
| GET    | `/api/v1/queues`               | List queues         |
| GET    | `/api/v1/queues/{name}`        | Get queue config    |
| PUT    | `/api/v1/queues/{name}/config` | Update queue config |
| GET    | `/api/v1/queues/{name}/stats`  | Get queue stats     |
| POST   | `/api/v1/queues/{name}/pause`  | Pause queue         |
| POST   | `/api/v1/queues/{name}/resume` | Resume queue        |
| DELETE | `/api/v1/queues/{name}`        | Delete queue        |

### Queue Models

```typescript
interface QueueConfig {
  id: string;
  organization_id: string;
  queue_name: string;
  max_retries: number;
  default_timeout: number;
  rate_limit?: number;
  enabled: boolean;
  settings: object;
  created_at: string;
  updated_at: string;
}

interface QueueConfigSummary {
  queue_name: string;
  max_retries: number;
  default_timeout: number;
  rate_limit?: number;
  enabled: boolean;
}

interface QueueStats {
  queue_name: string;
  pending_jobs: number;
  processing_jobs: number;
  completed_jobs_24h: number;
  failed_jobs_24h: number;
  avg_processing_time_ms?: number;
  max_job_age_seconds?: number;
  active_workers: number;
}

interface PauseQueueResponse {
  queue_name: string;
  paused: boolean;
  paused_at: string;
  reason?: string;
}

interface ResumeQueueResponse {
  queue_name: string;
  resumed: boolean;
  paused_duration_secs: number;
}
```

---

## Workers

| Method | Path                              | Description       |
| ------ | --------------------------------- | ----------------- |
| GET    | `/api/v1/workers`                 | List workers      |
| POST   | `/api/v1/workers/register`        | Register worker   |
| GET    | `/api/v1/workers/{id}`            | Get worker        |
| POST   | `/api/v1/workers/{id}/heartbeat`  | Worker heartbeat  |
| POST   | `/api/v1/workers/{id}/deregister` | Deregister worker |

### Worker Models

```typescript
interface Worker {
  id: string;
  organization_id: string;
  queue_name: string;
  hostname: string;
  worker_type?: string;
  max_concurrency: number;
  current_jobs: number;
  status: "healthy" | "degraded" | "offline" | "draining";
  last_heartbeat: string;
  metadata: object;
  version?: string;
  registered_at: string;
  jobs_processed: number; // API 0.1.122+: completions while holding the lease
  jobs_failed: number; // API 0.1.122+: failed attempts reported while holding the lease
}

// GET /api/v1/workers (API 0.1.135+): ?limit=1..100 (default 100)&offset=
// The body is an array; the X-Has-More header says whether another page follows.
interface WorkerSummary {
  id: string;
  queue_name: string;
  hostname: string;
  status: string;
  current_jobs: number;
  max_concurrency: number;
  last_heartbeat: string;
  jobs_processed: number; // API 0.1.122+
  jobs_failed: number; // API 0.1.122+
}

interface RegisterWorkerRequest {
  queue_name: string;
  worker_id?: string; // 1-128 chars, [A-Za-z0-9._-]; stable id = upsert
  hostname: string;
  worker_type?: string;
  max_concurrency?: number; // 1-100, default 5
  metadata?: object;
  version?: string;
}

interface RegisterWorkerResponse {
  id: string;
  queue_name: string;
  lease_duration_secs: number;
  heartbeat_interval_secs: number;
}

interface WorkerHeartbeatRequest {
  current_jobs: number;
  status?: string;
  metadata?: object;
}
```

### Worker Identity

`worker_id` is optional and controls how a re-registering process is counted. Supplying a stable id
makes registration an upsert: the worker reuses one row, and re-registering an id the organization
already owns is not charged against the plan worker cap. Omitting it makes the server mint a UUID,
so every restart leaves the previous row counting against the cap until it has been
silent for 90 seconds (two minutes before API 0.1.135) — enough for a crash-looping worker on a tight
plan to 429 itself out of registering. Ids belong to the organization (before API 0.1.134 an id of
another one returned `409`).

---

## Schedules

| Method | Path                             | Description       |
| ------ | -------------------------------- | ----------------- |
| GET    | `/api/v1/schedules`              | List schedules    |
| POST   | `/api/v1/schedules`              | Create schedule   |
| GET    | `/api/v1/schedules/{id}`         | Get schedule      |
| PUT    | `/api/v1/schedules/{id}`         | Update schedule   |
| DELETE | `/api/v1/schedules/{id}`         | Delete schedule   |
| POST   | `/api/v1/schedules/{id}/pause`   | Pause schedule    |
| POST   | `/api/v1/schedules/{id}/resume`  | Resume schedule   |
| POST   | `/api/v1/schedules/{id}/trigger` | Manual trigger    |
| GET    | `/api/v1/schedules/{id}/history` | Execution history |

### Schedule Models

```typescript
interface Schedule {
  id: string;
  organization_id: string;
  name: string;
  description?: string;
  cron_expression: string;
  timezone: string;
  queue_name: string;
  payload_template: object;
  priority: number;
  max_retries: number;
  timeout_seconds: number;
  is_active: boolean;
  last_run_at?: string;
  last_run_status?: "running" | "success" | "failed" | null; // API 0.1.135+
  next_run_at?: string;
  run_count: number;
  tags?: object;
  metadata?: object;
  created_at: string;
  updated_at: string;
}

interface CreateScheduleRequest {
  name: string;
  description?: string;
  cron_expression: string;
  timezone?: string; // default 'UTC'
  queue_name: string;
  payload_template: object;
  priority?: number;
  max_retries?: number;
  timeout_seconds?: number;
  tags?: object;
  metadata?: object;
}

interface CreateScheduleResponse {
  id: string;
  name: string;
  cron_expression: string;
  next_run_at?: string;
}

interface ScheduleRun {
  id: string;
  schedule_id: string;
  job_id?: string;
  status: "pending" | "running" | "completed" | "failed";
  error_message?: string;
  started_at: string;
  completed_at?: string;
}
```

---

## Workflows

| Method | Path                             | Description           |
| ------ | -------------------------------- | --------------------- |
| GET    | `/api/v1/workflows`              | List workflows        |
| POST   | `/api/v1/workflows`              | Create workflow       |
| GET    | `/api/v1/workflows/{id}`         | Get workflow          |
| POST   | `/api/v1/workflows/{id}/cancel`  | Cancel workflow       |
| POST   | `/api/v1/workflows/{id}/retry`   | Retry failed workflow |
| GET    | `/api/v1/jobs/{id}/dependencies` | Get job dependencies  |
| POST   | `/api/v1/jobs/{id}/dependencies` | Add job dependencies  |

### Workflow Models

```typescript
interface Workflow {
  id: string;
  organization_id: string;
  name: string;
  description?: string;
  status: "pending" | "running" | "completed" | "failed" | "cancelled";
  total_jobs: number;
  completed_jobs: number;
  failed_jobs: number;
  created_at: string;
  started_at?: string;
  completed_at?: string;
  metadata?: object;
}

interface WorkflowResponse {
  id: string;
  name: string;
  status: string;
  total_jobs: number;
  completed_jobs: number;
  failed_jobs: number;
  progress_percent: number;
  created_at: string;
  completed_at?: string;
}

interface CreateWorkflowRequest {
  name: string;
  description?: string;
  jobs: WorkflowJobDefinition[];
  metadata?: object;
}

interface WorkflowJobDefinition {
  key: string;
  queue_name: string;
  payload: object;
  depends_on?: string[];
  dependency_mode?: "all" | "any";
  priority?: number;
  max_retries?: number;
  timeout_seconds?: number;
}

interface CreateWorkflowResponse {
  workflow_id: string;
  job_ids: { key: string; job_id: string }[];
}
```

---

## Outgoing Webhooks

| Method | Path                                                 | Description           |
| ------ | ---------------------------------------------------- | --------------------- |
| GET    | `/api/v1/outgoing-webhooks`                          | List webhooks         |
| POST   | `/api/v1/outgoing-webhooks`                          | Create webhook        |
| GET    | `/api/v1/outgoing-webhooks/{id}`                     | Get webhook           |
| PUT    | `/api/v1/outgoing-webhooks/{id}`                     | Update webhook        |
| DELETE | `/api/v1/outgoing-webhooks/{id}`                     | Delete webhook        |
| POST   | `/api/v1/outgoing-webhooks/{id}/test`                | Test webhook          |
| GET    | `/api/v1/outgoing-webhooks/{id}/deliveries`          | Delivery history      |
| POST   | `/api/v1/outgoing-webhooks/{id}/retry/{delivery_id}` | Send a delivery again |

### Delivery Failures

`failure_count` counts consecutive failed deliveries. It increments once per DELIVERY, not once per
retry attempt, so for the same real-world failures it is roughly 5x smaller than a per-attempt
count. A successful delivery resets it to 0, including a successful manual retry.

After 20 consecutive failed deliveries the webhook is disabled automatically: `enabled` becomes
`false` and `last_status` becomes `"auto_disabled"`. It receives no further events until it is
re-enabled with `PUT /api/v1/outgoing-webhooks/{id}` `{"enabled": true}`, which is charged against
the plan webhook cap and can therefore return `429` `QUOTA_EXCEEDED`.

Deliveries are dispatched with a process-wide concurrency cap, so under heavy load they queue rather
than all firing at once. Delivery ordering is not guaranteed.

### Webhook Events

Valid event types:

- `job.created`
- `job.started`
- `job.completed`
- `job.failed`
- `job.cancelled`
- `queue.paused`
- `queue.resumed`
- `worker.registered`
- `worker.deregistered`
- `schedule.triggered`
- `job.deadlettered` (API 0.1.122+) — sent next to every `job.failed` whose `data.status` is
  `deadletter`
- `job.retried` (API 0.1.122+) — a job, DLQ or workflow retry put the job back to `pending`
- `workflow.completed` / `workflow.failed` (API 0.1.122+) — announced at most once, by a scheduler
  pass every 10 s; treat them as a prompt and confirm with `GET /workflows/{id}`
- `workflow.cancelled` (API 0.1.135+) — once per workflow, same body as `workflow.failed`

### Webhook Formats

`format` (API 0.1.122+) is `json` (the default: the signed JSON envelope), `slack`, `discord` or
`teams`. A chat format sends one short message built from the event, so a chat service's
incoming-webhook URL works as it is; `X-Spooled-Signature` signs the bytes actually sent. `teams`
is the legacy Office 365 connector `MessageCard` (Teams Workflows URLs reject it). On update,
omitting `format` keeps the current one.

### Webhook Models

```typescript
interface OutgoingWebhook {
  id: string;
  organization_id: string;
  name: string;
  url: string;
  events: string[];
  enabled: boolean;
  failure_count: number; // consecutive failed deliveries; 20 = auto-disable
  last_triggered_at?: string;
  last_status?: "success" | "failed" | "auto_disabled";
  format?: "json" | "slack" | "discord" | "teams"; // API 0.1.122+
  created_at: string;
  updated_at: string;
}

interface CreateOutgoingWebhookRequest {
  name: string;
  url: string;
  events: string[];
  secret?: string;
  enabled?: boolean;
  format?: "json" | "slack" | "discord" | "teams"; // default json
}

interface UpdateOutgoingWebhookRequest {
  name?: string;
  url?: string;
  events?: string[];
  secret?: string | null; // omit = keep, null = clear, string = replace
  enabled?: boolean; // true re-enables an auto-disabled webhook
  format?: "json" | "slack" | "discord" | "teams"; // omit = keep
}

interface TestWebhookResponse {
  success: boolean;
  status_code?: number;
  response_time_ms: number;
  error?: string;
}

interface OutgoingWebhookDelivery {
  id: string;
  webhook_id: string;
  event: string;
  payload: object;
  status: "pending" | "success" | "failed";
  status_code?: number;
  response_body?: string;
  error?: string;
  attempts: number;
  created_at: string;
  delivered_at?: string;
}
```

### PUT /api/v1/outgoing-webhooks/{id}

Only the fields present in the request body are changed. `secret` is three-state and the destructive
state is reachable by accident:

| Body                   | Effect                                                                   |
| ---------------------- | ------------------------------------------------------------------------ |
| field omitted          | Keep the current secret                                                  |
| `"secret": null`       | **Clear** it — deliveries then go out unsigned, no `X-Spooled-Signature` |
| `"secret": "<string>"` | Replace it                                                               |

Earlier releases ignored `null` here, so a secret could never be removed. Client code that
round-trips a webhook and serialises unchanged fields as explicit `null` now wipes a live secret;
send `undefined` (or omit the key) for fields you are not changing.

`{"enabled": true}` is how an auto-disabled webhook is brought back. It is charged against the plan
webhook cap, so it can return `429` `QUOTA_EXCEEDED`.

### GET /api/v1/outgoing-webhooks/{id}/deliveries

Delivery history is a retention window, not an audit log. Rows are deleted by the per-organization
retention sweep using the plan's `history_retention_days` — free 1, starter 7, pro 30, enterprise
90 — and only the newest 100 deliveries per webhook are readable through the endpoint in any case.
Copy anything you need to keep into your own store.

---

## Billing

| Method | Path                       | Description                                 |
| ------ | -------------------------- | ------------------------------------------- |
| GET    | `/api/v1/billing/status`   | Get billing status for current organization |
| POST   | `/api/v1/billing/checkout` | Create Stripe Checkout session for a plan   |
| POST   | `/api/v1/billing/portal`   | Create Stripe billing portal session        |

### GET /api/v1/billing/status

**Response:**

```typescript
type BillingStatusResponse = {
  plan_tier: string;
  stripe_subscription_id?: string | null;
  stripe_subscription_status?: string | null;
  stripe_current_period_end?: string | null; // ISO8601
  stripe_cancel_at_period_end?: boolean | null;
  has_stripe_customer: boolean;
};
```

### POST /api/v1/billing/portal

**Request:**

```typescript
type BillingPortalRequest = {
  return_url: string;
};
```

**Response:**

```typescript
type BillingPortalResponse = {
  url: string;
};
```

---

## API Keys

| Method | Path                    | Description    |
| ------ | ----------------------- | -------------- |
| GET    | `/api/v1/api-keys`      | List API keys  |
| POST   | `/api/v1/api-keys`      | Create API key |
| GET    | `/api/v1/api-keys/{id}` | Get API key    |
| PUT    | `/api/v1/api-keys/{id}` | Update API key |
| DELETE | `/api/v1/api-keys/{id}` | Revoke API key |

### API Key Models

```typescript
interface ApiKeySummary {
  id: string;
  name: string;
  queues: string[];
  rate_limit?: number;
  is_active: boolean;
  created_at: string;
  last_used?: string; // written at most once per key per 5 minutes
  expires_at?: string;
}

interface CreateApiKeyRequest {
  name: string;
  queues?: string[];
  rate_limit?: number;
  expires_at?: string;
}

interface CreateApiKeyResponse {
  id: string;
  key: string; // Raw key - only shown once!
  name: string;
  created_at: string;
  expires_at?: string;
}

interface UpdateApiKeyRequest {
  name?: string;
  queues?: string[];
  rate_limit?: number;
  is_active?: boolean;
}
```

`last_used` is coarse by design: it is written at most once per key per 5 minutes, not once per
request, so it can lag actual use by up to 5 minutes. It answers "was this key used recently", not
"is this key in use right now"; idle-key checks must allow for the lag.

---

## Organizations

| Method | Path                                               | Description                        |
| ------ | -------------------------------------------------- | ---------------------------------- |
| POST   | `/api/v1/organizations`                            | Create organization (public)       |
| GET    | `/api/v1/organizations`                            | List organizations                 |
| GET    | `/api/v1/organizations/{id}`                       | Get organization                   |
| PUT    | `/api/v1/organizations/{id}`                       | Update organization                |
| DELETE | `/api/v1/organizations/{id}`                       | Delete organization                |
| GET    | `/api/v1/organizations/usage`                      | Get usage & limits                 |
| GET    | `/api/v1/organizations/{id}/members`               | Get members                        |
| GET    | `/api/v1/organizations/check-slug`                 | Whether a slug is free (public)    |
| POST   | `/api/v1/organizations/generate-slug`              | Make a slug from a name (public)   |
| POST   | `/api/v1/organizations/billing-email/verification` | Send a code to the billing address |
| POST   | `/api/v1/organizations/billing-email/verify`       | Confirm the billing address        |

### Organization Models

```typescript
interface Organization {
  id: string;
  name: string;
  slug: string;
  plan_tier: "free" | "starter" | "pro" | "enterprise";
  billing_email?: string;
  settings: object;
  custom_limits?: object;
  stripe_customer_id?: string;
  stripe_subscription_id?: string;
  stripe_subscription_status?: string;
  stripe_current_period_end?: string;
  stripe_cancel_at_period_end?: boolean;
  created_at: string;
  updated_at: string;
}

interface OrganizationSummary {
  id: string;
  name: string;
  slug: string;
  plan_tier: string;
  created_at: string;
}

interface CreateOrganizationRequest {
  name: string;
  slug: string;
  billing_email?: string;
}

interface CreateOrganizationResponse {
  organization: Organization;
  api_key: {
    id: string;
    key: string;
    name: string;
    created_at: string;
  };
}

interface UsageInfo {
  plan: string; // 'free' | 'starter' | 'pro' | 'enterprise'
  plan_display_name: string;
  limits: PlanLimits;
  usage: ResourceUsage;
  warnings: UsageWarning[];
}

interface PlanLimits {
  tier: string;
  display_name: string;
  max_jobs_per_day?: number | null;
  max_active_jobs?: number | null;
  max_queues?: number | null;
  max_workers?: number | null;
  max_api_keys?: number | null;
  max_schedules?: number | null;
  max_workflows?: number | null;
  max_webhooks?: number | null;
  max_payload_size_bytes: number;
  rate_limit_requests_per_second: number;
  rate_limit_burst: number;
  job_retention_days: number;
  history_retention_days: number;
}

interface ResourceUsage {
  jobs_today: UsageItem;
  active_jobs: UsageItem;
  queues: UsageItem;
  workers: UsageItem;
  api_keys: UsageItem;
  schedules: UsageItem;
  workflows: UsageItem;
  webhooks: UsageItem;
}

interface UsageItem {
  current: number;
  limit?: number | null;
  percentage?: number | null;
  is_disabled: boolean;
}

interface UsageWarning {
  resource: string;
  message: string;
  severity: "warning" | "critical" | string;
}

interface OrganizationMember {
  id: string;
  user_id: string;
  email: string;
  name: string;
  role: string;
  joined_at: string;
  invited_by?: string;
}
```

---

## Dashboard

| Method | Path                | Description                           |
| ------ | ------------------- | ------------------------------------- |
| GET    | `/api/v1/dashboard` | Aggregated dashboard data (protected) |

### Dashboard Models

```typescript
interface DashboardData {
  system: SystemInfo;
  jobs: JobSummaryStats;
  queues: QueueSummary[];
  workers: WorkerSummary;
  recent_activity: RecentActivity;
}

interface SystemInfo {
  version: string;
  uptime_seconds: number;
  started_at: string;
  database_status: string;
  cache_status: string;
  environment: string;
}

interface JobSummaryStats {
  total: number;
  pending: number;
  processing: number;
  completed_24h: number;
  failed_24h: number;
  deadletter: number;
  avg_wait_time_ms?: number | null;
  avg_processing_time_ms?: number | null;
}

interface QueueSummary {
  name: string;
  pending: number;
  processing: number;
  paused: boolean;
}

interface WorkerSummary {
  total: number;
  healthy: number;
  unhealthy: number;
}

interface RecentActivity {
  jobs_created_1h: number;
  jobs_completed_1h: number;
  jobs_failed_1h: number;
}
```

---

## Webhook Ingestion

Each organization gets a unique webhook URL for receiving events from external sources.

| Method | Path                               | Description                                 |
| ------ | ---------------------------------- | ------------------------------------------- |
| POST   | `/api/v1/webhooks/{org_id}/custom` | Custom webhook ingestion                    |
| GET    | `/api/v1/webhooks/deliveries`      | Inbound webhook log (API key; API 0.1.122+) |

### GET /api/v1/webhooks/deliveries

The accepted requests to the custom endpoint, newest first. Unrestricted API keys only (a
queue-scoped key gets `403`). No payload, signature or organization id is returned, and rejected
requests are not logged.

**Query params:** `status?: 'created' | 'duplicate'`, `since?: string` (RFC 3339, inclusive),
`queue_name?: string`, `limit?: number` (default 50, 1-100), `offset?: number`. An invalid filter
is a `400`.

**Response:** `InboundWebhookDelivery[]`

```typescript
interface InboundWebhookDelivery {
  id: string;
  provider: string; // "custom"
  event_type: string; // "custom" when the request had none
  matched_queue: string | null;
  job_id: string | null; // null for entries before 0.1.122
  status: "created" | "duplicate" | null; // null for entries before 0.1.122
  created_at: string;
}
```

SDK: `client.ingest.listDeliveries({ status, since, queueName, limit, offset })`.

### Webhook Token Management

A webhook token is automatically generated when your organization is created.
Use these endpoints to manage it:

| Method | Path                                             | Description                         |
| ------ | ------------------------------------------------ | ----------------------------------- |
| GET    | `/api/v1/organizations/webhook-token`            | Get current token and URL           |
| POST   | `/api/v1/organizations/webhook-token/regenerate` | Generate new token                  |
| POST   | `/api/v1/organizations/webhook-token/clear`      | Always rejected (SDK method throws) |

```typescript
// Get your webhook token and URL
const response = await fetch("/api/v1/organizations/webhook-token", {
  headers: { Authorization: `Bearer ${apiKey}` },
});
const { webhook_token, webhook_url } = (await response.json()) as {
  webhook_token: string;
  webhook_url: string;
};

// Regenerate the token
await fetch("/api/v1/organizations/webhook-token/regenerate", {
  method: "POST",
  headers: { Authorization: `Bearer ${apiKey}` },
});
```

When configured, all incoming webhooks must include the `X-Webhook-Token` header.

### Sending Webhooks to Spooled

Configure your external service to POST to your webhook URL:

```bash
curl -X POST https://api.spooled.cloud/api/v1/webhooks/{org_id}/custom \
  -H "X-Webhook-Token: your-secret-token" \
  -H "Content-Type: application/json" \
  -d '{
    "queue_name": "my-events",
    "event_type": "order.created",
    "payload": {"order_id": 123},
    "idempotency_key": "order-123"
  }'
```

Custom webhook request shape:

```typescript
interface CustomWebhookRequest {
  queue_name: string;
  event_type?: string;
  payload: object;
  idempotency_key?: string;
  priority?: number;
}
```

---

## Admin API

All admin endpoints require `X-Admin-Key` header authentication.

| Method | Path                                           | Description                     |
| ------ | ---------------------------------------------- | ------------------------------- |
| GET    | `/api/v1/admin/organizations`                  | List organizations              |
| POST   | `/api/v1/admin/organizations`                  | Create organization             |
| GET    | `/api/v1/admin/organizations/{id}`             | Get organization detail         |
| PATCH  | `/api/v1/admin/organizations/{id}`             | Update organization             |
| DELETE | `/api/v1/admin/organizations/{id}`             | Delete organization (soft/hard) |
| POST   | `/api/v1/admin/organizations/{id}/api-keys`    | Create API key                  |
| POST   | `/api/v1/admin/organizations/{id}/reset-usage` | Reset usage counters            |
| GET    | `/api/v1/admin/stats`                          | Platform-wide stats             |
| GET    | `/api/v1/admin/plans`                          | List plan tiers & limits        |

## Real-time

| Method | Path                           | Description             |
| ------ | ------------------------------ | ----------------------- |
| GET    | `/api/v1/ws`                   | WebSocket connection    |
| GET    | `/api/v1/events`               | SSE stream (all events) |
| GET    | `/api/v1/events/jobs/{id}`     | SSE for specific job    |
| GET    | `/api/v1/events/queues/{name}` | SSE for specific queue  |

### WebSocket Protocol

**Connection:** `wss://api.spooled.cloud/api/v1/ws?token=<jwt>`

**Client Commands:**

```typescript
type ClientCommand =
  | { cmd: "Subscribe"; queue?: string; job_id?: string }
  | { cmd: "Unsubscribe"; queue?: string; job_id?: string }
  | { cmd: "Ping" };
```

**Server Events:**

```typescript
type ServerEvent = {
  type:
    | "JobStatusChange"
    | "JobCreated"
    | "JobCompleted"
    | "JobFailed"
    | "QueueStats"
    | "WorkerHeartbeat"
    | "WorkerRegistered"
    | "WorkerDeregistered"
    | "SystemHealth"
    | "Ping"
    | "Error";
  data: object;
};
```

A socket without a subscription receives every event the key may see. `Subscribe` commands add up (each
one is `queue` AND `job_id`), the server sends no acknowledgement, and an `Unsubscribe` removes every
subscription that has the fields it names. The SDK applies the subscriptions on its side too. The
server answers `Ping` with a `Ping` event and sends one by itself every 30 seconds.

What each event carries and when it is sent: [Realtime Events](realtime.md).

### Event Type Mapping

| Server enum variant | SDK event name        |
| ------------------- | --------------------- |
| JobStatusChange     | `job.status_changed`  |
| JobCreated          | `job.created`         |
| JobCompleted        | `job.completed`       |
| JobFailed           | `job.failed`          |
| QueueStats          | `queue.stats`         |
| WorkerHeartbeat     | `worker.heartbeat`    |
| WorkerRegistered    | `worker.registered`   |
| WorkerDeregistered  | `worker.deregistered` |
| SystemHealth        | `system.health`       |
| Ping                | `ping`                |
| Error               | `error`               |

---

## Error Response Format

All API errors return JSON:

```typescript
type ErrorResponse = {
  code: string;
  message: string;
  details?: object;
};
```

### HTTP Status Codes

| Status | Error Class          |
| ------ | -------------------- |
| 400    | ValidationError      |
| 422    | ValidationError      |
| 401    | AuthenticationError  |
| 403    | AuthorizationError   |
| 404    | NotFoundError        |
| 409    | ConflictError        |
| 413    | PayloadTooLargeError |
| 429    | RateLimitError       |
| 5xx    | ServerError          |

### Rate Limit Headers

Since API 0.1.122, authenticated responses that went through the plan rate limiter carry:

| Header                  | Meaning                                                                           |
| ----------------------- | --------------------------------------------------------------------------------- |
| `X-RateLimit-Limit`     | The limit the others describe: plan burst, or the API key's requests per minute   |
| `X-RateLimit-Remaining` | Whole requests left after this one                                                |
| `X-RateLimit-Reset`     | Unix time in seconds when `Remaining` next goes up (now while the bucket is full) |
| `X-RateLimit-Scope`     | `organization` (plan token bucket) or `api_key` (the key's own `rate_limit`)      |

A `429` carries the same headers with `Remaining` 0, plus `Retry-After: <seconds>`; its JSON body
has `retry_after_secs`, `limit`, `remaining` and `reset_at` (equal to `X-RateLimit-Reset`). The
headers are left out when no rate-limit check ran (public and admin routes, a server without
Redis), so treat them as optional. The plan limit is a token bucket per organization; an API key's
`rate_limit` is requests per minute and can only lower it. Browsers can read them (CORS exposes
them, with `X-Request-Id` and `X-Has-More`).

SDK: `client.getRateLimitInfo()` returns the values of the most recent response that had them, and
`RateLimitError.rateLimitInfo` those of a 429. Rate-limit 429s are retried after `Retry-After` and
do not count toward the circuit breaker.

A 429 with code `QUOTA_EXCEEDED` is a plan limit, not rate limiting:
`RateLimitError.isQuota` is `true`, and the SDK neither retries it nor counts it
toward the circuit breaker.
