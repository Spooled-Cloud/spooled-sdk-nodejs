/**
 * Workers Resource
 *
 * Handles worker registration and management.
 */

import type { HttpClient, RequestOptions } from "../utils/http.js";
import { HAS_MORE_HEADER } from "../utils/paging.js";
import { idSegment } from "../utils/path.js";
import type { ListPage } from "../types/common.js";
import type {
  Worker,
  WorkerSummary,
  RegisterWorkerParams,
  RegisterWorkerResponse,
  WorkerHeartbeatParams,
  ListWorkersParams,
} from "../types/workers.js";

export class WorkersResource {
  constructor(private readonly http: HttpClient) {}

  /**
   * List workers, those that report first, at most 100 in one call.
   * {@link WorkersResource.listPage} tells whether there are more.
   */
  async list(params?: ListWorkersParams): Promise<WorkerSummary[]> {
    return (await this.listPage(params)).data;
  }

  /**
   * List one page of workers with `hasMore` from the `X-Has-More` header. The
   * next page starts at `offset + data.length`.
   *
   * A server older than API 0.1.135 has no paging: it sends the first 100
   * whatever `params` say, and no such header, so `hasMore` is then `false`.
   */
  async listPage(params?: ListWorkersParams): Promise<ListPage<WorkerSummary>> {
    const response = await this.http.request<WorkerSummary[]>("/workers", {
      method: "GET",
      params: { limit: params?.limit, offset: params?.offset },
    });
    const more = response.headers.get(HAS_MORE_HEADER);
    return {
      data: response.data ?? [],
      hasMore: more?.trim().toLowerCase() === "true",
    };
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
   *
   * It is sent even while the circuit breaker is open.
   */
  async deregister(id: string, options?: RequestOptions): Promise<void> {
    await this.http.post(
      `/workers/${idSegment(id, "worker id")}/deregister`,
      undefined,
      // A worker that is offline already stays so. One that stops right after an
      // outage would keep its place in the plan's worker limit.
      { ...options, idempotent: true, skipCircuitBreaker: true },
    );
  }
}
