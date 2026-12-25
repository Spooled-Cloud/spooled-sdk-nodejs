/**
 * gRPC Client
 *
 * Real gRPC client using @grpc/grpc-js for HTTP/2 + Protobuf communication.
 * Supports unary calls, server streaming, and bidirectional streaming.
 */

import * as grpc from "@grpc/grpc-js";
import { loadProtoDefinition } from "./loader.js";
import {
  decodeJob,
  decodeQueueStats,
  encodeCompleteRequest,
  encodeEnqueueRequest,
  encodeFailRequest,
} from "./encode.js";
import {
  createJobStream,
  createProcessJobsStream,
  type JobStream,
  type ProcessJobsStream,
  type StreamOptions,
} from "./streaming.js";
import type {
  GrpcClientOptions,
  GrpcEnqueueRequest,
  GrpcEnqueueResponse,
  GrpcDequeueRequest,
  GrpcDequeueResponse,
  GrpcCompleteRequest,
  GrpcCompleteResponse,
  GrpcFailRequest,
  GrpcFailResponse,
  GrpcLeaseRenewal,
  GrpcRenewLeaseResponse,
  GrpcReleaseRequest,
  GrpcReleaseResponse,
  GrpcGetJobRequest,
  GrpcGetJobResponse,
  GrpcGetQueueStatsRequest,
  GrpcGetQueueStatsResponse,
  GrpcStreamJobsRequest,
  GrpcRegisterWorkerRequest,
  GrpcRegisterWorkerResponse,
  GrpcHeartbeatRequest,
  GrpcHeartbeatResponse,
  GrpcDeregisterRequest,
  GrpcDeregisterResponse,
  GrpcProcessRequest,
  GrpcProcessResponse,
  GrpcJob,
} from "./types.js";
import {
  AuthenticationError,
  AuthorizationError,
  ConflictError,
  NetworkError,
  NotFoundError,
  PayloadTooLargeError,
  RateLimitError,
  ServerError,
  TimeoutError,
  ValidationError,
} from "../errors.js";

// Type definitions for dynamic gRPC clients
type UnaryCallback<T> = (error: grpc.ServiceError | null, response: T) => void;
type UnaryMethod<TReq, TRes> = {
  (request: TReq, metadata: grpc.Metadata, callback: UnaryCallback<TRes>): void;
  (
    request: TReq,
    metadata: grpc.Metadata,
    options: grpc.CallOptions,
    callback: UnaryCallback<TRes>,
  ): void;
};

interface QueueServiceClient extends grpc.Client {
  Enqueue: UnaryMethod<GrpcEnqueueRequest, GrpcEnqueueResponse>;
  Dequeue: UnaryMethod<GrpcDequeueRequest, GrpcDequeueResponse>;
  Complete: UnaryMethod<GrpcCompleteRequest, GrpcCompleteResponse>;
  Fail: UnaryMethod<GrpcFailRequest, GrpcFailResponse>;
  RenewLease: UnaryMethod<GrpcLeaseRenewal, GrpcRenewLeaseResponse>;
  Release: UnaryMethod<GrpcReleaseRequest, GrpcReleaseResponse>;
  GetJob: UnaryMethod<GrpcGetJobRequest, GrpcGetJobResponse>;
  GetQueueStats: UnaryMethod<
    GrpcGetQueueStatsRequest,
    GrpcGetQueueStatsResponse
  >;
  StreamJobs(
    request: GrpcStreamJobsRequest,
    metadata: grpc.Metadata,
  ): grpc.ClientReadableStream<GrpcJob>;
  ProcessJobs(
    metadata: grpc.Metadata,
  ): grpc.ClientDuplexStream<GrpcProcessRequest, GrpcProcessResponse>;
}

interface WorkerServiceClient extends grpc.Client {
  Register: UnaryMethod<GrpcRegisterWorkerRequest, GrpcRegisterWorkerResponse>;
  Heartbeat: UnaryMethod<GrpcHeartbeatRequest, GrpcHeartbeatResponse>;
  Deregister: UnaryMethod<GrpcDeregisterRequest, GrpcDeregisterResponse>;
}

/**
 * Wrap a callback-based gRPC call in a Promise
 */
function promisify<TReq, TRes>(
  client: grpc.Client,
  method: UnaryMethod<TReq, TRes>,
  request: TReq,
  metadata: grpc.Metadata,
  timeoutMs?: number,
): Promise<TRes> {
  return new Promise((resolve, reject) => {
    const callback: UnaryCallback<TRes> = (error, response) => {
      if (error) {
        reject(mapGrpcError(error, timeoutMs));
      } else {
        resolve(response);
      }
    };

    method.call(
      client,
      request,
      metadata,
      createUnaryCallOptions(timeoutMs),
      callback,
    );
  });
}

/**
 * Text of a unary lease loss. The server sends these exact strings and no
 * error code (`classify_worker_miss_status`). gRPC's own Error.message is
 * `"<code> FAILED_PRECONDITION: <details>"`, so a missing `details` still
 * matches after that prefix is stripped.
 */
const LEASE_EXPIRED_MESSAGE = "lease expired";
const LEASE_MISMATCH_MESSAGE =
  "lease_id does not match the job's current lease; this worker no longer holds it";

function isLeaseLossMessage(message: string): boolean {
  const text = message
    .trim()
    .toLowerCase()
    .replace(/^\d+\s+[a-z_]+:\s+/, "");
  return text === LEASE_EXPIRED_MESSAGE || text === LEASE_MISMATCH_MESSAGE;
}

/** Seconds from a `retry-after` trailer, if the status carries one. */
function grpcRetryAfter(error: grpc.ServiceError): number | undefined {
  const value = error.metadata?.get?.("retry-after")?.[0];
  if (value === undefined) {
    return undefined;
  }
  const seconds = Number(value.toString());
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined;
}

function createUnaryCallOptions(timeoutMs?: number): grpc.CallOptions {
  if (timeoutMs === undefined || timeoutMs === Infinity) {
    return {};
  }
  return { deadline: new Date(Date.now() + timeoutMs) };
}

/** The server's over-size payload message on Enqueue ("payload size limit reached (X/Y) on plan …"). */
const PAYLOAD_SIZE_MESSAGE = /\bpayload size limit\b/i;

function mapGrpcError(error: grpc.ServiceError, timeoutMs?: number): Error {
  const message = error.details || error.message || "gRPC request failed";

  switch (error.code) {
    case grpc.status.DEADLINE_EXCEEDED:
      return new TimeoutError(message, timeoutMs ?? 0);
    case grpc.status.UNAUTHENTICATED:
      return new AuthenticationError(message, "AUTHENTICATION_FAILED");
    case grpc.status.PERMISSION_DENIED:
      return new AuthorizationError(message, "ACCESS_DENIED");
    case grpc.status.NOT_FOUND:
      return new NotFoundError(message, "NOT_FOUND");
    case grpc.status.INVALID_ARGUMENT:
    case grpc.status.OUT_OF_RANGE:
      return new ValidationError(message, "VALIDATION_ERROR");
    case grpc.status.ALREADY_EXISTS:
    case grpc.status.ABORTED:
      return new ConflictError(message, "CONFLICT");
    case grpc.status.FAILED_PRECONDITION:
      // Unary Complete, Fail, and RenewLease report a lost or mismatched
      // lease as FAILED_PRECONDITION with the message only ("Lease expired",
      // or the REST lease-mismatch text). REST answers those with 409
      // LEASE_EXPIRED, which is what makes the worker stop the handler and
      // skip the ack. Other failed preconditions ("Job is already completed")
      // stay a plain conflict.
      return new ConflictError(
        message,
        isLeaseLossMessage(message) ? "LEASE_EXPIRED" : "CONFLICT",
      );
    case grpc.status.RESOURCE_EXHAUSTED: {
      // An over-size payload ("payload size limit reached (X/Y) on plan
      // free") is a plan cap too, but REST answers it with 413
      // PAYLOAD_TOO_LARGE, so it gets that error rather than a quota.
      if (PAYLOAD_SIZE_MESSAGE.test(message)) {
        return new PayloadTooLargeError(message, "PAYLOAD_TOO_LARGE");
      }
      const retryAfter = grpcRetryAfter(error);
      const info = retryAfter === undefined ? {} : { retryAfter };
      // Plan caps ("Daily job limit reached", "queues limit reached (1/1)")
      // share RESOURCE_EXHAUSTED with per-second rate limits. REST reports a
      // cap as 429 code QUOTA_EXCEEDED, so give it the same code here
      // (`isQuota` holds the detection rule: a "limit reached" message and no
      // retry delay).
      const limited = new RateLimitError(message, "RATE_LIMIT_EXCEEDED", info);
      return limited.isQuota
        ? new RateLimitError(message, "QUOTA_EXCEEDED", info)
        : limited;
    }
    case grpc.status.UNAVAILABLE:
    case grpc.status.CANCELLED:
      return new NetworkError(message, error);
    case grpc.status.UNIMPLEMENTED:
      // An older server, or not a Spooled server: trying again changes nothing.
      return new ServerError(message, 501, "GRPC_UNIMPLEMENTED");
    default:
      if (error.code >= grpc.status.INTERNAL) {
        return new ServerError(message, 500, "GRPC_SERVER_ERROR");
      }
      return new ServerError(message, 500, "GRPC_ERROR");
  }
}

/** Host part of a `host:port` address, including bracketed IPv6 (`[::1]:50051`). */
function grpcHost(address: string): string {
  if (address.startsWith("[")) {
    const end = address.indexOf("]");
    return end === -1 ? address : address.slice(1, end);
  }
  // A bare IPv6 literal has several colons and no port to strip.
  return address.split(":").length > 2 ? address : address.split(":")[0];
}

/**
 * Determine if TLS should be used based on address
 */
function shouldUseTls(address: string, explicitTls?: boolean): boolean {
  if (explicitTls !== undefined) {
    return explicitTls;
  }
  // Default to insecure for localhost/127.0.0.1
  const host = grpcHost(address).toLowerCase();
  return host !== "localhost" && host !== "127.0.0.1" && host !== "::1";
}

/**
 * Queue operations for the gRPC client
 */
export class GrpcQueueOperations {
  private readonly openStreams = new Set<{ cancel(): void }>();

  constructor(
    private readonly client: QueueServiceClient,
    private readonly metadata: grpc.Metadata,
    private readonly timeoutMs?: number,
  ) {}

  /**
   * Enqueue a new job
   */
  async enqueue(params: GrpcEnqueueRequest): Promise<GrpcEnqueueResponse> {
    return promisify(
      this.client,
      this.client.Enqueue,
      encodeEnqueueRequest(params),
      this.metadata,
      this.timeoutMs,
    );
  }

  /**
   * Dequeue a job (for workers)
   */
  async dequeue(params: GrpcDequeueRequest): Promise<GrpcDequeueResponse> {
    const response = await promisify(
      this.client,
      this.client.Dequeue,
      params,
      this.metadata,
      this.timeoutMs,
    );
    return { ...response, jobs: response.jobs.map(decodeJob) };
  }

  /**
   * Complete a job successfully
   */
  async complete(params: GrpcCompleteRequest): Promise<GrpcCompleteResponse> {
    return promisify(
      this.client,
      this.client.Complete,
      encodeCompleteRequest(params),
      this.metadata,
      this.timeoutMs,
    );
  }

  /**
   * Fail a job
   */
  async fail(params: GrpcFailRequest): Promise<GrpcFailResponse> {
    return promisify(
      this.client,
      this.client.Fail,
      encodeFailRequest(params),
      this.metadata,
      this.timeoutMs,
    );
  }

  /**
   * Renew a job's lease
   */
  async renewLease(params: GrpcLeaseRenewal): Promise<GrpcRenewLeaseResponse> {
    return promisify(
      this.client,
      this.client.RenewLease,
      params,
      this.metadata,
      this.timeoutMs,
    );
  }

  /**
   * Give a claimed job back, for a worker that stops before it has started on
   * it (API 0.1.134+). The job can be claimed again at once and no retry is
   * counted.
   *
   * Rejects with a `ConflictError` (`LEASE_EXPIRED`) when this worker does not
   * hold the job any more, and with a `ServerError` (`GRPC_UNIMPLEMENTED`) from
   * an older server.
   *
   * @example
   * ```typescript
   * await client.grpc.queue.release({
   *   jobId: job.id,
   *   workerId: "worker-1",
   *   leaseId: job.leaseId!,
   * });
   * ```
   */
  async release(params: GrpcReleaseRequest): Promise<GrpcReleaseResponse> {
    return promisify(
      this.client,
      this.client.Release,
      params,
      this.metadata,
      this.timeoutMs,
    );
  }

  /**
   * Get a job by ID
   */
  async getJob(jobId: string): Promise<GrpcGetJobResponse> {
    const response = await promisify(
      this.client,
      this.client.GetJob,
      { jobId },
      this.metadata,
      this.timeoutMs,
    );
    return {
      ...response,
      job: response.job ? decodeJob(response.job) : response.job,
    };
  }

  /**
   * Get queue statistics
   */
  async getQueueStats(queueName: string): Promise<GrpcGetQueueStatsResponse> {
    const response = await promisify(
      this.client,
      this.client.GetQueueStats,
      { queueName },
      this.metadata,
      this.timeoutMs,
    );
    return decodeQueueStats(response);
  }

  /**
   * Stream jobs from a queue (server-side streaming)
   *
   * @example
   * ```typescript
   * const stream = client.grpc.queue.streamJobs({
   *   queueName: 'my-queue',
   *   workerId: 'worker-1',
   * });
   *
   * for await (const job of stream) {
   *   console.log('Received job:', job.id);
   * }
   * ```
   *
   * The server sends the next job when this one is settled. Leaving the loop
   * early cancels the call; another loop over the same stream makes a new one.
   */
  streamJobs(
    params: GrpcStreamJobsRequest,
    options?: StreamOptions,
  ): JobStream {
    const call = () => this.client.StreamJobs(params, this.metadata);
    const stream = createJobStream(
      call(),
      options,
      () => this.openStreams.delete(stream),
      () => {
        this.openStreams.add(stream);
        return call();
      },
    );
    this.openStreams.add(stream);
    return stream;
  }

  /**
   * Open a bidirectional stream for processing jobs
   *
   * @example
   * ```typescript
   * const stream = client.grpc.queue.processJobs();
   *
   * // Request jobs
   * stream.send({ dequeue: { queueName: 'my-queue', workerId: 'worker-1' } });
   *
   * // Process responses
   * for await (const response of stream.receive()) {
   *   if (response.complete) break; // or ask for the next job
   *   if (response.job) {
   *     // Process the job
   *     stream.send({
   *       complete: {
   *         jobId: response.job.id,
   *         workerId: 'worker-1',
   *         leaseId: response.job.leaseId!,
   *       },
   *     });
   *   }
   * }
   *
   * stream.end();
   * ```
   */
  processJobs(options?: StreamOptions): ProcessJobsStream {
    const call = this.client.ProcessJobs(this.metadata);
    const stream = createProcessJobsStream(call, options, () =>
      this.openStreams.delete(stream),
    );
    this.openStreams.add(stream);
    return stream;
  }

  /**
   * Cancel every open stream; their loops end without an error.
   *
   * @internal
   */
  cancelStreams(): void {
    for (const stream of [...this.openStreams]) {
      stream.cancel();
    }
    this.openStreams.clear();
  }
}

/**
 * Worker operations for the gRPC client
 */
export class GrpcWorkerOperations {
  constructor(
    private readonly client: WorkerServiceClient,
    private readonly metadata: grpc.Metadata,
    private readonly timeoutMs?: number,
  ) {}

  /**
   * Register a new worker
   */
  async register(
    params: GrpcRegisterWorkerRequest,
  ): Promise<GrpcRegisterWorkerResponse> {
    return promisify(
      this.client,
      this.client.Register,
      params,
      this.metadata,
      this.timeoutMs,
    );
  }

  /**
   * Send heartbeat
   */
  async heartbeat(
    params: GrpcHeartbeatRequest,
  ): Promise<GrpcHeartbeatResponse> {
    return promisify(
      this.client,
      this.client.Heartbeat,
      params,
      this.metadata,
      this.timeoutMs,
    );
  }

  /**
   * Deregister a worker
   */
  async deregister(workerId: string): Promise<GrpcDeregisterResponse> {
    return promisify(
      this.client,
      this.client.Deregister,
      { workerId },
      this.metadata,
      this.timeoutMs,
    );
  }
}

/**
 * Spooled gRPC Client
 *
 * Real gRPC client for high-performance job queue operations.
 *
 * @example
 * ```typescript
 * const client = new SpooledGrpcClient({
 *   address: 'grpc.spooled.cloud:443',
 *   apiKey: 'sk_live_...',
 * });
 *
 * // Enqueue a job
 * const { jobId } = await client.queue.enqueue({
 *   queueName: 'my-queue',
 *   payload: { message: 'Hello!' },
 * });
 *
 * // Stream jobs
 * for await (const job of client.queue.streamJobs({
 *   queueName: 'my-queue',
 *   workerId: 'worker-1',
 * })) {
 *   console.log('Job:', job);
 * }
 * ```
 */
export class SpooledGrpcClient {
  private readonly queueClient: QueueServiceClient;
  private readonly workerClient: WorkerServiceClient;
  private readonly metadata: grpc.Metadata;

  /** Queue operations */
  readonly queue: GrpcQueueOperations;

  /** Worker operations */
  readonly workers: GrpcWorkerOperations;

  constructor(options: GrpcClientOptions) {
    const { address, apiKey, useTls, credentials, channelOptions, timeout } =
      options;

    // Create credentials
    const creds =
      credentials ??
      (shouldUseTls(address, useTls)
        ? grpc.credentials.createSsl()
        : grpc.credentials.createInsecure());

    // Create metadata with API key
    this.metadata = new grpc.Metadata();
    this.metadata.add("x-api-key", apiKey);

    // Load proto definition
    const proto = loadProtoDefinition();

    // Create service clients
    this.queueClient = new proto.spooled.v1.QueueService(
      address,
      creds,
      channelOptions,
    ) as unknown as QueueServiceClient;

    this.workerClient = new proto.spooled.v1.WorkerService(
      address,
      creds,
      channelOptions,
    ) as unknown as WorkerServiceClient;

    // Initialize operation namespaces
    this.queue = new GrpcQueueOperations(
      this.queueClient,
      this.metadata,
      timeout,
    );
    this.workers = new GrpcWorkerOperations(
      this.workerClient,
      this.metadata,
      timeout,
    );
  }

  /**
   * Close all gRPC connections. Open streams are cancelled: their loops end
   * without an error.
   */
  close(): void {
    this.queue.cancelStreams();
    this.queueClient.close();
    this.workerClient.close();
  }

  /**
   * Wait for the clients to be ready
   */
  async waitForReady(deadline?: Date): Promise<void> {
    const d = deadline ?? new Date(Date.now() + 10000);
    await Promise.all([
      new Promise<void>((resolve, reject) => {
        this.queueClient.waitForReady(d, (error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
      new Promise<void>((resolve, reject) => {
        this.workerClient.waitForReady(d, (error) => {
          if (error) reject(error);
          else resolve();
        });
      }),
    ]);
  }

  /**
   * Get the current connection state
   */
  getState(tryToConnect?: boolean): grpc.connectivityState {
    return this.queueClient
      .getChannel()
      .getConnectivityState(tryToConnect ?? false);
  }
}
