/**
 * Transport behaviour that needs a real socket or a hand-made `fetch`:
 * redirects, stalled bodies, aborts, bodies that cannot be encoded, calls that
 * pass an open circuit breaker, and acks whose first answer got lost.
 */

import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpooledClient } from "../../src/client.js";
import type { SpooledClientConfig } from "../../src/config.js";
import {
  CircuitBreakerOpenError,
  ConflictError,
  NetworkError,
  NotFoundError,
  ServerError,
  SpooledError,
  TimeoutError,
} from "../../src/errors.js";

interface Seen {
  method: string;
  url: string;
  headers: Record<string, unknown>;
  body: string;
}

const servers: Server[] = [];

async function listen(
  // eslint-disable-next-line no-unused-vars -- names in a function type
  handler: (request: Seen, response: ServerResponse) => void,
): Promise<{ url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const entry = {
        method: req.method!,
        url: req.url!,
        headers: req.headers,
        body,
      };
      seen.push(entry);
      handler(entry, res);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, seen };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const json = (response: ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(body));
};

const makeClient = (options: Partial<SpooledClientConfig>) =>
  new SpooledClient({
    apiKey: "sk_test_123",
    retry: { maxRetries: 3, baseDelay: 1, maxDelay: 5, jitter: false },
    ...options,
  });

const jsonResponse = (status: number, body: unknown, headers = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });

describe("redirects", () => {
  it.each([301, 302, 303, 307, 308])(
    "a %i is an error that names the target, and nothing is sent there",
    async (status) => {
      const target = await listen((_r, res) => json(res, 200, { id: "x" }));
      const api = await listen((request, res) => {
        res.writeHead(status, {
          Location: `${target.url}${request.url}?token=secret`,
        });
        res.end();
      });
      const client = makeClient({ baseUrl: api.url, adminKey: "admin-secret" });

      const errors: SpooledError[] = [];
      for (const call of [
        () => client.jobs.create({ queueName: "q", payload: { a: 1 } }),
        () => client.admin.getStats(),
        () =>
          client.ingest.custom(
            "org1",
            { queueName: "q", payload: {} },
            { webhookToken: "hook-secret" },
          ),
      ]) {
        errors.push(
          await call().then(
            () => null as never,
            (e) => e,
          ),
        );
      }

      expect(target.seen).toEqual([]);
      expect(api.seen).toHaveLength(3); // not retried
      for (const error of errors) {
        expect(error).toBeInstanceOf(SpooledError);
        expect(error.statusCode).toBe(status);
        expect(error.code).toBe("REDIRECT");
        expect(error.message).toContain(`${target.url}/api/v1/`);
        expect(error.message).toContain("baseUrl");
        expect(error.message).not.toContain("secret");
      }
      expect(client.getCircuitBreakerStats().failureCount).toBe(0);
    },
  );
});

describe("timeout", () => {
  it.each([200, 500])(
    "covers the body of a %i that stalls after the headers",
    async (status) => {
      const api = await listen((_request, res) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.write('{"id":');
      });
      const client = makeClient({
        baseUrl: api.url,
        timeout: 150,
        retries: 0,
      });

      const started = Date.now();
      const error = await client.jobs.get("job_1").catch((e) => e);
      expect(Date.now() - started).toBeLessThan(2000);
      expect(error).toBeInstanceOf(status === 200 ? TimeoutError : ServerError);
    },
  );

  it("holds for a custom fetch that ignores the signal", async () => {
    const client = makeClient({
      timeout: 50,
      retries: 0,
      fetch: () => new Promise<Response>(() => {}),
    });
    await expect(client.jobs.get("job_1")).rejects.toBeInstanceOf(TimeoutError);
  });

  it("accepts a timeout longer than a timer can hold", async () => {
    const client = makeClient({
      timeout: Infinity,
      retries: 0,
      fetch: async (_url, init) => {
        await new Promise((r) => setTimeout(r, 30));
        init!.signal!.throwIfAborted();
        return jsonResponse(200, { id: "job_1" });
      },
    });
    await expect(client.jobs.get("job_1")).resolves.toMatchObject({
      id: "job_1",
    });
  });

  it("reports a connection lost in the middle of the body as a network error", async () => {
    const api = await listen((_request, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write('{"id":');
      setTimeout(() => res.destroy(), 20);
    });
    const client = makeClient({ baseUrl: api.url, retries: 0 });
    await expect(client.jobs.get("job_1")).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("a call the caller aborts", () => {
  const claim = { queueName: "q", workerId: "w1" };

  it("rejects with the abort, not with a network error, and does not count as a failure", async () => {
    const client = makeClient({
      fetch: (_url, init) =>
        new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () =>
            reject(init!.signal!.reason),
          );
        }),
    });
    for (let i = 0; i < 6; i++) {
      const controller = new AbortController();
      const call = client.jobs.claim(claim, { signal: controller.signal });
      setTimeout(() => controller.abort(), 1);
      await expect(call).rejects.toMatchObject({ name: "AbortError" });
    }
    expect(client.getCircuitBreakerStats()).toMatchObject({
      state: "CLOSED",
      failureCount: 0,
    });
  });

  it("passes on the reason", async () => {
    const client = makeClient({ fetch: () => new Promise(() => {}) });
    const controller = new AbortController();
    const reason = new Error("shutting down");
    const call = client.jobs.claim(claim, { signal: controller.signal });
    controller.abort(reason);
    await expect(call).rejects.toBe(reason);
    // An aborted signal sends nothing.
    const fetch = vi.fn();
    await expect(
      makeClient({ fetch }).jobs.claim(claim, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("ends a wait between two attempts", async () => {
    const client = makeClient({
      retry: { maxRetries: 3, baseDelay: 60_000, maxDelay: 60_000 },
      fetch: async () => jsonResponse(503, { code: "DOWN", message: "down" }),
    });
    const controller = new AbortController();
    const call = client.jobs.heartbeat(
      "job_1",
      { workerId: "w1", leaseDurationSecs: 30, leaseId: "l1" },
      { signal: controller.signal },
    );
    setTimeout(() => controller.abort(), 20);
    await expect(call).rejects.toMatchObject({ name: "AbortError" });
  });

  it("leaves no listener on a signal that outlives the call", async () => {
    const client = makeClient({
      fetch: async () => jsonResponse(200, { jobs: [] }),
    });
    const { signal } = new AbortController();
    let listeners = 0;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((...args: Parameters<typeof add>) => {
      listeners++;
      add(...args);
    }) as typeof add;
    signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
      listeners--;
      remove(...args);
    }) as typeof remove;

    await client.jobs.claim(claim, { signal });
    expect(listeners).toBe(0);
  });

  it("honours a timeout of its own", async () => {
    const client = makeClient({ fetch: () => new Promise(() => {}) });
    await expect(
      client.jobs.claim(claim, { timeout: 20 }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });
});

describe("a body that cannot be encoded", () => {
  it.each([
    ["a BigInt", { n: 1n }],
    [
      "a cycle",
      (() => {
        const cycle: Record<string, unknown> = {};
        cycle.self = cycle;
        return cycle;
      })(),
    ],
  ])("%s throws at once, without a request", async (_n, payload) => {
    const fetch = vi.fn();
    const client = makeClient({
      fetch,
      retry: { maxRetries: 3, baseDelay: 60_000, maxDelay: 60_000 },
    });
    await expect(
      client.jobs.create({
        queueName: "q",
        payload: payload as never,
        idempotencyKey: "k1",
      }),
    ).rejects.toBeInstanceOf(TypeError);
    expect(fetch).not.toHaveBeenCalled();
    expect(client.getCircuitBreakerStats().failureCount).toBe(0);
  });
});

describe("an open circuit breaker", () => {
  const lease = { workerId: "w1", leaseId: "l1" };

  async function openBreaker() {
    let down = true;
    const paths: string[] = [];
    const client = makeClient({
      retries: 0,
      fetch: async (input) => {
        paths.push(new URL(String(input)).pathname);
        return down
          ? jsonResponse(503, { code: "DOWN", message: "down" })
          : jsonResponse(200, { success: true });
      },
    });
    for (let i = 0; i < 5; i++) await client.jobs.get("x").catch(() => {});
    expect(client.getCircuitBreakerStats().state).toBe("OPEN");
    down = false;
    paths.length = 0;
    return { client, paths };
  }

  it("lets acks and heartbeats through", async () => {
    const { client, paths } = await openBreaker();
    await client.jobs.complete("job_1", { ...lease, result: 1 });
    await client.jobs.fail("job_1", { ...lease, error: "x" });
    await client.jobs.heartbeat("job_1", { ...lease, leaseDurationSecs: 30 });
    await client.workers.heartbeat("w1", { currentJobs: 1 });
    expect(paths).toEqual([
      "/api/v1/jobs/job_1/complete",
      "/api/v1/jobs/job_1/fail",
      "/api/v1/jobs/job_1/heartbeat",
      "/api/v1/workers/w1/heartbeat",
    ]);
  });

  it("still refuses everything else", async () => {
    const { client, paths } = await openBreaker();
    for (const call of [
      () => client.jobs.create({ queueName: "q", payload: {} }),
      () => client.jobs.claim({ queueName: "q", workerId: "w1" }),
      () => client.queues.list(),
    ]) {
      await expect(call()).rejects.toBeInstanceOf(CircuitBreakerOpenError);
    }
    expect(paths).toEqual([]);
  });

  it("does not open because of acks", async () => {
    const client = makeClient({
      fetch: async () => jsonResponse(503, { code: "DOWN", message: "down" }),
    });
    for (let i = 0; i < 6; i++) {
      await client.jobs.complete("job_1", lease).catch(() => {});
    }
    expect(client.getCircuitBreakerStats().state).toBe("CLOSED");
  });

  it("counts one call once, however often it was retried", async () => {
    const client = makeClient({
      fetch: async () => jsonResponse(503, { code: "DOWN", message: "down" }),
    });
    await expect(client.jobs.get("x")).rejects.toBeInstanceOf(ServerError);
    expect(client.getCircuitBreakerStats()).toMatchObject({
      state: "CLOSED",
      failureCount: 1,
    });
  });
});

describe("an ack whose answer got lost", () => {
  const lease = { workerId: "w1", leaseId: "l1" };
  type Answer = "lost" | [number, string, string];

  function answering(...answers: Answer[]) {
    const fetch = vi.fn(async () => {
      const answer = answers.shift()!;
      if (answer === "lost") throw new TypeError("fetch failed");
      const [status, code, message] = answer;
      return jsonResponse(status, { code, message });
    });
    return { client: makeClient({ fetch }), fetch };
  }
  const completed: Answer = [409, "CONFLICT", "Job is already completed"];
  const dead: Answer = [409, "CONFLICT", "Job is already deadletter"];
  const gone: Answer = [404, "NOT_FOUND", "Resource not found"];
  const expired: Answer = [409, "LEASE_EXPIRED", "lease_id does not match"];
  const down: Answer = [503, "DOWN", "down"];
  const limited: Answer = [429, "RATE_LIMIT_EXCEEDED", "slow down"];

  it.each<[string, Answer]>([
    ["a lost connection", "lost"],
    ["a 503", down],
  ])("complete() after %s: already completed is success", async (_n, first) => {
    const { client, fetch } = answering(first, completed);
    await expect(client.jobs.complete("job_1", lease)).resolves.toEqual({
      success: true,
    });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("complete() keeps every other answer an error", async () => {
    // First attempt: nobody can have settled the job on our behalf.
    await expect(
      answering(completed).client.jobs.complete("job_1", lease),
    ).rejects.toBeInstanceOf(ConflictError);
    // Refused before it ran, so not our own earlier attempt either.
    await expect(
      answering(limited, completed).client.jobs.complete("job_1", lease),
    ).rejects.toBeInstanceOf(ConflictError);
    for (const other of [dead, expired, gone]) {
      await expect(
        answering("lost", other).client.jobs.complete("job_1", lease),
      ).rejects.toBeInstanceOf(SpooledError);
    }
  });

  // A recorded failure takes the job from the worker: older servers answer the
  // repeated call with 404, newer ones with LEASE_EXPIRED.
  it.each<[string, Answer]>([
    ["404", gone],
    ["LEASE_EXPIRED", expired],
    ["already deadletter", dead],
  ])("fail() after a lost answer: %s is success", async (_n, second) => {
    await expect(
      answering("lost", second).client.jobs.fail("job_1", {
        ...lease,
        error: "x",
      }),
    ).resolves.toEqual({ success: true });
  });

  it("fail() keeps every other answer an error", async () => {
    const failed = { ...lease, error: "x" };
    await expect(
      answering(gone).client.jobs.fail("job_1", failed),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      answering("lost", completed).client.jobs.fail("job_1", failed),
    ).rejects.toBeInstanceOf(ConflictError);
    // Refused before it ran: the failure cannot have been recorded.
    await expect(
      answering(limited, expired).client.jobs.fail("job_1", failed),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  it.each<[string, () => Response]>([
    ["404", () => new Response("404 page not found", { status: 404 })],
    ["403", () => new Response("<h1>Forbidden</h1>", { status: 403 })],
    ["409", () => jsonResponse(409, { message: "Job is already completed" })],
  ])("a %i of a proxy is repeated, for acks alone", async (_n, page) => {
    let calls = 0;
    const client = makeClient({
      fetch: async () =>
        ++calls === 1 ? page() : jsonResponse(200, { success: true }),
    });
    await expect(client.jobs.complete("job_1", lease)).resolves.toEqual({
      success: true,
    });
    expect(calls).toBe(2);
    calls = 0;
    await expect(client.jobs.get("job_1")).rejects.toBeInstanceOf(SpooledError);
    expect(calls).toBe(1);
  });

  it("an answer with the version header is the API's, whatever its body", async () => {
    let calls = 0;
    const client = makeClient({
      fetch: async () => {
        calls++;
        return new Response("", {
          status: 404,
          headers: { "X-Api-Version": "1" },
        });
      },
    });
    await expect(client.jobs.complete("job_1", lease)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    expect(calls).toBe(1);
  });

  it.each(["127.0.0.1", "localhost"])(
    "a connection that %s refuses does not count as an attempt",
    async (host) => {
      const closed = await listen(() => {});
      const { port } = new URL(closed.url);
      await new Promise((resolve) => servers.pop()!.close(resolve));
      const { fetch } = answering(gone);
      let calls = 0;
      const client = makeClient({
        baseUrl: `http://${host}:${port}`,
        // The first attempt goes to the closed port, with the error of the runtime.
        fetch: (...args) =>
          ++calls === 1 ? globalThis.fetch(...args) : fetch(),
      });
      await expect(
        client.jobs.fail("job_1", { ...lease, error: "x" }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(calls).toBe(2);
    },
  );
});

describe("Retry-After", () => {
  async function delays(
    answers: Array<[number, Record<string, string>]>,
    retry: SpooledClientConfig["retry"],
  ) {
    vi.useFakeTimers();
    const times: number[] = [];
    const client = makeClient({
      retry: { jitter: false, ...retry },
      fetch: async () => {
        times.push(Date.now());
        const [status, headers] = answers[times.length - 1] ?? [200, {}];
        return jsonResponse(status, { code: "X", message: "x" }, headers);
      },
    });
    const call = client.jobs.get("job_1").then(
      () => "ok",
      (error: Error) => error,
    );
    await vi.runAllTimersAsync();
    const outcome = await call;
    return { waits: times.slice(1).map((t, i) => t - times[i]), outcome };
  }

  it("is not cut to maxDelay on a 429", async () => {
    expect(
      await delays([[429, { "Retry-After": "60" }]], {
        maxRetries: 3,
        baseDelay: 1000,
        maxDelay: 30_000,
      }),
    ).toEqual({ waits: [60_000], outcome: "ok" });
  });

  it("counts on a 503 as well", async () => {
    expect(
      await delays([[503, { "Retry-After": "5" }]], {
        maxRetries: 3,
        baseDelay: 50,
        maxDelay: 30_000,
      }),
    ).toEqual({ waits: [5000], outcome: "ok" });
  });

  it("ends the call when the server asks for more than all retries may wait", async () => {
    const { waits, outcome } = await delays(
      [[429, { "Retry-After": "3600" }]],
      { maxRetries: 3, baseDelay: 1000, maxDelay: 30_000 },
    );
    expect(waits).toEqual([]);
    expect(outcome).toMatchObject({
      statusCode: 429,
      rateLimitInfo: { retryAfter: 3600 },
    });
  });

  it("does not add up beyond that either", async () => {
    const minute: [number, Record<string, string>] = [
      429,
      { "Retry-After": "60" },
    ];
    const { waits, outcome } = await delays([minute, minute, minute], {
      maxRetries: 3,
      baseDelay: 1000,
      maxDelay: 30_000,
    });
    expect(waits).toEqual([60_000]);
    expect(outcome).toMatchObject({ statusCode: 429 });
  });

  it("a 429 without the header waits at most maxDelay, as before", async () => {
    expect(
      await delays([[429, {}]], {
        maxRetries: 1,
        baseDelay: 1000,
        maxDelay: 20_000,
      }),
    ).toEqual({ waits: [20_000], outcome: "ok" });
  });
});
