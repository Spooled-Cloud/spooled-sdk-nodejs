/**
 * Jobs Resource
 *
 * Handles job operations including worker processing endpoints.
 */

import type {
  AttemptHistory,
  HttpClient,
  QueryParams,
  RequestOptions,
} from "../utils/http.js";
import {
  isAlreadyCompleted,
  isAlreadyFailed,
  isLeaseExpired,
} from "../utils/ack.js";
import { idSegment } from "../utils/path.js";
import { coerceFailureMessage } from "../utils/failure.js";
import { hasMoreFromHeaders, toQueryTimestamp } from "../utils/paging.js";
import type { ListPage } from "../types/common.js";
import type {
  Job,
  JobSummary,
  JobStats,
  CreateJobParams,
  CreateJobResult,
  JobHistoryEvent,
  JobHistoryParams,
  ListJobsParams,
  BatchJobStatus,
  ClaimJobsParams,
  ClaimJobsResult,
  CompleteJobParams,
  FailJobParams,
  ReleaseJobParams,
  JobHeartbeatParams,
  BoostPriorityResponse,
  BulkEnqueueParams,
  BulkEnqueueResponse,
  ListDlqParams,
  RetryDlqParams,
  RetryDlqResponse,
  PurgeDlqParams,
  PurgeDlqResponse,
} from "../types/jobs.js";

/** Default and largest page of `GET /jobs` and `GET /jobs/dlq`. */
const JOB_LIST_DEFAULT_LIMIT = 50;
const JOB_LIST_MAX_LIMIT = 100;
/** Default and largest page of `GET /jobs/{id}/history`. */
const JOB_HISTORY_DEFAULT_LIMIT = 100;
const JOB_HISTORY_MAX_LIMIT = 500;

/** DLQ operations */
export interface DlqOperations {
  /** List jobs in dead-letter queue */
  list(params?: ListDlqParams): Promise<JobSummary[]>;
  /**
   * List one page of the dead-letter queue with `hasMore` from the
   * `X-Has-More` header (API 0.1.122+).
   */
  listPage(params?: ListDlqParams): Promise<ListPage<JobSummary>>;
  /** Retry jobs from DLQ */
  retry(params: RetryDlqParams): Promise<RetryDlqResponse>;
  /** Purge jobs from DLQ */
  purge(params: PurgeDlqParams): Promise<PurgeDlqResponse>;
}

export class JobsResource {
  /** Dead-letter queue operations */
  readonly dlq: DlqOperations;

  constructor(private readonly http: HttpClient) {
    this.dlq = {
      list: this.listDlq.bind(this),
      listPage: this.listDlqPage.bind(this),
      retry: this.retryDlq.bind(this),
      purge: this.purgeDlq.bind(this),
    };
  }

  /**
   * Create a new job
   */
  async create(params: CreateJobParams): Promise<CreateJobResult> {
    // With an idempotency key the server returns the existing job for a replay
    // (`created: false`), so a network error or 5xx can be retried safely.
    return this.http.post<CreateJobResult>("/jobs", params, {
      idempotent: params.idempotencyKey ? true : undefined,
    });
  }

  /**
   * Create a job and return the full job object
   */
  async createAndGet(params: CreateJobParams): Promise<Job> {
    const result = await this.create(params);
    return this.get(result.id);
  }

  /**
   * List jobs with optional filtering
   *
   * `status` takes one status or several, and `q`, `jobType`, `createdAfter`
   * and `createdBefore` filter on the server (API 0.1.122+). Use
   * {@link JobsResource.listPage} to also learn whether another page follows.
   */
  async list(params?: ListJobsParams): Promise<JobSummary[]> {
    return (await this.listPage(params)).data;
  }

  /**
   * List one page of jobs with `hasMore` from the `X-Has-More` header
   * (API 0.1.122+). Takes the same filters as {@link JobsResource.list}.
   *
   * @example
   * ```typescript
   * let offset = 0;
   * for (;;) {
   *   const page = await client.jobs.listPage({
   *     status: ["failed", "deadletter"],
   *     createdAfter: new Date(Date.now() - 86_400_000),
   *     limit: 100,
   *     offset,
   *   });
   *   handle(page.data);
   *   if (!page.hasMore) break;
   *   offset += page.data.length;
   * }
   * ```
   */
  async listPage(params?: ListJobsParams): Promise<ListPage<JobSummary>> {
    return this.listSummaries("/jobs", params);
  }

  /**
   * Get a job by ID
   */
  async get(id: string): Promise<Job> {
    const job = await this.http.get<Job>(`/jobs/${idSegment(id, "job id")}`);
    return withJobType(job);
  }

  /**
   * Cancel a pending or scheduled job
   */
  async cancel(id: string): Promise<void> {
    await this.http.delete(`/jobs/${idSegment(id, "job id")}`);
  }

  /**
   * Retry a failed or dead-lettered job
   */
  async retry(id: string): Promise<Job> {
    const job = await this.http.post<Job>(
      `/jobs/${idSegment(id, "job id")}/retry`,
    );
    return withJobType(job);
  }

  /**
   * Boost job priority
   */
  async boostPriority(
    id: string,
    priority: number,
  ): Promise<BoostPriorityResponse> {
    return this.http.put<BoostPriorityResponse>(
      `/jobs/${idSegment(id, "job id")}/priority`,
      {
        priority,
      },
    );
  }

  /**
   * Get the recorded lifecycle events of a job (`GET /jobs/{id}/history`,
   * API 0.1.122+), oldest first unless `order: "desc"`.
   *
   * The history is sparse: the server records REST claims (`processing`),
   * completions (`completed`) and failures (`retry_scheduled`,
   * `deadlettered`) and the scheduler's dead-letter sweeps, so a job settled
   * over gRPC may have few or no events. An unknown job is a `NotFoundError`.
   */
  async history(
    id: string,
    params?: JobHistoryParams,
  ): Promise<JobHistoryEvent[]> {
    return (await this.historyPage(id, params)).data;
  }

  /**
   * One page of {@link JobsResource.history} with `hasMore` from the
   * `X-Has-More` header. `limit` defaults to 100 (at most 500).
   */
  async historyPage(
    id: string,
    params?: JobHistoryParams,
  ): Promise<ListPage<JobHistoryEvent>> {
    const response = await this.http.request<JobHistoryEvent[]>(
      `/jobs/${idSegment(id, "job id")}/history`,
      {
        method: "GET",
        params: {
          order: params?.order,
          limit: params?.limit,
          offset: params?.offset,
        },
      },
    );
    const data = response.data ?? [];
    return {
      data,
      hasMore: hasMoreFromHeaders(
        response.headers,
        data.length,
        params?.limit,
        JOB_HISTORY_DEFAULT_LIMIT,
        JOB_HISTORY_MAX_LIMIT,
      ),
    };
  }

  /**
   * Get job statistics, of all queues or of one
   */
  async getStats(params?: { queueName?: string }): Promise<JobStats> {
    return this.http.get<JobStats>("/jobs/stats", {
      params: { queueName: params?.queueName },
    });
  }

  /**
   * Get status of multiple jobs at once
   */
  async batchStatus(ids: string[]): Promise<BatchJobStatus[]> {
    if (ids.length === 0) {
      return [];
    }
    if (ids.length > 100) {
      throw new Error("Maximum 100 job IDs allowed per request");
    }
    return this.http.get<BatchJobStatus[]>("/jobs/status", {
      params: { ids: ids.join(",") },
    });
  }

  /**
   * Bulk enqueue multiple jobs
   */
  async bulkEnqueue(params: BulkEnqueueParams): Promise<BulkEnqueueResponse> {
    return this.http.post<BulkEnqueueResponse>("/jobs/bulk", params);
  }

  // Worker processing endpoints

  /**
   * Claim jobs for worker processing
   */
  async claim(
    params: ClaimJobsParams,
    options?: RequestOptions,
  ): Promise<ClaimJobsResult> {
    return this.http.post<ClaimJobsResult>("/jobs/claim", params, options);
  }

  /**
   * Complete a job (worker ack)
   *
   * Lease-fenced and idempotent on the server, so a network error, timeout or
   * 5xx is retried: a lost ack would otherwise re-run a finished job. When the
   * retry learns that the first request had worked after all, the call
   * succeeds. It is sent even while the circuit breaker is open.
   */
  async complete(
    id: string,
    params: CompleteJobParams,
    options?: RequestOptions,
  ): Promise<{ success: boolean }> {
    return this.ack(
      `/jobs/${idSegment(id, "job id")}/complete`,
      params,
      isAlreadyCompleted,
      options,
    );
  }

  /**
   * Fail a job (worker nack)
   *
   * `params.error` is made acceptable first: empty text becomes "Job failed" and
   * text over 4096 bytes, the most the API stores, is cut and marked.
   * Retried like {@link JobsResource.complete}.
   */
  async fail(
    id: string,
    params: FailJobParams,
    options?: RequestOptions,
  ): Promise<{ success: boolean; error?: string }> {
    return this.ack(
      `/jobs/${idSegment(id, "job id")}/fail`,
      { ...params, error: coerceFailureMessage(params.error) },
      isAlreadyFailed,
      options,
    );
  }

  /**
   * Give a claimed job back, for a worker that stops before it has started on
   * it (API 0.1.134+). The job can be claimed again at once and no retry is
   * counted.
   *
   * Rejects with a `ConflictError` (`LEASE_EXPIRED`) when this worker does not
   * hold the job any more, and with a `NotFoundError` for an unknown job or an
   * older server. Retried like {@link JobsResource.complete}.
   *
   * @example
   * ```typescript
   * const { jobs } = await client.jobs.claim({ queueName: "emails", workerId });
   * for (const job of jobs) {
   *   await client.jobs.release(job.id, { workerId, leaseId: job.leaseId! });
   * }
   * ```
   */
  async release(
    id: string,
    params: ReleaseJobParams,
    options?: RequestOptions,
  ): Promise<{ success: boolean }> {
    // A lost answer and then "you do not hold it": the first try gave it back.
    return this.ack(
      `/jobs/${idSegment(id, "job id")}/release`,
      params,
      isLeaseExpired,
      options,
    );
  }

  /**
   * Extend job lease (heartbeat)
   *
   * Retried like {@link JobsResource.complete}: with the default 30 s lease and
   * 15 s heartbeat, one lost heartbeat leaves no slack.
   */
  async heartbeat(
    id: string,
    params: JobHeartbeatParams,
    options?: RequestOptions,
  ): Promise<{ success: boolean }> {
    return this.http.post<{ success: boolean }>(
      `/jobs/${idSegment(id, "job id")}/heartbeat`,
      params,
      { ...options, idempotent: true, skipCircuitBreaker: true },
    );
  }

  /** Send a complete or fail, and recognise one that an earlier attempt made. */
  private async ack(
    path: string,
    body: unknown,
    isAlreadyRecorded: (error: unknown) => boolean,
    options?: RequestOptions,
  ): Promise<{ success: boolean }> {
    const history: AttemptHistory = {};
    try {
      return await this.http.post<{ success: boolean }>(path, body, {
        ...options,
        idempotent: true,
        skipCircuitBreaker: true,
        history,
      });
    } catch (error) {
      if (history.unanswered && isAlreadyRecorded(error)) {
        return { success: true };
      }
      throw error;
    }
  }

  // DLQ operations (private implementations)

  private async listDlq(params?: ListDlqParams): Promise<JobSummary[]> {
    return (await this.listDlqPage(params)).data;
  }

  private async listDlqPage(
    params?: ListDlqParams,
  ): Promise<ListPage<JobSummary>> {
    return this.listSummaries("/jobs/dlq", params);
  }

  private async listSummaries(
    path: string,
    params?: ListJobsParams | ListDlqParams,
  ): Promise<ListPage<JobSummary>> {
    const response = await this.http.request<JobSummary[]>(path, {
      method: "GET",
      params: jobListQuery(params),
    });
    const rows = response.data ?? [];
    return {
      data: rows.map((row) => ({
        ...row,
        jobType: row.jobType ?? jobTypeFromPayload(row),
      })),
      hasMore: hasMoreFromHeaders(
        response.headers,
        rows.length,
        params?.limit,
        JOB_LIST_DEFAULT_LIMIT,
        JOB_LIST_MAX_LIMIT,
      ),
    };
  }

  private async retryDlq(params: RetryDlqParams): Promise<RetryDlqResponse> {
    return this.http.post<RetryDlqResponse>("/jobs/dlq/retry", params);
  }

  private async purgeDlq(params: PurgeDlqParams): Promise<PurgeDlqResponse> {
    return this.http.post<PurgeDlqResponse>("/jobs/dlq/purge", params);
  }
}

/**
 * Query string of a job list: a status list becomes `a,b` and a `Date` an
 * ISO 8601 string (`String(date)` is not RFC 3339 and the API answers 400).
 * Keys the types do not know are passed through as before.
 */
function jobListQuery(
  params?: ListJobsParams | ListDlqParams,
): QueryParams | undefined {
  if (!params) {
    return undefined;
  }
  const { status, createdAfter, createdBefore, ...rest } =
    params as ListJobsParams;
  let statusParam: string | undefined;
  if (typeof status === "string") {
    statusParam = status;
  } else if (status && status.length > 0) {
    statusParam = status.join(",");
  }
  return {
    ...(rest as QueryParams),
    status: statusParam,
    createdAfter: toQueryTimestamp(createdAfter),
    createdBefore: toQueryTimestamp(createdBefore),
  };
}

function withJobType<T extends { jobType?: string; payload?: unknown }>(
  job: T,
): T {
  return {
    ...job,
    jobType: job.jobType ?? jobTypeFromPayload(job) ?? undefined,
  };
}

function jobTypeFromPayload(row: {
  jobType?: string;
  payload?: unknown;
}): string | undefined {
  if (typeof row.jobType === "string" && row.jobType !== "") {
    return row.jobType;
  }
  const payload = row.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const rec = payload as { jobType?: unknown; job_type?: unknown };
  for (const value of [rec.jobType, rec.job_type]) {
    if (typeof value === "string" && value !== "") {
      return value;
    }
  }
  return undefined;
}
