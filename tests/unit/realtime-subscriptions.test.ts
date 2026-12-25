/**
 * What arrives: subscriptions side by side, over real sockets on this machine.
 */

import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpooledClient } from "../../src/client.js";
import {
  SpooledRealtime,
  SseRealtimeClient,
  type SpooledRealtimeOptions,
} from "../../src/realtime/index.js";
import WsWebSocket from "ws";
import { RealtimeServer } from "../support/realtime-server.js";

const until = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: 8000, interval: 5 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let server: RealtimeServer;
let realtime: SpooledRealtime;
/** `queue/job` of every job event that arrived. */
let seen: string[];

beforeEach(async () => {
  server = await new RealtimeServer().start();
});
afterEach(async () => {
  realtime?.disconnect();
  await server.stop();
});

function make(options: SpooledRealtimeOptions = {}) {
  realtime = new SpooledRealtime({ ...server.options, ...options });
  seen = [];
  realtime.onEvent((event) => {
    const data = event.data as { queueName?: string; jobId?: string };
    if (event.type === "job.created" || event.type === "job.status_changed") {
      seen.push(`${data.queueName}/${data.jobId}`);
    }
  });
  return realtime;
}

/** One new job in each of the queues a, b and c. */
function publishJobs(): void {
  for (const queue of ["a", "b", "c"]) {
    server.publish("JobCreated", {
      job_id: `${queue}1`,
      queue_name: queue,
      priority: 0,
    });
  }
}

/** What arrives of `publishJobs()`; the ping after it says that all is there. */
async function received(): Promise<string[]> {
  seen.length = 0;
  const pings: string[] = [];
  const off = realtime.on("ping", (data) => pings.push(JSON.stringify(data)));
  publishJobs();
  const mark = server.ping().slice(0, 19);
  await until(() => expect(pings.join()).toContain(mark));
  off();
  return [...seen];
}

describe("WebSocket subscriptions", () => {
  const commands = () => {
    const { commands: all } = server.openSockets[0];
    return all.map(({ cmd, queue, job_id }) =>
      [cmd, queue ?? "*", job_id ?? "*"].join(" "),
    );
  };

  it("delivers everything without one, and the sum of several", async () => {
    make();
    await realtime.connect();
    expect(await received()).toEqual(["a/a1", "b/b1", "c/c1"]);
    await realtime.subscribe({ queueName: "a" });
    await realtime.subscribe({ jobId: "b1" });
    await until(() =>
      expect(commands()).toEqual(["Subscribe a *", "Subscribe * b1"]),
    );
    expect(await received()).toEqual(["a/a1", "b/b1"]);
  });

  it("delivers nothing after the last unsubscribe, not even after a reconnect", async () => {
    make();
    await realtime.connect();
    await realtime.subscribe({ queueName: "a" });
    await realtime.unsubscribe({ queueName: "a" });
    await until(() => expect(commands()).toHaveLength(2));
    // This server, like the real one so far, now sends everything again.
    expect(server.openSockets[0].filters).toEqual([]);
    expect(await received()).toEqual([]);

    server.sockets[0].ws.terminate();
    await until(() => expect(server.sockets).toHaveLength(2));
    await until(() => expect(realtime.getState()).toBe("connected"));
    expect(await received()).toEqual([]);

    await realtime.subscribe({ queueName: "b" });
    expect(await received()).toEqual(["b/b1"]);
  });

  it("applies a subscription made before connect() from the first event on", async () => {
    make();
    await realtime.subscribe({ queueName: "b" });
    const arrived: string[] = [];
    realtime.onEvent(({ type }) => arrived.push(type));
    const connecting = realtime.connect();
    await until(() => expect(server.openSockets).toHaveLength(1));
    // Before the server has read the subscribe command.
    publishJobs();
    await connecting;
    await until(() => expect(seen).toEqual(["b/b1"]));
    expect(arrived.filter((type) => type !== "ping")).toEqual(["job.created"]);
  });

  it("keeps a narrower subscription when a wider one goes", async () => {
    make();
    await realtime.connect();
    await realtime.subscribe({ queueName: "a" });
    await realtime.subscribe({ jobId: "a1", queueName: "a" });
    await realtime.unsubscribe({ queueName: "a" });
    expect(await received()).toEqual(["a/a1"]);
    // The order of the fields does not matter.
    await realtime.unsubscribe({ queueName: "a", jobId: "a1" });
    expect(await received()).toEqual([]);
    await until(() => expect(server.openSockets[0].filters).toEqual([]));
  });

  it("installs the subscriptions again after a reconnect, once each", async () => {
    make();
    await realtime.subscribe({ queueName: "a" });
    await realtime.connect();
    await realtime.subscribe({ queueName: "a" });
    await realtime.subscribe({ queueName: "c" });
    await server.stop();
    await server.start();
    await until(() => expect(server.openSockets).toHaveLength(1));
    await until(() =>
      expect(commands()).toEqual(["Subscribe a *", "Subscribe c *"]),
    );
    expect(await received()).toEqual(["a/a1", "c/c1"]);
  });

  it("filters by worker, which the server cannot", async () => {
    make();
    await realtime.connect();
    await realtime.subscribe({ queueName: "a" });
    await until(() => expect(commands()).toHaveLength(1));
    // Needs all events, and the server already leaves some out.
    await realtime.subscribe({ workerId: "w1" });
    await until(() => expect(server.sockets).toHaveLength(2));
    await until(() => expect(realtime.getState()).toBe("connected"));

    const workers: string[] = [];
    realtime.on("worker.heartbeat", (data) => workers.push(data.workerId));
    server.publish("WorkerHeartbeat", { worker_id: "w1", status: "healthy" });
    server.publish("WorkerHeartbeat", { worker_id: "w2", status: "healthy" });
    expect(await received()).toEqual(["a/a1"]);
    expect(workers).toEqual(["w1"]);
  });

  it("an empty filter is every event", async () => {
    make();
    await realtime.connect();
    await realtime.subscribe({ queueName: "a" });
    await realtime.subscribe({});
    await until(() => expect(server.openSockets).toHaveLength(1));
    await until(() => expect(realtime.getState()).toBe("connected"));
    expect(await received()).toEqual(["a/a1", "b/b1", "c/c1"]);
  });

  it("disconnect() forgets the subscriptions", async () => {
    make();
    await realtime.connect();
    await realtime.subscribe({ queueName: "a" });
    realtime.disconnect();
    await realtime.connect();
    await until(() => expect(server.openSockets).toHaveLength(1));
    expect(await received()).toEqual(["a/a1", "b/b1", "c/c1"]);
  });

  it("gives every event its time", async () => {
    make();
    const times: string[] = [];
    realtime.onEvent(({ timestamp }) => times.push(timestamp));
    await realtime.connect();
    await until(() => expect(times).toEqual(["2026-01-01T00:00:00Z"]));
  });
});

describe("SSE subscriptions", () => {
  it("opens a stream for each and closes only the one that is unsubscribed", async () => {
    make({ type: "sse" });
    await realtime.subscribe({ queueName: "a" });
    await realtime.subscribe({ queueName: "b" });
    await realtime.subscribe({ jobId: "c1" });
    expect(server.openStreams).toEqual([
      "/events?queue=a",
      "/events?queue=b",
      "/events/jobs/c1",
    ]);
    publishJobs();
    await until(() => expect([...seen].sort()).toEqual(["a/a1", "b/b1"]));

    await realtime.unsubscribe({ queueName: "zzz" });
    await realtime.unsubscribe({ queueName: "a" });
    await until(() =>
      expect(server.openStreams).toEqual([
        "/events?queue=b",
        "/events/jobs/c1",
      ]),
    );
    expect(realtime.getState()).toBe("connected");

    await realtime.unsubscribe({ queueName: "b" });
    await realtime.unsubscribe({ jobId: "c1" });
    expect(realtime.getState()).toBe("disconnected");
    await until(() => expect(server.openStreams).toEqual([]));
  });

  it("subscribes made at the same time all count, and disconnect() closes all", async () => {
    make({ type: "sse" });
    await Promise.all(
      ["a", "b", "b"].map((queueName) => realtime.subscribe({ queueName })),
    );
    expect(server.openStreams).toEqual(["/events?queue=a", "/events?queue=b"]);
    realtime.disconnect();
    expect(realtime.getState()).toBe("disconnected");
    await until(() => expect(server.openStreams).toEqual([]));
    await pause(100);
    expect(server.streams).toHaveLength(2);
  });

  it("replaces the stream of all events without losing one", async () => {
    make({ type: "sse" });
    await realtime.connect();
    expect(server.openStreams).toEqual(["/events"]);
    server.mute = true;
    const subscribing = realtime.subscribe({ queueName: "b" });
    await until(() => expect(server.attempts).toHaveLength(2));
    publishJobs(); // the new stream is not open yet
    await until(() => expect(seen).toEqual(["b/b1"]));

    server.mute = false;
    realtime.unsubscribe({ queueName: "zzz" });
    void subscribing.catch(() => {});
    realtime.disconnect();

    await realtime.connect();
    await realtime.subscribe({ queueName: "b" });
    await until(() => expect(server.openStreams).toEqual(["/events?queue=b"]));
  });

  it("goes on when the job of one subscription is finished", async () => {
    make({ type: "sse" });
    const statuses: string[] = [];
    realtime.on("job.status_changed", (data) => statuses.push(data.newStatus));
    await realtime.subscribe({ jobId: "a1" });
    await realtime.subscribe({ queueName: "b" });
    const status = { job_id: "a1", queue_name: "a", old_status: "processing" };
    server.publish("JobStatusChange", { ...status, new_status: "completed" });
    await until(() => expect(statuses).toEqual(["completed"]));
    server.streams[0].response.end();
    await pause(150);
    expect(server.streams).toHaveLength(2);
    expect(realtime.getState()).toBe("connected");
    await realtime.unsubscribe({ queueName: "b" });
    expect(realtime.getState()).toBe("disconnected");
  });

  it("ends without an error when its only job is finished", async () => {
    const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
    try {
      make({ type: "sse" });
      const follow = async (job: string) => {
        await realtime.subscribe({ jobId: job });
        const finished = { job_id: job, queue_name: "a", old_status: "" };
        server.publish("JobStatusChange", {
          ...finished,
          new_status: "completed",
        });
        server.streams.at(-1)?.response.end();
        await until(() => expect(realtime.getState()).toBe("disconnected"));
      };
      await follow("a1");
      expect(warn).not.toHaveBeenCalled();

      const changes: unknown[][] = [];
      realtime.onStateChange((...change) => changes.push(change));
      await follow("a2");
      expect(changes.at(-1)).toEqual(["disconnected"]);
    } finally {
      warn.mockRestore();
    }
  });

  it("a job that does not exist is refused once, and nothing else changes", async () => {
    server.refuse = (request) =>
      request.url?.includes("/jobs/") ? 404 : undefined;
    make({ type: "sse" });
    await realtime.connect();
    await expect(realtime.subscribe({ jobId: "gone" })).rejects.toThrow(/404/);
    await expect(realtime.subscribe({ jobId: "a/b" })).rejects.toThrow(
      /job id/,
    );
    await pause(150);
    expect(server.attempts).toHaveLength(2);
    expect(realtime.getState()).toBe("connected");
    publishJobs();
    await until(() => expect(seen).toEqual(["a/a1", "b/b1", "c/c1"]));
  });

  it("is still connected when one subscription has given up", async () => {
    server.refuse = (request) =>
      request.url?.includes("queue=secret") ? 403 : undefined;
    make({ type: "sse", maxReconnectAttempts: 1 });
    await realtime.connect();
    await expect(realtime.subscribe({ queueName: "secret" })).rejects.toThrow(
      /403/,
    );
    await until(() => expect(server.attempts).toHaveLength(3));
    await pause(50);
    expect(server.openStreams).toEqual(["/events"]);
    expect(realtime.getState()).toBe("connected");
    realtime.disconnect();
    await until(() => expect(server.openStreams).toEqual([]));
  });

  it("does not follow a redirect", async () => {
    server.refuse = () => 302;
    make({ type: "sse", autoReconnect: false });
    await expect(realtime.connect()).rejects.toThrow(/302.*redirect/s);
    expect(server.attempts).toHaveLength(1);
  });
});

describe("a dead connection", () => {
  afterEach(() => void vi.useRealTimers());

  it.each(["websocket", "sse"] as const)(
    "%s: is noticed after a minute of silence and replaced",
    async (type) => {
      vi.useFakeTimers({
        toFake: ["setTimeout", "clearTimeout", "Date"],
        shouldAdvanceTime: true,
      });
      make({ type });
      const events: unknown[] = [];
      realtime.onEvent((event) => events.push(event));
      await realtime.connect();
      const connections = () =>
        type === "sse" ? server.streams.length : server.sockets.length;

      const transport = (realtime as any).client;
      const connection = type === "sse" ? transport.everything : transport;
      // A server that is alive but quiet: comments, or answers to a ping.
      for (let i = 0; i < 12; i++) {
        if (type === "sse") {
          const before = Date.now();
          server.streams[0].response.write(": ping\n\n");
          await until(() =>
            expect(connection.lastHeard).toBeGreaterThanOrEqual(before),
          );
        }
        await vi.advanceTimersByTimeAsync(14_000);
        await until(() => expect(connection.probed).toBe(false));
      }
      expect(connections()).toBe(1);

      // The network is gone: what the client sends is never read.
      for (const { ws } of server.sockets) ws.pause();
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(14_000);
        await pause(20);
      }
      await until(() => expect(connections()).toBe(2));
      await until(() => expect(realtime.getState()).toBe("connected"));
      for (const { ws } of server.sockets) ws.terminate();
    },
  );
});

it("SSE: a 404 of a proxy whose backend restarts does not end a job stream", async () => {
  make({ type: "sse" });
  await realtime.subscribe({ jobId: "a1" });
  server.refuse = () => 404;
  server.refusedBy = "proxy";
  server.streams[0].response.destroy();
  await until(() => expect(server.attempts.length).toBeGreaterThan(3));
  server.refuse = () => undefined;
  await until(() => expect(server.openStreams).toEqual(["/events/jobs/a1"]));
});

describe("SSE subscriptions around a failed or ended connect()", () => {
  it("disconnect() during connect() leaves no stream, whatever the code after it does", async () => {
    server.mute = true;
    make({ type: "sse" });
    let done = false;
    void (async () => {
      await realtime.connect();
      await realtime.subscribe({ queueName: "a" });
      await realtime.subscribe({ queueName: "b" });
      done = true;
    })();
    await until(() => expect(server.attempts).toHaveLength(1));
    realtime.disconnect();
    server.mute = false;
    await until(() => expect(done).toBe(true));
    await pause(100);
    expect(server.attempts).toHaveLength(1);
    expect(realtime.getState()).toBe("disconnected");

    // The next connect() opens what was asked for.
    await realtime.connect();
    expect(server.openStreams).toEqual(["/events?queue=a", "/events?queue=b"]);
  });

  it("subscribe() opens a stream after an ordinary disconnect(), as ever", async () => {
    make({ type: "sse" });
    await realtime.connect();
    realtime.disconnect();
    await realtime.subscribe({ queueName: "a" });
    expect(server.openStreams).toEqual(["/events?queue=a"]);
  });

  it("a first subscribe() that fails stops; one on a connection that is up goes on", async () => {
    make({ type: "sse" });
    server.refuse = () => 503;
    await expect(realtime.subscribe({ queueName: "a" })).rejects.toThrow();
    const { length } = server.attempts;
    await pause(150);
    expect(server.attempts).toHaveLength(length);
    expect(realtime.getState()).toBe("disconnected");

    server.refuse = () => undefined;
    await realtime.connect();
    server.refuse = (request) =>
      /queue=b/.test(request.url!) ? 503 : undefined;
    await expect(realtime.subscribe({ queueName: "b" })).rejects.toThrow();
    server.refuse = () => undefined;
    await until(() => expect(server.openStreams).toHaveLength(2));
  });
});

describe("the WebSocket class", () => {
  it.runIf(typeof WebSocket !== "undefined")(
    "is that of the runtime, which takes the way of the program's `fetch`",
    async () => {
      const holder = globalThis as unknown as Record<symbol, any>;
      // Which of the two the runtime reads depends on its version; some set both.
      const before = [1, 2]
        .map((version) => Symbol.for(`undici.globalDispatcher.${version}`))
        .filter((symbol) => holder[symbol])
        .map((symbol) => [symbol, holder[symbol]] as const);
      // Like undici's `new Agent({ connect })` with certificates of its own.
      class Agent {
        own: any;
        constructor(own: any) {
          this.own = own;
        }
        dispatch(options: object, handler: unknown) {
          const origin = server.options.baseUrl;
          return this.own.dispatch({ ...options, origin }, handler);
        }
      }
      for (const [symbol, own] of before) holder[symbol] = new Agent(own);
      try {
        make({ type: "websocket" });
        (realtime as any).client.options.wsUrl = "ws://no-such-host.invalid";
        await realtime.connect();
        expect(server.openSockets).toHaveLength(1);
      } finally {
        for (const [symbol, own] of before) holder[symbol] = own;
      }
    },
  );

  it("can be chosen", async () => {
    const urls: string[] = [];
    class Mine extends WsWebSocket {
      constructor(url: string) {
        super(url);
        urls.push(url);
      }
    }
    make({ WebSocket: Mine }); // the class of `ws` fits without a cast
    await realtime.connect();
    expect(urls).toEqual([`${server.options.wsUrl}/api/v1/ws?token=token`]);
    expect(server.openSockets).toHaveLength(1);
  });
});

it.each(["websocket", "sse"] as const)(
  "%s: a listener that connects again on `disconnected` hears the states in order",
  async (type) => {
    make({ type });
    await realtime.connect();
    const states: string[] = [];
    realtime.onStateChange((state) => {
      states.push(state);
      if (state === "disconnected" && states.length === 1) {
        void realtime.connect();
      }
    });
    realtime.disconnect();
    await until(() => expect(realtime.getState()).toBe("connected"));
    expect(states).toEqual(["disconnected", "connecting", "connected"]);
  },
);

describe("SpooledClient.realtime()", () => {
  it("uses the client's own fetch for event streams", async () => {
    const urls: string[] = [];
    const client = new SpooledClient({
      accessToken: "token",
      baseUrl: server.options.baseUrl,
      fetch: (input, init) => {
        urls.push(String(input));
        return fetch(input, init);
      },
    });
    realtime = await client.realtime({ type: "sse" });
    await realtime.connect();
    expect(urls).toEqual([`${server.options.baseUrl}/api/v1/events`]);
  });

  it.each(["websocket", "sse"] as const)(
    "%s: ends when an access token without a successor is refused",
    async (type) => {
      let revoked = false;
      const client = new SpooledClient({
        accessToken: "token",
        baseUrl: server.options.baseUrl,
        fetch: (input, init) =>
          String(input).endsWith("/auth/me")
            ? Promise.resolve(
                Response.json(
                  { code: "UNAUTHORIZED", message: "Session ended" },
                  { status: 401 },
                ),
              )
            : fetch(input, init),
      });
      server.refuse = () => (revoked ? 401 : undefined);
      realtime = await client.realtime({ type, reconnectDelay: 5 });
      const ends: string[] = [];
      realtime.onStateChange((state, error) => {
        if (state === "disconnected") ends.push(String(error));
      });
      await realtime.connect();
      revoked = true;
      for (const { ws } of server.sockets) ws.terminate();
      for (const { response } of server.streams) response.destroy();
      await until(() => expect(ends).toHaveLength(1));
      expect(ends[0]).toContain("AuthenticationError");
    },
  );

  it.each([401, 403, 404])(
    "a %i of a proxy to its login does not end the connection",
    async (status) => {
      let away = false;
      let logins = 0;
      const run = Buffer.from(JSON.stringify({ exp: 1 })).toString("base64url");
      const client = new SpooledClient({
        apiKey: "sk_test_1",
        baseUrl: server.options.baseUrl,
        fetch: async () => {
          logins++;
          return away
            ? new Response("<h1>No</h1>", { status })
            : Response.json({ access_token: `x.${run}.x` }); // asks each time
        },
      });
      realtime = await client.realtime({ reconnectDelay: 5 });
      const states: string[] = [];
      realtime.onStateChange((state) => states.push(state));
      await realtime.connect();
      away = true;
      logins = 0;
      server.sockets[0].ws.terminate();
      await until(() => expect(logins).toBeGreaterThan(3));
      expect(states).not.toContain("disconnected");
      away = false;
      await until(() => expect(realtime.getState()).toBe("connected"));
    },
  );

  it("stops a login that nobody waits for any more", async () => {
    const claims = Buffer.from(JSON.stringify({ exp: 1 })); // run out: login again
    const jwt = `x.${claims.toString("base64url")}.x`;
    const signals: AbortSignal[] = [];
    const client = new SpooledClient({
      apiKey: "sk_test_1",
      baseUrl: server.options.baseUrl,
      fetch: async (_input, init) => {
        signals.push(init!.signal!);
        if (signals.length < 3) {
          return Response.json({ access_token: jwt });
        }
        return new Promise(() => {});
      },
    });
    const [one, two] = [await client.realtime(), await client.realtime()];
    const connects = [one.connect(), two.connect()];
    await until(() => expect(signals).toHaveLength(3));
    one.disconnect();
    expect(signals[2].aborted).toBe(false);
    client.close();
    expect(signals[2].aborted).toBe(true);
    await Promise.all(connects); // cut off, which is no error
  });
});

describe("the classes themselves", () => {
  it("SseRealtimeClient applies a filter the server cannot", async () => {
    const client = new SseRealtimeClient(server.options);
    const events: string[] = [];
    client.onEvent(({ type }) => events.push(type));
    await client.connect({ workerId: "w1" });
    publishJobs();
    server.publish("WorkerHeartbeat", { worker_id: "w1", status: "healthy" });
    await until(() => expect(events).toEqual(["worker.heartbeat"]));
    client.disconnect();
  });
});

describe("the process", () => {
  // Runs the sources in a process of its own: vitest keeps this one alive.
  it.each([
    // The WebSocket of the runtime waits long for a server that is gone.
    ["websocket", "a server that answers", "undefined"],
    ["websocket", "a server that is gone", '(await import("ws")).default'],
    ["sse", "a server that is gone", "undefined"],
  ])(
    "%s: nothing keeps it alive after disconnect() (%s, class: %s)",
    async (type, _state, chosen) => {
      const waits = type === "websocket" && chosen === "undefined";
      const script = `
        const { SpooledRealtime } = await import("./src/realtime/index.ts");
        const options = { ...${JSON.stringify({ ...server.options, type })},
          WebSocket: ${chosen}, retryInitialConnect: true };
        const open = new SpooledRealtime(options);
        await open.connect();
        await open.subscribe({ queueName: "a" });
        const away = new SpooledRealtime({ ...options,
          baseUrl: "http://127.0.0.1:9", wsUrl: "ws://127.0.0.1:9" });
        await away.connect().catch(() => {});
        process.send("ready");
        process.once("message", () => {
          process.disconnect();
          open.disconnect();
          away.disconnect();
        });
      `;
      const child = spawn(
        process.execPath,
        ["--import", "tsx", "--input-type=module", "-e", script],
        { stdio: ["ignore", "inherit", "inherit", "ipc"] },
      );
      const exited = new Promise((resolve) => child.once("exit", resolve));
      await new Promise((resolve) => child.once("message", resolve));
      // The server does not answer the goodbye, as after a cable was pulled.
      if (!waits) for (const { ws } of server.sockets) ws.pause();
      const asked = Date.now();
      child.send("stop");
      expect(await exited).toBe(0);
      expect(Date.now() - asked).toBeLessThan(15_000);
    },
    30_000,
  );
});
