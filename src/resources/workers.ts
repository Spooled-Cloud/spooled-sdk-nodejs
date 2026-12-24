/**
 * Workers Resource
 *
 * Handles worker registration and management.
 */

import type { HttpClient, RequestOptions } from "../utils/http.js";
import { idSegment } from "../utils/path.js";
import type {
  Worker,
  WorkerSummary,
  RegisterWorkerParams,
  RegisterWorkerResponse,
  WorkerHeartbeatParams,
} from "../types/workers.js";

export class WorkersResource {
  constructor(private readonly http: HttpClient) {}

  /**
   * List all workers
   */
  async list(): Promise<WorkerSummary[]> {
    return this.http.get<WorkerSummary[]>("/workers");
  }

  /**
   * Get a worker by ID
   */
  async get(id: string): Promise<Worker> {
    return this.http.get<Worker>(`/workers/${idSegment(id, "worker id")}`);
  }

  /**
   * Register a new worker
   *
   * With a `workerId` registration is an upsert, so network errors, timeouts
   * and 5xx are retried.
   */
  async register(
    params: RegisterWorkerParams,
    options?: RequestOptions,
  ): Promise<RegisterWorkerResponse> {
    return this.http.post<RegisterWorkerResponse>("/workers/register", params, {
      ...options,
      idempotent: params.workerId ? true : undefined,
    });
  }

  /**
   * Send worker heartbeat
   *
   * Idempotent on the server, so network errors, timeouts and 5xx are retried.
   * It is sent even while the circuit breaker is open.
   */
  async heartbeat(
    id: string,
    params: WorkerHeartbeatParams,
    options?: RequestOptions,
  ): Promise<void> {
    await this.http.post(
      `/workers/${idSegment(id, "worker id")}/heartbeat`,
      params,
      { ...options, idempotent: true, skipCircuitBreaker: true },
    );
  }

  /**
   * Deregister a worker
   */
  async deregister(id: string, options?: RequestOptions): Promise<void> {
    await this.http.post(
      `/workers/${idSegment(id, "worker id")}/deregister`,
      undefined,
      options,
    );
  }
}
