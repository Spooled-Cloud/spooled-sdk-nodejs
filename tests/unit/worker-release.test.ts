/**
 * Jobs that were claimed but whose handler has not begun when the worker stops
 * are given back; and `jobs.release` itself.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConflictError } from "../../src/errors.js";
import { SpooledWorker } from "../../src/worker/worker.js";
import type { SpooledWorkerOptions } from "../../src/worker/types.js";
import { FakeBackend } from "../support/fake-backend.js";

let backend: FakeBackend;
beforeEach(() => {
  vi.useFakeTimers();
  backend = new FakeBackend();
});
afterEach(() => vi.useRealTimers());

const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);
const releases = () => backend.times(/\/release$/);

/** A worker whose first claim is answered only when `answer()` is called. */
function makeWorker(options: Partial<SpooledWorkerOptions> = {}) {
  let answer!: () => void;
  const gate = new Promise<void>((resolve) => (answer = resolve));
  const fetch = backend.fetch.getMockImplementation()!;
  backend.fetch.mockImplementation(async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).endsWith("/jobs/claim")) await gate;
    return response;
  });
  const worker = new SpooledWorker(backend.client(), {
    queueName: "q",
    ...options,
  });
  const runs: string[] = [];
  worker.process(async (ctx) => void runs.push(ctx.jobId));
  const events: string[] = [];
  for (const event of ["job:claimed", "job:completed", "job:failed", "error"]) {
    worker.on(event as "error", () => events.push(event));
  }
  return { worker, runs, events, answer };
}

/** Stop while the claim is on the wire, then let it be answered. */
async function stopWithClaimOnTheWire(setup: ReturnType<typeof makeWorker>) {
  await setup.worker.start();
  await seconds(1);
  const stopped = setup.worker.stop();
  await seconds(0.01);
  setup.answer();
  await seconds(60);
  await stopped;
}

describe("a claim answered while the worker stops", () => {
  it("is given back, not started, and no retry is counted", async () => {
    const jobs = [backend.addJob(), backend.addJob()];
    const setup = makeWorker();
    await stopWithClaimOnTheWire(setup);

    expect(setup.runs).toEqual([]);
    expect(setup.events).toEqual([]);
    expect(releases()).toHaveLength(2);
    for (const job of jobs) {
      expect(job).toMatchObject({ status: "pending", retryCount: 0 });
    }
    const paths = backend.requests.map((r) => r.path);
    expect(paths.at(-1)).toContain("/deregister");
  });

  it("is still run when the server cannot take jobs back", async () => {
    const job = backend.addJob();
    backend.hook = (path) =>
      path.endsWith("/release") ? [404, ""] : undefined;
    const setup = makeWorker();
    await stopWithClaimOnTheWire(setup);

    expect(setup.runs).toEqual([job.id]);
    expect(setup.events).toEqual(["job:claimed", "job:completed"]);
    expect(job.status).toBe("completed");
  });

  it.each([
    ["the lease is gone", 409, "LEASE_EXPIRED", "Job lease expired"],
    ["the job is not this worker's", 404, "NOT_FOUND", "Job not found"],
    ["the job is gone", 404, "NOT_FOUND", "Resource not found"],
    ["the server fails", 500, "INTERNAL", "boom"],
  ])("is not run, silently, when %s", async (_n, status, code, message) => {
    backend.addJob();
    backend.hook = (path) =>
      path.endsWith("/release") ? [status, { code, message }] : undefined;
    const setup = makeWorker();
    await stopWithClaimOnTheWire(setup);

    expect(setup.runs).toEqual([]);
    expect(setup.events).toEqual([]);
    expect(releases()).toHaveLength(1);
  });

  it("does not hold stop() up when the release gets no answer", async () => {
    backend.addJob();
    backend.hook = (path) =>
      path.endsWith("/release") ? new Promise<never>(() => {}) : undefined;
    const setup = makeWorker({ shutdownTimeout: 3000 });
    await setup.worker.start();
    await seconds(1);
    let stopped = false;
    void setup.worker.stop().then(() => (stopped = true));
    setup.answer();
    await seconds(8.1);
    expect(stopped).toBe(true);
    expect(setup.runs).toEqual([]);
    expect(backend.inFlight).toBe(0);
  });

  it("gives back what is left when a handler stops the worker", async () => {
    backend.addJob();
    const second = backend.addJob();
    const worker = new SpooledWorker(backend.client(), { queueName: "q" });
    const runs: string[] = [];
    worker.process((ctx) => {
      runs.push(ctx.jobId);
      void worker.stop();
      return Promise.resolve();
    });
    await worker.start();
    await seconds(30);

    expect(runs).toEqual(["job_1"]);
    expect(second).toMatchObject({ status: "pending", retryCount: 0 });
    expect(worker.getState()).toBe("stopped");
  });
});

describe("jobs.release", () => {
  const claimed = async () => {
    const job = backend.addJob();
    const client = backend.client();
    await client.jobs.claim({
      queueName: "q",
      workerId: "w",
      limit: 1,
      leaseDurationSecs: 30,
    });
    return { client, job, lease: { workerId: "w", leaseId: job.leaseId! } };
  };

  it("sends the worker and the lease, and refuses a second time", async () => {
    backend.leaseExpiredForLostJobs = true;
    const { client, job, lease } = await claimed();
    await expect(client.jobs.release(job.id, lease)).resolves.toEqual({
      success: true,
    });
    expect(backend.requests.at(-1)!.body).toEqual({
      worker_id: "w",
      lease_id: lease.leaseId,
    });
    await expect(client.jobs.release(job.id, lease)).rejects.toThrow(
      ConflictError,
    );
  });

  it("succeeds when only the answer to the first try got lost", async () => {
    backend.leaseExpiredForLostJobs = true;
    const { client, job, lease } = await claimed();
    let lose = true;
    const fetch = backend.fetch.getMockImplementation()!;
    backend.fetch.mockImplementation(async (input, init) => {
      const response = await fetch(input, init);
      if (lose) {
        lose = false;
        throw new TypeError("fetch failed");
      }
      return response;
    });
    const released = client.jobs.release(job.id, lease);
    await seconds(60);
    await expect(released).resolves.toEqual({ success: true });
  });
});
