/**
 * gRPC Types
 *
 * Types that mirror the protobuf definitions in spooled.proto.
 * Uses proper enum names matching the proto (JOB_STATUS_PENDING, etc.)
 */

import type * as grpc from "@grpc/grpc-js";

// ============================================================================
// Job Status Enum
// ============================================================================

/** Job status enum values (proto-style naming) */
export enum GrpcJobStatus {
  JOB_STATUS_UNSPECIFIED = "JOB_STATUS_UNSPECIFIED",
  JOB_STATUS_PENDING = "JOB_STATUS_PENDING",
  JOB_STATUS_SCHEDULED = "JOB_STATUS_SCHEDULED",
  JOB_STATUS_PROCESSING = "JOB_STATUS_PROCESSING",
  JOB_STATUS_COMPLETED = "JOB_STATUS_COMPLETED",
  JOB_STATUS_FAILED = "JOB_STATUS_FAILED",
  JOB_STATUS_DEADLETTER = "JOB_STATUS_DEADLETTER",
  JOB_STATUS_CANCELLED = "JOB_STATUS_CANCELLED",
}

/** Numeric job status values (for backward compatibility) */
export const GrpcJobStatusNumber = {
  UNSPECIFIED: 0,
  PENDING: 1,
  SCHEDULED: 2,
  PROCESSING: 3,
  COMPLETED: 4,
  FAILED: 5,
  DEADLETTER: 6,
  CANCELLED: 7,
} as const;

// ============================================================================
// Timestamp handling
// ============================================================================

/** Timestamp as returned by gRPC (can be object or ISO string) */
export interface GrpcTimestamp {
  seconds?: string | number;
  nanos?: number;
}

/** Convert timestamp to Date */
export function timestampToDate(
  ts: GrpcTimestamp | string | undefined | null,
): Date | null {
  if (!ts) return null;

  if (typeof ts === "string") {
    return new Date(ts);
  }

  const seconds =
    typeof ts.seconds === "string"
      ? parseInt(ts.seconds, 10)
      : (ts.seconds ?? 0);
  const nanos = ts.nanos ?? 0;
  return new Date(seconds * 1000 + Math.floor(nanos / 1_000_000));
}

/** Convert Date to timestamp object */
export function dateToTimestamp(date: Date | string): GrpcTimestamp {
  const d = typeof date === "string" ? new Date(date) : date;
  const ms = d.getTime();
  const seconds = Math.floor(ms / 1000);
  return {
    seconds: seconds.toString(),
    nanos: (ms - seconds * 1000) * 1_000_000,
  };
}

// ============================================================================
// Job Message
// ============================================================================

/** Job message as returned by gRPC */
export interface GrpcJob {
  id: string;
  organizationId: string;
  queueName: string;
  status: GrpcJobStatus | string;
  /**
   * Payload as google.protobuf.Struct (object).
   *
   * Struct stores every number as a float64, so an integer above 2^53 is
   * already rounded before this SDK sees it. REST keeps those integers as
   * decimal strings; send them as strings on this path.
   */
  payload?: Record<string, unknown> | null;
  /**
   * Result as google.protobuf.Struct (object). Same float64 limit as
   * `payload`: an integer above 2^53 cannot round-trip.
   */
  result?: Record<string, unknown> | null;
  retryCount: number;
  maxRetries: number;
  lastError?: string | null;
  priority: number;
  timeoutSeconds: number;
  createdAt?: GrpcTimestamp | string | null;
  scheduledAt?: GrpcTimestamp | string | null;
  startedAt?: GrpcTimestamp | string | null;
  completedAt?: GrpcTimestamp | string | null;
  leaseExpiresAt?: GrpcTimestamp | string | null;
  assignedWorkerId?: string | null;
  idempotencyKey?: string | null;
  /**
   * Lease fencing token (proto `lease_id`). Returned on dequeue; echo it back
   * in Complete/Fail/RenewLease so the operation applies only to the lease
   * this worker actually holds (empty = legacy worker_id fence).
   */
  leaseId?: string | null;
}

// ============================================================================
// Queue Service - Request/Response Types
// ============================================================================

/** Enqueue request */
export interface GrpcEnqueueRequest {
  queueName: string;
  /**
   * Payload as object (will be converted to google.protobuf.Struct). Values are
   * written as in JSON, the same as over REST: a Date as its ISO string, an
   * object with `toJSON()` as what that returns.
   */
  payload?: Record<string, unknown>;
  priority?: number;
  maxRetries?: number;
  timeoutSeconds?: number;
  /** When to run the job: a Date, an ISO 8601 string or a timestamp */
  scheduledAt?: GrpcTimestamp | Date | string;
  idempotencyKey?: string;
  tags?: Record<string, string>;
}

/** Enqueue response */
export interface GrpcEnqueueResponse {
  jobId: string;
  created: boolean;
}

/** Dequeue request */
export interface GrpcDequeueRequest {
  queueName: string;
  workerId: string;
  leaseDurationSecs?: number;
  batchSize?: number;
}

/** Dequeue response */
export interface GrpcDequeueResponse {
  jobs: GrpcJob[];
}

/** Complete request */
export interface GrpcCompleteRequest {
  jobId: string;
  workerId: string;
  /** Result as object (will be converted to google.protobuf.Struct) */
  result?: Record<string, unknown>;
  /**
   * Lease fencing token from the dequeued job (proto `lease_id`). Required: the
   * server rejects a settlement without it with INVALID_ARGUMENT.
   */
  leaseId: string;
}

/** Complete response */
export interface GrpcCompleteResponse {
  success: boolean;
}

/** Fail request */
export interface GrpcFailRequest {
  jobId: string;
  workerId: string;
  error: string;
  /**
   * Retry the job (until its `maxRetries` run out) instead of dead-lettering it
   * at once. Defaults to `true`, which the SDK sends explicitly, so servers
   * from before proto field 4 became `optional bool` (where an absent field
   * read as `false` and dead-lettered the job on its first failure) behave the
   * same. Pass `false` to dead-letter the job now, whatever `maxRetries` says:
   * the SDK puts `retry = false` on the wire with field presence.
   */
  retry?: boolean;
  /**
   * Lease fencing token from the dequeued job (proto `lease_id`). Required: the
   * server rejects a settlement without it with INVALID_ARGUMENT.
   */
  leaseId: string;
}

/** Fail response */
export interface GrpcFailResponse {
  success: boolean;
  willRetry?: boolean;
  nextRetryDelaySecs?: number;
}

/** Renew lease request */
export interface GrpcRenewLeaseRequest {
  jobId: string;
  workerId: string;
  /** New length of the lease in seconds from now (5-3600) */
  extensionSecs: number;
  /**
   * Lease fencing token from the dequeued job (proto `lease_id`). Required: the
   * server rejects a renewal without it with INVALID_ARGUMENT.
   */
  leaseId: string;
}

/** What `queue.renewLease()` takes */
export interface GrpcLeaseRenewal extends Omit<
  GrpcRenewLeaseRequest,
  "extensionSecs"
> {
  /**
   * New length of the lease in seconds from now (5-3600). Left out, the job
   * keeps the length of its current lease (older servers make it 300 seconds).
   */
  extensionSecs?: number;
}

/** Renew lease response */
export interface GrpcRenewLeaseResponse {
  success: boolean;
  newExpiresAt?: GrpcTimestamp | string | null;
}

/** Give a claimed job back */
export interface GrpcReleaseRequest {
  jobId: string;
  workerId: string;
  /** `leaseId` of the dequeued job */
  leaseId: string;
}

/** Release response */
export interface GrpcReleaseResponse {
  success: boolean;
}

/** Get job request */
export interface GrpcGetJobRequest {
  jobId: string;
}

/** Get job response */
export interface GrpcGetJobResponse {
  job?: GrpcJob | null;
}

/** Get queue stats request */
export interface GrpcGetQueueStatsRequest {
  queueName: string;
}

/**
 * Get queue stats response.
 *
 * The counters are int64 on the wire. The client returns them as numbers; only
 * a value above `Number.MAX_SAFE_INTEGER` would stay a decimal string.
 */
export interface GrpcGetQueueStatsResponse {
  queueName: string;
  pending: number | string;
  scheduled: number | string;
  processing: number | string;
  completed: number | string;
  failed: number | string;
  deadletter: number | string;
  total: number | string;
  maxAgeMs?: number | string | null;
}

/** Stream jobs request (server streaming) */
export interface GrpcStreamJobsRequest {
  queueName: string;
  workerId: string;
  leaseDurationSecs?: number;
}

// ============================================================================
// Bidirectional Streaming Types
// ============================================================================

/** Process request (for bidirectional streaming) */
export interface GrpcProcessRequest {
  dequeue?: GrpcDequeueRequest;
  complete?: GrpcCompleteRequest;
  fail?: GrpcFailRequest;
  renewLease?: GrpcRenewLeaseRequest;
}

/** Error response */
export interface GrpcErrorResponse {
  code: string;
  message: string;
}

/** Process response (for bidirectional streaming) */
export interface GrpcProcessResponse {
  job?: GrpcJob;
  complete?: GrpcCompleteResponse;
  fail?: GrpcFailResponse;
  renewLease?: GrpcRenewLeaseResponse;
  error?: GrpcErrorResponse;
}

// ============================================================================
// Worker Service Types
// ============================================================================

/** Register worker request */
export interface GrpcRegisterWorkerRequest {
  queueName: string;
  hostname?: string;
  workerType?: string;
  maxConcurrency?: number;
  version?: string;
  metadata?: Record<string, string>;
  /**
   * Stable worker id (proto `optional string worker_id = 7`): 1-128
   * characters, letters, digits, `-`, `_` and `.`.
   *
   * Send the same id after a restart and the server updates that worker
   * instead of adding one, so a restarting worker does not count twice against
   * the plan's worker limit. Omitted or empty: the server assigns a new id. Ids
   * belong to your organization (API 0.1.134+). Servers older than API 0.1.119 ignore the field.
   */
  workerId?: string;
}

/** Register worker response */
export interface GrpcRegisterWorkerResponse {
  workerId: string;
  leaseDurationSecs: number;
  heartbeatIntervalSecs: number;
}

/** Heartbeat request */
export interface GrpcHeartbeatRequest {
  workerId: string;
  currentJobs?: number;
  status?: string;
  metadata?: Record<string, string>;
}

/** Heartbeat response */
export interface GrpcHeartbeatResponse {
  acknowledged: boolean;
  shouldDrain?: boolean;
}

/** Deregister request */
export interface GrpcDeregisterRequest {
  workerId: string;
}

/** Deregister response */
export interface GrpcDeregisterResponse {
  success: boolean;
}

// ============================================================================
// gRPC Client Options
// ============================================================================

/** Options for creating a gRPC client */
export interface GrpcClientOptions {
  /** gRPC server address (host:port) */
  address: string;
  /** API key for authentication */
  apiKey: string;
  /** Use TLS (default: true for production, false for localhost) */
  useTls?: boolean;
  /** Custom channel credentials */
  credentials?: grpc.ChannelCredentials;
  /** Channel options */
  channelOptions?: grpc.ChannelOptions;
  /**
   * Deadline for unary gRPC calls in milliseconds (default: none, a call then
   * waits as long as the connection is up; `SpooledClient` passes its own
   * `timeout`). Streams are not bounded.
   */
  timeout?: number;
}

// ============================================================================
// Legacy types (backward compatibility)
// ============================================================================

/** @deprecated Use GrpcEnqueueRequest */
export type GrpcEnqueueJobParams = GrpcEnqueueRequest & {
  organizationId?: string;
};

/** @deprecated Use GrpcEnqueueResponse */
export type GrpcEnqueueJobResponse = GrpcEnqueueResponse;

/** @deprecated Use GrpcDequeueRequest */
export type GrpcDequeueJobParams = GrpcDequeueRequest & {
  organizationId?: string;
  leaseDurationSeconds?: number;
};

/** @deprecated Use GrpcDequeueResponse */
export interface GrpcDequeueJobResponse {
  job?: GrpcJob | null;
}

/** @deprecated Use GrpcCompleteRequest */
export type GrpcCompleteJobParams = GrpcCompleteRequest;

/** @deprecated Use GrpcCompleteResponse */
export type GrpcCompleteJobResponse = GrpcCompleteResponse;

/** @deprecated Use GrpcFailRequest */
export interface GrpcFailJobParams {
  jobId: string;
  workerId: string;
  errorMessage: string;
}

/** @deprecated Use GrpcFailResponse */
export type GrpcFailJobResponse = GrpcFailResponse;

/** @deprecated Use GrpcRenewLeaseRequest */
export interface GrpcRenewLeaseParams {
  jobId: string;
  workerId: string;
  leaseDurationSeconds: number;
}

/** @deprecated Use GrpcRenewLeaseResponse */
export interface GrpcRenewLeaseResponse_Legacy {
  renewed: boolean;
  newLeaseExpiresAt?: string | null;
}

/** @deprecated Use GrpcGetQueueStatsResponse */
export interface GrpcGetQueueStatsResponse_Legacy {
  queueName: string;
  pending: number;
  scheduled: number;
  processing: number;
  completed: number;
  failed: number;
  deadletter: number;
  total: number;
  maxAgeMs?: number | null;
}

/** @deprecated Use GrpcRegisterWorkerRequest */
export interface GrpcRegisterWorkerParams {
  workerId: string;
  organizationId?: string;
  queueNames: string[];
  maxConcurrentJobs?: number;
  hostname?: string;
  metadata?: Record<string, unknown> | string;
}

/** @deprecated Use GrpcRegisterWorkerResponse */
export interface GrpcRegisterWorkerResponse_Legacy {
  registered: boolean;
  heartbeatIntervalSeconds: number;
}

/** @deprecated Use GrpcHeartbeatRequest */
export interface GrpcHeartbeatParams {
  workerId: string;
  currentJobIds: string[];
  status: string;
}

/** @deprecated Use GrpcHeartbeatResponse */
export type GrpcHeartbeatResponse_Legacy = GrpcHeartbeatResponse;
