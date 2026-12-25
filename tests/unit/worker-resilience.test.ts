/**
 * What becomes of a job when something goes wrong: the network, the lease, the
 * handler, its result, or the process that is told to stop.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpooledClientConfig } from "../../src/config.js";
import { SpooledWorker } from "../../src/worker/worker.js";
import type {
  JobContext,
  SpooledWorkerOptions,
  WorkerEvent,
} from "../../src/worker/types.js";
import { FakeBackend, connectionRefused } from "../support/fake-backend.js";

let backend: FakeBackend;
const workers: SpooledWorker[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  backend = new FakeBackend();
});

afterEach(async () => {
  // Whatever happened: after stop() nothing may keep the process alive.
  backend.network = "up";
  backend.hook = () => undefined;
  backend.travel = () => 0;
  const stops = workers.splice(0).map((worker) => worker.stop());
  await vi.advanceTimersByTimeAsync(120_000);
  await Promise.all(stops);
  expect(vi.getTimerCount()).toBe(0);
  expect(backend.inFlight).toBe(0);
  vi.useRealTimers();
});

const EVENTS: WorkerEvent[] = [
  "started",
  "stopped",
  "error",
  "job:completed",
  "job:failed",
  "job:timeout",
  "job:lease_lost",
];

/** A worker with default options (concurrency 5, poll 1 s, lease 30 s). */
function makeWorker(
  // eslint-disable-next-line no-unused-vars -- names in a function type
  handler: (ctx: JobContext<any>) => unknown = () => undefined,
  options: Partial<SpooledWorkerOptions> = {},
  clientOptions: Partial<SpooledClientConfig> = {},
) {
  const worker = new SpooledWorker(backend.client(clientOptions), {
    queueName: "q",
    ...options,
  });
  const runs: Array<{ jobId: string; signal: AbortSignal }> = [];
  worker.process(async (ctx) => {
    runs.push({ jobId: ctx.jobId, signal: ctx.signal });
    return (await handler(ctx)) as never;
  });
  const events: Array<{ event: WorkerEvent; data: any }> = [];
  for (const event of EVENTS) {
    worker.on(event, (data) => events.push({ event, data }));
  }
  workers.push(worker);
  const named = (event: WorkerEvent) =>
    events.filter((e) => e.event === event).map((e) => e.data);
  return { worker, runs, events, named };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const seconds = (n: number) => vi.advanceTimersByTimeAsync(n * 1000);

describe("a result the server never gets", () => {
  const cycle: Record<string, unknown> = {};
  cycle.self = cycle;

  it.each([
    ["a BigInt", { rows: 10n }, "BigInt"],
    ["a cycle", cycle, "circular"],
  ])("%s fails the job with the reason", async (_n, result, reason) => {
    const poisoned = backend.addJob({ maxRetries: 0 });
    const healthy = backend.addJob();
    const { worker, named } = makeWorker((ctx) =>
      ctx.jobId === poisoned.id ? result : { ok: true },
    );
    await worker.start();
    await seconds(3);

    expect(poisoned).toMatchObject({
      status: "deadletter",
      error: expect.stringContaining(reason),
    });
    expect(named("job:failed")).toEqual([
      expect.objectContaining({ jobId: poisoned.id, willRetry: false }),
    ]);
    expect(healthy).toMatchObject({
      status: "completed",
      result: { ok: true },
    });
    expect(worker.getActiveJobCount()).toBe(0);
  });

  it("fails the job when the server refuses the result", async () => {
    const job = backend.addJob({ maxRetries: 0 });
    backend.hook = (path) =>
      path.endsWith("/complete")
        ? [400, { code: "INVALID_JSON", message: "length limit exceeded" }]
        : undefined;
    const { worker, named } = makeWorker(() => "x".repeat(10));
    await worker.start();
    await seconds(3);
    expect(job).toMatchObject({
      status: "deadletter",
      error: expect.stringContaining("length limit exceeded"),
    });
    expect(backend.times(/complete/)).toHaveLength(1);
    expect(named("job:failed")).toHaveLength(1);
  });

  it.each([
    ["the API", { code: "PAYLOAD_TOO_LARGE", message: "Too large" }],
    ["a proxy", "<h1>Request Entity Too Large</h1>"],
  ])("fails the job when %s finds the result too large", async (_n, body) => {
    const job = backend.addJob({ maxRetries: 0 });
    backend.hook = (path) =>
      path.endsWith("/complete") ? [413, body] : undefined;
    const { worker, named } = makeWorker(() => "x".repeat(10));
    await worker.start();
    await seconds(3);
    expect(job).toMatchObject({
      status: "deadletter",
      error: expect.stringContaining("did not accept the job result"),
    });
    expect(backend.times(/complete/)).toHaveLength(1);
    expect(named("job:failed")).toHaveLength(1);
  });

  it("fails the job when the server cannot store the result", async () => {
    const job = backend.addJob({ maxRetries: 0 });
    backend.hook = (path) =>
      path.endsWith("/complete")
        ? [500, { code: "INTERNAL", message: "An internal error occurred" }]
        : undefined;
    const { worker } = makeWorker(() => "a\u0000b");
    await worker.start();
    await seconds(60);
    expect(job).toMatchObject({
      status: "deadletter",
      error: expect.stringContaining("An internal error occurred"),
    });
    expect(backend.times(/complete/).length).toBeLessThan(10);
  });
});

describe("a handler that throws something odd", () => {
  it.each([
    ["an object without a prototype", Object.create(null)],
    ["a symbol", Symbol("odd")],
    ["undefined", undefined],
    [
      "an error whose message throws",
      Object.defineProperty(new Error("x"), "message", {
        get() {
          throw new Error("no message for you");
        },
      }),
    ],
  ])("%s fails the job and leaves the process alone", async (_n, thrown) => {
    const job = backend.addJob({ maxRetries: 0 });
    const { worker, named } = makeWorker(() => {
      throw thrown;
    });
    await worker.start();
    await seconds(2);
    expect(job.status).toBe("deadletter");
    expect(job.error).toBeTruthy();
    expect(named("job:failed")).toHaveLength(1);
    expect(worker.getActiveJobCount()).toBe(0);
  });
});

describe("a server that is away", () => {
  it.each(["refused", "silent"] as const)(
    "for 8 s (%s): no job is lost and none runs twice",
    async (network) => {
      const short = backend.addJob({ payload: 12 });
      const long = backend.addJob({ payload: 50 });
      const { worker, runs, named } = makeWorker(async (ctx) =>
        wait(ctx.payload * 1000).then(() => ctx.payload),
      );
      await worker.start();
      await seconds(2);
      backend.network = network;
      await seconds(8);
      backend.network = "up";
      await seconds(50);

      expect(short).toMatchObject({ status: "completed", result: 12 });
      expect(long).toMatchObject({ status: "completed", result: 50 });
      expect(runs).toHaveLength(2);
      expect(named("job:completed").map((d) => d.jobId)).toEqual([
        short.id,
        long.id,
      ]);
      expect(named("job:lease_lost")).toEqual([]);
    },
  );

  it("just when a handler ends: the result is kept until the server is back", async () => {
    const job = backend.addJob();
    const { worker, runs, named } = makeWorker(() => wait(5000).then(() => 1));
    await worker.start();
    await seconds(4);
    backend.network = "refused";
    await seconds(20);
    expect(job.status).toBe("processing");
    backend.network = "up";
    await seconds(10);
    expect(job).toMatchObject({ status: "completed", result: 1 });
    expect(runs).toHaveLength(1);
    expect(named("error").some((d) => d.error.name === "NetworkError")).toBe(
      true, // the polls, not the ack
    );
  });

  it.each(["refused", "silent"] as const)(
    "for a minute (%s): the handler is stopped when its lease ends, and the job runs again",
    async (network) => {
      const job = backend.addJob();
      let round = 0;
      const { worker, runs, named } = makeWorker(async () => {
        await wait(++round === 1 ? 45_000 : 1000);
        return round;
      });
      await worker.start();
      await seconds(2); // claimed after 1 s
      backend.network = network;
      await seconds(27);
      expect(runs[0].signal.aborted).toBe(false);
      await seconds(5);
      expect(runs[0].signal.aborted).toBe(true);
      expect(worker.getActiveJobCount()).toBe(0);
      expect(named("job:lease_lost")).toEqual([
        expect.objectContaining({ jobId: job.id, operation: "heartbeat" }),
      ]);
      await seconds(28);
      backend.network = "up";
      await seconds(50);

      expect(job).toMatchObject({ status: "completed", result: 2 });
      expect(runs).toHaveLength(2);
      expect(named("job:completed")).toHaveLength(1);
      expect(worker.getState()).toBe("running");
    },
  );

  it("a database that is away for 20 s costs no finished job", async () => {
    const job = backend.addJob({ maxRetries: 0 });
    let down = false;
    backend.hook = (path) =>
      down && path.startsWith("/jobs/")
        ? [500, { code: "INTERNAL", message: "Database error" }]
        : undefined;
    const { worker, runs, named } = makeWorker(() => {
      down = true;
      return "result";
    });
    await worker.start();
    await seconds(21);
    down = false;
    await seconds(10);
    expect(job).toMatchObject({ status: "completed", result: "result" });
    expect(runs).toHaveLength(1);
    expect(named("job:failed")).toEqual([]);
    expect(named("job:completed")).toHaveLength(1);
  });

  it("gives an unsent result up with its lease, and says so", async () => {
    const job = backend.addJob();
    const { worker, named } = makeWorker(() => wait(5000).then(() => 1));
    await worker.start();
    await seconds(4);
    backend.hook = (path) =>
      path.endsWith("/complete") || path.endsWith("/heartbeat")
        ? [503, { code: "DOWN", message: "maintenance" }]
        : undefined;
    await seconds(40);
    expect(job.status).not.toBe("completed");
    expect(worker.getActiveJobCount()).toBeLessThanOrEqual(1); // its second run
    expect(named("error").map((d) => d.error.message)).toContain("maintenance");
    expect(named("job:completed")).toEqual([]);
  });
});

describe("a request that takes long to arrive", () => {
  const slow = (path: RegExp, ms: number) => {
    backend.travel = (requested) => (path.test(requested) ? ms : 0);
  };

  it.each([
    // The handler ends at another point of the lease each time.
    ["complete", 12_000, 0],
    ["complete", 12_000, 10_000],
    ["complete", 12_000, 13_500],
    ["complete", 25_000, 0],
    ["fail", 12_000, 0],
    ["fail", 12_000, 10_000],
  ] as const)(
    "%s, %i ms, after a handler of %i ms: the job ends on its first run",
    async (operation, travel, handler) => {
      const job = backend.addJob({ maxRetries: operation === "fail" ? 0 : 3 });
      slow(new RegExp(`/${operation}$`), travel);
      const { runs, named, worker } = makeWorker(async () => {
        await wait(handler);
        if (operation === "fail") throw new Error("boom");
        return "large";
      });
      await worker.start();
      await seconds(60);

      expect(job).toMatchObject(
        operation === "complete"
          ? { status: "completed", result: "large" }
          : { status: "deadletter", error: "boom" },
      );
      expect(runs).toHaveLength(1);
      expect(named("job:completed")).toHaveLength(
        operation === "complete" ? 1 : 0,
      );
      expect(named("job:failed")).toHaveLength(operation === "fail" ? 1 : 0);
      expect(named("job:lease_lost")).toEqual([]);
      expect(named("error")).toEqual([]);
    },
  );

  it.each([
    ["the default timeout", 5, 12_000, undefined],
    ["a timeout of two minutes", 30, 70_000, 120_000],
  ])(
    "complete, longer than a lease, with %s",
    async (_n, lease, ms, timeout) => {
      const job = backend.addJob();
      slow(/complete$/, ms);
      const { runs, named, worker } = makeWorker(
        () => "large",
        { leaseDuration: lease },
        { timeout },
      );
      await worker.start();
      await seconds(90);
      expect(job).toMatchObject({ status: "completed", result: "large" });
      expect(runs).toHaveLength(1);
      expect(named("job:completed")).toHaveLength(1);
      expect(named("error")).toEqual([]);
    },
  );

  it.each([9000, 12_000])(
    "a heartbeat, %i ms: the job keeps its lease",
    async (travel) => {
      const job = backend.addJob();
      slow(/jobs.*heartbeat$/, travel);
      const { runs, named, worker } = makeWorker(() =>
        wait(70_000).then(() => 1),
      );
      await worker.start();
      await seconds(80);
      expect(named("job:lease_lost")).toEqual([]);
      expect(job).toMatchObject({ status: "completed", result: 1 });
      expect(runs).toHaveLength(1);
      expect(runs[0].signal.aborted).toBe(false);
    },
  );

  it("does not keep a dead connection from being replaced", async () => {
    const job = backend.addJob();
    let requests = 0;
    backend.travel = (path) =>
      /complete$/.test(path) && ++requests === 1 ? Infinity : 0;
    const { runs, named, worker } = makeWorker(() => "done");
    await worker.start();
    await seconds(25);
    expect(job).toMatchObject({ status: "completed", result: "done" });
    expect(requests).toBe(2);
    expect(runs).toHaveLength(1);
    expect(named("job:completed")).toHaveLength(1);
    expect(backend.inFlight).toBe(0); // the first one is given up
  });
});

describe("a proxy that answers while the API restarts", () => {
  it.each([
    ["a 404 page", 404, "404 page not found"],
    ["a 403 page", 403, "<h1>Forbidden</h1>"],
    ["a 502 page", 502, "<h1>Bad gateway</h1>"],
    ["a 400 page", 400, "<h1>Bad request</h1>"],
    ["a 404 as JSON", 404, { message: "no service" }],
    ["a 404 as JSON with a number", 404, { code: 404, message: "no service" }],
    ["a 409 page", 409, "Job is already completed"],
  ] as const)(
    "%s is no verdict about a finished job",
    async (_n, status, body) => {
      const job = backend.addJob();
      let away = false;
      backend.hook = () => (away ? [status, body] : undefined);
      const { worker, runs, named } = makeWorker(() => {
        away = true;
        return "result";
      });
      await worker.start();
      await seconds(12);
      expect(backend.times(/complete$/).length).toBeGreaterThan(2);
      expect(backend.times(/fail$/)).toEqual([]);
      away = false;
      await seconds(8);
      expect(job).toMatchObject({ status: "completed", result: "result" });
      expect(runs).toHaveLength(1);
      expect(named("job:completed")).toHaveLength(1);
      expect(named("job:failed")).toEqual([]);
      expect(named("job:lease_lost")).toEqual([]);
    },
  );

  it("does not end a running job, nor the worker", async () => {
    const job = backend.addJob();
    let away = false;
    backend.hook = () => (away ? [404, "404 page not found"] : undefined);
    const { worker, runs, named } = makeWorker(() =>
      wait(40_000).then(() => 1),
    );
    await worker.start();
    await seconds(14);
    away = true;
    await seconds(12);
    away = false;
    await seconds(30);
    expect(job.status).toBe("completed");
    expect(runs).toHaveLength(1);
    expect(named("job:lease_lost")).toEqual([]);
    // Nor does it look like a worker the API has forgotten.
    expect(backend.times("/workers/register")).toHaveLength(1);
  });

  it("does not end an automatic start", async () => {
    let away = true;
    backend.hook = () => (away ? [403, "<h1>Forbidden</h1>"] : undefined);
    const { worker } = makeWorker(() => "ok", { autoStart: true });
    await seconds(30);
    expect(worker.getState()).toBe("starting");
    away = false;
    await seconds(15);
    expect(worker.getState()).toBe("running");
  });
});

it("many jobs in an outage do not look like a listener leak (Node 20)", async () => {
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    const jobs = Array.from({ length: 30 }, () => backend.addJob());
    const { worker } = makeWorker(() => wait(14_000).then(() => 1), {
      concurrency: 30,
    });
    await worker.start();
    await seconds(10);
    backend.network = "silent";
    await seconds(8);
    backend.network = "refused";
    await seconds(8);
    backend.network = "up";
    await seconds(10);
    expect(jobs.filter((job) => job.status !== "completed")).toEqual([]);
    expect(warn.mock.calls).toEqual([]);
  } finally {
    warn.mockRestore();
  }
});

describe("a lost lease", () => {
  /** Another worker takes the job over while the first still runs it. */
  function takeOver(id: string) {
    Object.assign(backend.jobs.get(id)!, {
      workerId: "somebody-else",
      leaseId: "their-lease",
      leaseUntil: Date.now() + 3_600_000,
    });
  }

  it.each([
    ["404, as older servers answer", false, 404],
    ["409 LEASE_EXPIRED", true, 409],
  ])(
    "(%s) stops the handler and frees the slot, whatever the handler does",
    async (_n, newer, statusCode) => {
      backend.leaseExpiredForLostJobs = newer;
      const job = backend.addJob();
      let finish!: () => void;
      const { worker, runs, named } = makeWorker(
        () => new Promise<void>((resolve) => (finish = resolve)), // ignores its signal
      );
      await worker.start();
      await seconds(2);
      takeOver(job.id);
      await seconds(20);

      expect(runs[0].signal.aborted).toBe(true);
      expect(worker.getActiveJobCount()).toBe(0);
      expect(named("job:lease_lost")).toEqual([
        {
          jobId: job.id,
          queueName: "q",
          leaseId: "lease_1",
          operation: "heartbeat",
          error: expect.objectContaining({ statusCode }),
        },
      ]);

      finish();
      await seconds(5);
      expect(backend.times(/complete|fail/)).toEqual([]);
      expect(named("error")).toEqual([]);
      expect(named("job:completed")).toEqual([]);
    },
  );

  it.each([
    ["complete", false],
    ["complete", true],
    ["fail", false],
    ["fail", true],
  ] as const)(
    "found out by %s (newer server: %s) is an event, not an error",
    async (operation, newer) => {
      backend.leaseExpiredForLostJobs = newer;
      const job = backend.addJob();
      const { worker, named } = makeWorker(async () => {
        await wait(5000);
        if (operation === "fail") throw new Error("boom");
      });
      await worker.start();
      await seconds(2);
      takeOver(job.id);
      await seconds(5);
      expect(named("job:lease_lost")).toEqual([
        expect.objectContaining({ jobId: job.id, operation }),
      ]);
      expect(named("error")).toEqual([]);
      expect(named("job:completed")).toEqual([]);
      expect(named("job:failed")).toEqual([]);
      expect(worker.getActiveJobCount()).toBe(0);
    },
  );

  it("a 404 that is not from the API does not count as one", async () => {
    const job = backend.addJob();
    const { worker, runs } = makeWorker(() => wait(40_000).then(() => 1));
    let proxyDown = false;
    backend.hook = () => (proxyDown ? [404, "404 page not found"] : undefined);
    await worker.start();
    await seconds(14);
    proxyDown = true;
    await seconds(10);
    expect(runs[0].signal.aborted).toBe(false);
    proxyDown = false;
    await seconds(30);
    expect(job.status).toBe("completed");
  });

  it("is not assumed after a claim that took long to answer", async () => {
    const job = backend.addJob();
    backend.hook = async (path) => {
      if (path === "/jobs/claim") await wait(20_000);
      return undefined as never;
    };
    const { worker, runs } = makeWorker(() => wait(50_000).then(() => 1));
    await worker.start();
    await seconds(75);
    expect(runs[0].signal.aborted).toBe(false);
    expect(job.status).toBe("completed");
  });
});

describe("an ack whose answer got lost", () => {
  it.each([
    ["complete", false],
    ["complete", true],
    ["fail", false],
    ["fail", true],
  ] as const)(
    "%s (newer server: %s) is reported once, as what happened",
    async (operation, newer) => {
      backend.leaseExpiredForLostJobs = newer;
      const job = backend.addJob({ maxRetries: 0 });
      const { worker, runs, named } = makeWorker(async () => {
        await wait(5000);
        if (operation === "fail") throw new Error("boom");
        return "done";
      });
      await worker.start();
      await seconds(5);
      backend.network = "answer lost";
      await seconds(2.5);
      backend.network = "up";
      await seconds(20);

      expect(job.status).toBe(
        operation === "complete" ? "completed" : "deadletter",
      );
      expect(named("job:completed")).toHaveLength(
        operation === "complete" ? 1 : 0,
      );
      expect(named("job:failed")).toHaveLength(operation === "fail" ? 1 : 0);
      expect(named("job:lease_lost")).toEqual([]);
      expect(runs).toHaveLength(1);
      expect(worker.getActiveJobCount()).toBe(0);
    },
  );

  it.each([false, true])(
    "is not taken for a lost lease by a heartbeat in the meantime (newer server: %s)",
    async (newer) => {
      backend.leaseExpiredForLostJobs = newer;
      const job = backend.addJob();
      // The server records the failure at once and answers after 5 s.
      backend.hook = (path, body) => {
        if (!path.endsWith("/fail")) return undefined;
        const answer = (backend as any).answer(path, body);
        return wait(5000).then(() => answer);
      };
      const { worker, named } = makeWorker(async () => {
        await wait(14_500); // heartbeat due 500 ms later
        throw new Error("boom");
      });
      await worker.start();
      await seconds(25);
      expect(job.error).toBe("boom");
      expect(named("job:failed")[0]).toMatchObject({ error: "boom" });
      expect(named("job:lease_lost")).toEqual([]);
    },
  );
});

describe("an ack that never reached the server", () => {
  const limited = [
    429,
    { code: "RATE_LIMIT_EXCEEDED", message: "slow down" },
    { "Retry-After": "1" },
  ] as [number, unknown, Record<string, string>];

  /** The first ack does not arrive; meanwhile the job is gone. */
  function loseFirst(
    operation: string,
    how: "429" | "refused",
    answer: [number, unknown],
  ) {
    let attempts = 0;
    backend.hook = (path) => {
      if (!path.endsWith(`/${operation}`)) return undefined;
      if (++attempts > 1) return answer;
      if (how === "refused") throw connectionRefused();
      return limited;
    };
  }

  it.each([
    ["429", 409, "LEASE_EXPIRED"],
    ["429", 404, "NOT_FOUND"],
    ["refused", 409, "LEASE_EXPIRED"],
    ["refused", 404, "NOT_FOUND"],
  ] as const)(
    "fail (%s), then %i %s: the lease is lost, the job has not failed",
    async (how, status, code) => {
      const job = backend.addJob();
      loseFirst("fail", how, [status, { code, message: "gone" }]);
      const { worker, named } = makeWorker(() => {
        throw new Error("boom");
      });
      await worker.start();
      await seconds(5);
      expect(named("job:failed")).toEqual([]);
      expect(named("job:lease_lost")).toEqual([
        expect.objectContaining({ jobId: job.id, operation: "fail" }),
      ]);
      expect(named("error")).toEqual([]);
    },
  );

  it.each(["429", "refused"] as const)(
    "complete (%s), then a completion of another run: not reported as its own",
    async (how) => {
      backend.addJob();
      loseFirst("complete", how, [
        409,
        { code: "CONFLICT", message: "Job is already completed" },
      ]);
      const { worker, named } = makeWorker(() => "mine");
      await worker.start();
      await seconds(5);
      expect(named("job:completed")).toEqual([]);
      expect(named("error").map((d) => d.error.message)).toEqual([
        "Job is already completed",
      ]);
    },
  );
});

describe("start()", () => {
  const down = [503, { code: "DOWN", message: "down" }] as [number, unknown];
  const registering = (answer: () => unknown) => (path: string) =>
    path === "/workers/register" ? (answer() as never) : undefined;

  it("survives a short outage at boot", async () => {
    let attempts = 0;
    backend.hook = registering(() => (++attempts < 3 ? down : undefined));
    const { worker, named } = makeWorker();
    const started = worker.start();
    await seconds(10);
    await started;
    expect(worker.getState()).toBe("running");
    expect(named("error")).toEqual([]);
    // One id for all attempts: an answer that got lost leaves no second worker.
    const ids = backend.requests
      .filter((r) => r.path === "/workers/register")
      .map((r) => r.body.worker_id);
    expect(new Set(ids).size).toBe(1);
    expect(ids[0]).toMatch(/^[\w.-]{1,128}$/);
  });

  it("rejects after its retries, and can be called again", async () => {
    backend.network = "refused";
    const { worker, named } = makeWorker();
    const first = worker.start().catch((e) => e);
    await seconds(20);
    expect(await first).toMatchObject({ name: "NetworkError" });
    expect(worker.getState()).toBe("error");
    expect(named("error")).toHaveLength(1);

    backend.network = "up";
    const job = backend.addJob();
    await worker.start();
    await seconds(2);
    expect(job.status).toBe("completed");
  });

  it.each([
    [
      "a code",
      [429, { code: "QUOTA_EXCEEDED", message: "workers limit reached (1/1)" }],
    ],
    [
      "its wording",
      [
        429,
        { code: "RATE_LIMIT_EXCEEDED", message: "workers limit reached (1/1)" },
      ],
    ],
  ] as Array<[string, [number, unknown]]>)(
    "rejects at once when the plan allows no more workers (told by %s)",
    async (_n, answer) => {
      backend.hook = registering(() => answer);
      const { worker, named } = makeWorker();
      await expect(worker.start()).rejects.toMatchObject({ isQuota: true });
      expect(backend.times("/workers/register")).toHaveLength(1);
      expect(named("error")).toHaveLength(1);
    },
  );

  it("waits out a passing rate limit", async () => {
    let attempts = 0;
    backend.hook = registering(() =>
      ++attempts === 1
        ? [429, { code: "RATE_LIMIT_EXCEEDED" }, { "Retry-After": "2" }]
        : undefined,
    );
    const { worker } = makeWorker();
    const started = worker.start();
    await seconds(3);
    await started;
    expect(worker.getState()).toBe("running");
  });

  it("through autoStart waits for a place in the plan", async () => {
    let full = true;
    backend.hook = registering(() =>
      full
        ? [429, { code: "QUOTA_EXCEEDED", message: "workers limit reached" }]
        : undefined,
    );
    const { worker } = makeWorker(() => "ok", { autoStart: true });
    await seconds(60);
    expect(worker.getState()).toBe("starting");
    full = false;
    await seconds(15);
    expect(worker.getState()).toBe("running");
  });

  it("does not retry what will not change", async () => {
    backend.hook = registering(() => [
      401,
      { code: "AUTHENTICATION_FAILED", message: "no" },
    ]);
    const { worker } = makeWorker();
    await expect(worker.start()).rejects.toMatchObject({ statusCode: 401 });
    expect(backend.times("/workers/register")).toHaveLength(1);
  });

  it("works again after stop()", async () => {
    const { worker, named } = makeWorker(() => "ok", { workerId: "stable" });
    await worker.start();
    await worker.stop();
    const job = backend.addJob();
    await worker.start();
    await seconds(2);
    expect(job.status).toBe("completed");
    expect(backend.workers.get("stable")).toEqual({ online: true });
    expect(named("started")).toHaveLength(2);
  });

  it("through autoStart keeps trying until the server is there", async () => {
    backend.network = "refused";
    const { worker, named } = makeWorker(() => "ok", { autoStart: true });
    await seconds(120);
    expect(worker.getState()).toBe("starting");
    expect(named("error").length).toBeGreaterThan(3);
    backend.network = "up";
    await seconds(45);
    expect(worker.getState()).toBe("running");
  });

  it("through autoStart says when the path in baseUrl may be wrong", async () => {
    backend.hook = () => [404, "404 page not found"];
    const { named } = makeWorker(
      () => "ok",
      { autoStart: true },
      { baseUrl: "http://api.test/v1" },
    );
    await seconds(10);
    const messages = named("error").map((d) => d.error.message);
    expect(messages.length).toBeGreaterThan(1);
    for (const message of messages) {
      expect(message).toContain('check the path in baseUrl ("/v1")');
    }
  });

  it("through autoStart ends with an error that will not go away", async () => {
    backend.hook = registering(() => [
      403,
      { code: "ACCESS_DENIED", message: "no" },
    ]);
    const { worker, named } = makeWorker(() => "ok", { autoStart: true });
    await seconds(60);
    expect(worker.getState()).toBe("error");
    expect(named("error")).toHaveLength(1);
    expect(backend.times("/workers/register")).toHaveLength(1);
  });

  it("through autoStart without a handler says what is missing", async () => {
    const worker = new SpooledWorker(backend.client(), {
      queueName: "q",
      autoStart: true,
    });
    const errors: string[] = [];
    worker.on("error", ({ error }) => errors.push(error.message));
    await seconds(1);
    expect(errors).toEqual([expect.stringContaining("process()")]);
  });
});

describe("stop()", () => {
  it("called again waits for the same drain", async () => {
    const job = backend.addJob();
    const { worker } = makeWorker(() => wait(5000).then(() => "done"));
    await worker.start();
    await seconds(2);

    const statuses: string[] = [];
    void worker.stop().then(() => statuses.push(job.status));
    await seconds(1);
    void worker.stop().then(() => statuses.push(job.status));
    await seconds(1);
    expect(statuses).toEqual([]);
    await seconds(5);
    expect(statuses).toEqual(["completed", "completed"]);
    expect(backend.times(/deregister/)).toHaveLength(1);
    await worker.stop(); // stopped: nothing to do
    expect(backend.times(/deregister/)).toHaveLength(1);
  });

  it("during start() stops the worker before it claims", async () => {
    backend.addJob();
    backend.hook = async (path) => {
      if (path === "/workers/register") await wait(2000);
      return undefined as never;
    };
    const { worker, runs, named } = makeWorker();
    const started = worker.start();
    await seconds(1);
    const stopped = worker.stop();
    await seconds(5);
    await Promise.all([started, stopped]);

    expect(worker.getState()).toBe("stopped");
    expect(runs).toEqual([]);
    expect(backend.times("/jobs/claim")).toEqual([]);
    expect([...backend.workers.values()]).toEqual([{ online: false }]);
    expect(named("started")).toEqual([]);
    expect(named("error")).toEqual([]);
  });

  it("does not wait for a registration that waits for its next try", async () => {
    backend.hook = (path) =>
      path === "/workers/register"
        ? [429, { code: "RATE_LIMIT_EXCEEDED" }, { "Retry-After": "60" }]
        : undefined;
    const { worker } = makeWorker();
    const started = worker.start();
    await seconds(1);
    let stopped = false;
    void worker.stop().then(() => (stopped = true));
    await seconds(0.1);
    expect(stopped).toBe(true);
    await started;
    expect(worker.getState()).toBe("stopped");
  });

  it("before an automatic start prevents it", async () => {
    const { worker } = makeWorker(() => "ok", { autoStart: true });
    await worker.stop();
    await seconds(5);
    expect(backend.requests).toEqual([]);
    expect(worker.getState()).toBe("idle");
  });

  it.each([
    ["a registration", /register/],
    ["a claim", /claim/],
    ["an ack", /complete/],
    ["the failure of a job it gave up", /fail/],
    ["the deregistration", /deregister/],
    ["a heartbeat", /heartbeat/],
  ])("is not held up by %s that gets no answer", async (_n, path) => {
    backend.addJob();
    backend.hook = (requested) =>
      path.test(requested) ? new Promise<never>(() => {}) : undefined;
    const { worker } = makeWorker(
      () => wait(String(path) === "/fail/" ? 60_000 : 1500),
      { shutdownTimeout: 3000 },
    );
    void worker.start();
    await seconds(2);
    let stoppedAfter: number | undefined;
    const from = Date.now();
    void worker.stop().then(() => (stoppedAfter = Date.now() - from));
    await seconds(60);
    expect(stoppedAfter).toBeLessThanOrEqual(8000);
    expect(worker.getState()).toBe("stopped");
    expect(worker.getActiveJobCount()).toBe(0);
    expect(backend.inFlight).toBe(0);
  });

  it("does not start a job whose claim answered too late", async () => {
    const { worker, runs } = makeWorker(() => "ok", { shutdownTimeout: 1000 });
    const claim = vi.spyOn(
      (worker as unknown as { client: any }).client.jobs,
      "claim",
    );
    let answer!: () => void;
    claim.mockImplementation(
      () =>
        new Promise((resolve) => {
          answer = () =>
            resolve({ jobs: [{ id: "late", queueName: "q", payload: {} }] });
        }),
    );
    await worker.start();
    await seconds(1);
    void worker.stop();
    await seconds(10);
    expect(worker.getState()).toBe("stopped");
    answer();
    await seconds(1);
    expect(runs).toEqual([]);
  });

  it("waits as long as it takes with shutdownTimeout: Infinity", async () => {
    const job = backend.addJob();
    const { worker } = makeWorker(() => wait(90_000).then(() => "done"), {
      shutdownTimeout: Infinity,
    });
    await worker.start();
    await seconds(2);
    const stopped = worker.stop();
    await seconds(95);
    await stopped;
    expect(job.status).toBe("completed");
  });
});

describe("polling", () => {
  it("does not wait for the next interval while the queue is full of work", async () => {
    for (let i = 0; i < 100; i++) backend.addJob();
    const { worker, named } = makeWorker(() => wait(20));
    await worker.start();
    await seconds(5);
    expect(named("job:completed").length).toBe(100);
    // A claim is a request too: they are not made one job at a time.
    expect(backend.times("/jobs/claim").length).toBeLessThan(60);

    // And an empty queue is asked once a second, as before.
    const before = backend.times("/jobs/claim").length;
    await seconds(10);
    expect(backend.times("/jobs/claim").length - before).toBeLessThanOrEqual(
      10,
    );
  });

  it.each([
    [1, 6],
    [5, 30],
  ])(
    "keeps to a raised pollInterval, however much waits (concurrency %i)",
    async (concurrency, most) => {
      for (let i = 0; i < 200; i++) backend.addJob();
      const { worker, runs } = makeWorker(() => "ok", {
        pollInterval: 5000,
        concurrency,
      });
      await worker.start();
      await seconds(31);
      expect(runs).toHaveLength(most);
      expect(backend.times("/jobs/claim")).toHaveLength(6);
    },
  );

  /** The usual answers, with the rate limit headers of the API. */
  function withRateLimit(remaining: () => number, limit = 50) {
    backend.hook = (path, body) => {
      const [status, json] = (backend as any).answer(path, body);
      return [
        status,
        json,
        {
          "X-RateLimit-Limit": String(limit),
          "X-RateLimit-Remaining": String(remaining()),
        },
      ];
    };
  }

  it("hurries only while half of the rate limit is left", async () => {
    for (let i = 0; i < 500; i++) backend.addJob();
    let remaining = 24;
    withRateLimit(() => remaining);
    const { worker, runs } = makeWorker(() => "ok");
    await worker.start();
    await seconds(10.5);
    expect(backend.times("/jobs/claim")).toHaveLength(10);
    expect(runs).toHaveLength(50);

    remaining = 25;
    await seconds(5);
    expect(runs.length).toBeGreaterThan(200);
  });

  it("hurries again 30 seconds after a claim ran into the rate limit", async () => {
    for (let i = 0; i < 1000; i++) backend.addJob();
    const { worker, runs } = makeWorker(() => "ok");
    let claims = 0;
    backend.hook = (path) =>
      path === "/jobs/claim" && ++claims === 1
        ? [429, { code: "RATE_LIMIT_EXCEEDED" }, { "Retry-After": "1" }]
        : undefined;
    await worker.start();
    await seconds(31); // refused after 1 s, so calm until 31 s
    expect(claims).toBeGreaterThan(25);
    expect(claims).toBeLessThanOrEqual(31);
    expect(runs.length).toBeLessThanOrEqual(150);
    await seconds(5);
    expect(runs.length).toBeGreaterThan(300);
  });

  it("slows down while claims fail and recovers at once", async () => {
    let failing = true;
    backend.hook = (path) =>
      path === "/jobs/claim" && failing
        ? [500, { code: "INTERNAL", message: "oops" }]
        : undefined;
    const { worker } = makeWorker(
      () => "ok",
      {},
      {
        circuitBreaker: { enabled: false },
      },
    );
    await worker.start();
    await seconds(60);
    const failed = backend.times("/jobs/claim");
    expect(failed.length).toBeLessThan(15);
    expect(failed.length).toBeGreaterThan(5);
    failing = false;
    const job = backend.addJob();
    await seconds(13);
    expect(job.status).toBe("completed");
    const from = backend.times("/jobs/claim").length;
    await seconds(10);
    expect(backend.times("/jobs/claim").length - from).toBeGreaterThan(8);
  });

  it("waits for Retry-After, without an error event for a passing limit", async () => {
    let limited = 2;
    backend.hook = (path) =>
      path === "/jobs/claim" && limited-- > 0
        ? [
            429,
            { code: "RATE_LIMIT_EXCEEDED", message: "slow down" },
            { "Retry-After": "7" },
          ]
        : undefined;
    const { worker, named } = makeWorker();
    await worker.start();
    await seconds(20);
    const [first, second, third] = backend.times("/jobs/claim");
    expect(second - first).toBeGreaterThanOrEqual(7000);
    expect(third - second).toBeGreaterThanOrEqual(7000);
    expect(named("error")).toEqual([]);
  });
});

describe("a worker the server has forgotten", () => {
  it("registers again under the same id", async () => {
    const { worker } = makeWorker();
    await worker.start();
    const id = worker.getWorkerId()!;
    backend.workers.clear();
    await seconds(25);
    expect([...backend.workers]).toEqual([[id, { online: true }]]);
    expect(backend.times("/workers/register")).toHaveLength(2);
    expect(worker.getWorkerId()).toBe(id);
  });
});

describe("options", () => {
  it("passed as undefined keep their defaults", async () => {
    backend.addJob();
    const { worker } = makeWorker(() => wait(20_000), {
      concurrency: undefined,
      pollInterval: undefined,
      leaseDuration: undefined,
      heartbeatFraction: undefined,
      shutdownTimeout: undefined,
      hostname: undefined,
      metadata: undefined,
    });
    await worker.start();
    await seconds(10.5);
    expect(backend.times("/jobs/claim")).toHaveLength(10);
    expect(backend.times(/jobs.*heartbeat/)).toHaveLength(0);
    expect(
      backend.requests.find((r) => r.path === "/jobs/claim")!.body,
    ).toMatchObject({ limit: 5, lease_duration_secs: 30 });
    expect(
      backend.requests.find((r) => r.path === "/workers/register")!.body,
    ).toMatchObject({ max_concurrency: 5, hostname: expect.any(String) });
  });

  it.each([
    ["concurrency", 0],
    ["concurrency", 101],
    ["concurrency", 2.5],
    ["concurrency", NaN],
    ["leaseDuration", 4],
    ["leaseDuration", 3601],
    ["pollInterval", -1],
    ["pollInterval", NaN],
    ["heartbeatFraction", 0],
    ["heartbeatFraction", -0.5],
    ["heartbeatFraction", NaN],
    ["shutdownTimeout", NaN],
  ])("%s: %s is refused by name", (name, value) => {
    expect(
      () =>
        new SpooledWorker(backend.client(), {
          queueName: "q",
          [name]: value,
        }),
    ).toThrow(name);
  });

  it("a heartbeatFraction of 1 or more still renews in time", async () => {
    const job = backend.addJob();
    const { worker, runs } = makeWorker(() => wait(50_000).then(() => "ok"), {
      heartbeatFraction: 1.5,
    });
    await worker.start();
    await seconds(55);
    expect(job.status).toBe("completed");
    expect(runs).toHaveLength(1);
  });
});

describe("events", () => {
  it("an async listener that rejects is not an unhandled rejection", async () => {
    vi.useRealTimers();
    backend = new FakeBackend();
    backend.addJob();
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", note);
    try {
      const { worker } = makeWorker(() => "ok", { pollInterval: 5 });
      worker.on("job:completed", async () => {
        throw new Error("listener failed");
      });
      await worker.start();
      await wait(100);
      await worker.stop();
      await wait(20);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
      vi.useFakeTimers();
    }
  });

  it("an error nobody listens for becomes a process warning, once a minute", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      const worker = new SpooledWorker(
        backend.client({ circuitBreaker: { enabled: false } }),
        { queueName: "q" },
      );
      worker.process(async () => undefined);
      workers.push(worker);
      await worker.start();
      backend.hook = (path) =>
        path === "/jobs/claim"
          ? [500, { code: "INTERNAL", message: "oops" }]
          : undefined;
      await seconds(50);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain("oops");
      const off = worker.on("error", () => {});
      await seconds(120);
      expect(warn).toHaveBeenCalledTimes(1);
      off();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("a success that is not the API's", () => {
  const PAGE = [200, "<html>Back soon</html>"] as const;
  const answers: Array<[string, () => unknown]> = [
    ["a web page", () => [...PAGE]],
    [
      "broken JSON",
      () => [200, '{"id":', { "Content-Type": "application/json" }],
    ],
    ["JSON without a worker", () => [200, { status: "maintenance" }]],
  ];

  it.each(answers)("%s does not register the worker", async (_n, answer) => {
    backend.addJob();
    let attempts = 0;
    backend.hook = (path) =>
      path === "/workers/register" && ++attempts < 3
        ? (answer() as never)
        : undefined;
    const { worker, named } = makeWorker();
    const started = worker.start();
    await seconds(10);
    await started;
    expect(attempts).toBe(3);
    expect(named("started")).toEqual([
      { workerId: expect.any(String), queueName: "q" },
    ]);
    expect(named("job:completed")).toHaveLength(1);
  });

  it.each(answers)("start() rejects when %s stays", async (_n, answer) => {
    backend.hook = (path) =>
      path === "/workers/register" ? (answer() as never) : undefined;
    const { worker, named } = makeWorker();
    const started = worker.start().catch((e: unknown) => e);
    await seconds(60);
    expect(await started).toMatchObject({ code: "INVALID_RESPONSE" });
    expect(worker.getState()).toBe("error");
    expect(named("started")).toEqual([]);
    expect(named("error")).toHaveLength(1);
  });

  it.each(answers.slice(0, 2))("%s records no result", async (_n, answer) => {
    const job = backend.addJob();
    let attempts = 0;
    backend.hook = (path) =>
      path.endsWith("/complete") && ++attempts < 3
        ? (answer() as never)
        : undefined;
    const { worker, runs, named } = makeWorker(() => ({ ok: true }));
    await worker.start();
    await seconds(20);
    expect(attempts).toBe(3);
    expect(job.status).toBe("completed");
    expect(runs).toHaveLength(1);
    expect(named("job:completed")).toHaveLength(1);
  });

  it("a page in reply to a claim is reported, and claiming goes on", async () => {
    backend.addJob();
    let claims = 0;
    backend.hook = (path) =>
      path === "/jobs/claim" && ++claims < 3 ? [...PAGE] : undefined;
    const { worker, named } = makeWorker();
    await worker.start();
    await seconds(20);
    expect(named("error")[0].error).toMatchObject({ code: "INVALID_RESPONSE" });
    expect(named("job:completed")).toHaveLength(1);
  });
});
