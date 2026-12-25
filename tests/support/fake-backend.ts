/**
 * A queue server in memory, behind `fetch`: leases that end, jobs that go back
 * to the queue, and a network that can fail in the ways that matter to a
 * worker. It uses the clock of the test, so fake timers drive the leases.
 */

import { vi } from "vitest";
import { SpooledClient } from "../../src/client.js";
import type { SpooledClientConfig } from "../../src/config.js";

export interface FakeJob {
  id: string;
  payload: unknown;
  status: "pending" | "processing" | "completed" | "deadletter";
  retryCount: number;
  maxRetries: number;
  timeoutSeconds: number;
  notBefore: number;
  leaseId?: string;
  leaseUntil?: number;
  workerId?: string;
  result?: unknown;
  error?: string;
}

/** How the network treats a request. */
type Network =
  | "up"
  /** The connection is refused. */
  | "refused"
  /** The request never gets an answer and never reaches the server. */
  | "silent"
  /** The server does its work, the answer gets lost. */
  | "answer lost";

type Answer = [
  status: number,
  body?: unknown,
  headers?: Record<string, string>,
];

const NOT_FOUND: Answer = [
  404,
  { code: "NOT_FOUND", message: "Resource not found" },
];
const LEASE_EXPIRED: Answer = [
  409,
  { code: "LEASE_EXPIRED", message: "Job lease expired" },
];

/** What `fetch` of Node.js throws when nothing listens at the address. */
export function connectionRefused(): TypeError {
  const cause = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:80"), {
    code: "ECONNREFUSED",
  });
  return new TypeError("fetch failed", { cause });
}

export class FakeBackend {
  readonly jobs = new Map<string, FakeJob>();
  readonly workers = new Map<string, { online: boolean }>();
  /** `POST /jobs/claim`, ... with the time it arrived, in ms since the start. */
  readonly requests: Array<{ at: number; path: string; body: any }> = [];
  /** Requests on the wire. */
  inFlight = 0;
  network: Network = "up";
  /** Overrides the answer for a path; `undefined` means the usual one. */
  // eslint-disable-next-line no-unused-vars -- names in a function type
  hook: (path: string, body: any) => Answer | Promise<Answer> | undefined =
    () => undefined;
  /**
   * How long a request is on its way, in ms (a large body on a slow line). Cut
   * off before that, it never arrives.
   */
  // eslint-disable-next-line no-unused-vars -- names in a function type
  travel: (path: string) => number = () => 0;
  /** Newer servers answer LEASE_EXPIRED for a job another worker holds, not 404. */
  leaseExpiredForLostJobs = false;
  private leases = 0;
  private readonly startedAt = Date.now();

  addJob(overrides: Partial<FakeJob> = {}): FakeJob {
    const job: FakeJob = {
      id: `job_${this.jobs.size + 1}`,
      payload: {},
      status: "pending",
      retryCount: 0,
      maxRetries: 3,
      timeoutSeconds: 0,
      notBefore: 0,
      ...overrides,
    };
    this.jobs.set(job.id, job);
    return job;
  }

  client(options: Partial<SpooledClientConfig> = {}): SpooledClient {
    return new SpooledClient({
      apiKey: "sk_test_123",
      baseUrl: "http://api.test",
      fetch: this.fetch,
      ...options,
    });
  }

  /** The times at which a path was requested. */
  times(path: string | RegExp): number[] {
    return this.requests
      .filter((r) =>
        typeof path === "string" ? r.path === path : path.test(r.path),
      )
      .map((r) => r.at);
  }

  readonly fetch = vi.fn(
    async (
      input: unknown,
      init?: Parameters<typeof fetch>[1],
    ): Promise<Response> => {
      const path = new URL(String(input)).pathname.replace("/api/v1", "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      this.requests.push({ at: Date.now() - this.startedAt, path, body });
      const { network } = this;
      this.inFlight++;
      try {
        if (network === "refused") throw connectionRefused();
        if (network === "silent") await this.never(init?.signal);
        const travel = this.travel(path);
        if (travel > 0) {
          await Promise.race([
            new Promise((resolve) => {
              if (Number.isFinite(travel)) setTimeout(resolve, travel);
            }),
            this.never(init?.signal),
          ]);
        }
        const answer = await Promise.race([
          (async () =>
            (await this.hook(path, body)) ?? this.answer(path, body))(),
          this.never(init?.signal),
        ]);
        if (network === "answer lost") throw new TypeError("fetch failed");
        const [status, json = {}, headers = {}] = answer as Answer;
        // Text is a page of something in front of the API.
        const page = typeof json === "string";
        return new Response(
          status === 204 ? null : page ? json : JSON.stringify(json),
          {
            status,
            headers: page
              ? { "Content-Type": "text/html", ...headers }
              : { "Content-Type": "application/json", ...headers },
          },
        );
      } finally {
        this.inFlight--;
      }
    },
  );

  private never(signal?: AbortSignal | null): Promise<never> {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason));
    });
  }

  /** The scheduler: takes back jobs whose lease ended (at most 10 s ago). */
  private sweep(): void {
    for (const job of this.jobs.values()) {
      if (job.status === "processing" && job.leaseUntil! + 5000 <= Date.now()) {
        this.release(job, "Lease expired (worker timeout)");
      }
    }
  }

  private release(job: FakeJob, error: string): void {
    job.status = job.retryCount < job.maxRetries ? "pending" : "deadletter";
    job.retryCount++;
    job.error = error;
    job.workerId = job.leaseId = job.leaseUntil = undefined;
  }

  private answer(path: string, body: any): Answer {
    this.sweep();
    const [, group, id, action] = path.split("/");
    if (path === "/workers/register") {
      const workerId = body.worker_id ?? `minted-${this.workers.size + 1}`;
      this.workers.set(workerId, { online: true });
      return [201, { id: workerId, heartbeat_interval_secs: 10 }];
    }
    if (group === "workers") {
      const worker = this.workers.get(id);
      if (!worker) return NOT_FOUND;
      worker.online = action === "heartbeat";
      return [action === "heartbeat" ? 200 : 204];
    }
    if (path === "/jobs/claim") {
      const due = [...this.jobs.values()].filter(
        (job) => job.status === "pending" && job.notBefore <= Date.now(),
      );
      const jobs = due.slice(0, body.limit).map((job) => {
        job.status = "processing";
        job.workerId = body.worker_id;
        job.leaseId = `lease_${++this.leases}`;
        job.leaseUntil = Date.now() + body.lease_duration_secs * 1000;
        return {
          id: job.id,
          queue_name: "q",
          payload: job.payload,
          retry_count: job.retryCount,
          max_retries: job.maxRetries,
          timeout_seconds: job.timeoutSeconds,
          lease_id: job.leaseId,
        };
      });
      return [200, { jobs }];
    }

    const job = this.jobs.get(id);
    if (!job) return NOT_FOUND;
    if (job.leaseId !== body.lease_id && this.leaseExpiredForLostJobs) {
      return LEASE_EXPIRED;
    }
    if (job.workerId !== body.worker_id) return NOT_FOUND;
    if (job.status !== "processing") {
      return [
        409,
        { code: "CONFLICT", message: `Job is already ${job.status}` },
      ];
    }
    if (job.leaseUntil! <= Date.now() || job.leaseId !== body.lease_id) {
      return LEASE_EXPIRED;
    }
    if (action === "release") {
      job.status = "pending";
      job.workerId = job.leaseId = job.leaseUntil = undefined;
    } else if (action === "heartbeat") {
      job.leaseUntil = Date.now() + body.lease_duration_secs * 1000;
    } else if (action === "complete") {
      job.status = "completed";
      job.result = body.result;
    } else {
      this.release(job, body.error);
      job.notBefore = Date.now() + 1000;
    }
    return [200, { success: true }];
  }
}
