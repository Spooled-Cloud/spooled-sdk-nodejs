/**
 * The life of a realtime connection, over real sockets on this machine: how a
 * connect ends, what an outage does, and what disconnect() leaves behind.
 */

/* eslint-disable no-unused-vars -- TS function-type parameter names */

import { createServer, type Server } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  SseRealtimeClient,
  WebSocketRealtimeClient,
  type ConnectionState,
  type RealtimeConnectionOptions,
} from "../../src/realtime/index.js";
import WsWebSocket from "ws";
import { AuthenticationError, NetworkError } from "../../src/errors.js";
import { RealtimeServer } from "../support/realtime-server.js";

const until = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: 8000, interval: 5 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How a promise ended, or "pending" when it does not end. */
async function outcome(promise: Promise<unknown>, ms = 4000): Promise<string> {
  return Promise.race([
    promise.then(
      () => "resolved",
      (error: Error) => `rejected: ${error.message}`,
    ),
    pause(ms).then(() => "pending"),
  ]);
}

type Transport = [
  name: string,
  Client: typeof WebSocketRealtimeClient | typeof SseRealtimeClient,
  options: Partial<RealtimeConnectionOptions>,
];
const transports: Transport[] = [
  ["WebSocket", WebSocketRealtimeClient, { WebSocket: WsWebSocket }],
  ["SSE", SseRealtimeClient, {}],
];
if (typeof WebSocket !== "undefined") {
  // Node.js 22 and later. It reports a refused handshake without a reason, on
  // version 22 with `error` alone.
  transports.push(["built-in WebSocket", WebSocketRealtimeClient, {}]);
}

describe.each(transports)("%s connection", (name, Client, transportOptions) => {
  const explains = name !== "built-in WebSocket";
  let server: RealtimeServer;
  let client: WebSocketRealtimeClient | SseRealtimeClient;
  let states: ConnectionState[];

  const make = (options: Partial<RealtimeConnectionOptions> = {}) => {
    client = new Client({
      ...server.options,
      ...transportOptions,
      ...options,
    });
    states = [];
    client.onStateChange((state) => states.push(state));
    return client;
  };
  const openConnections = () =>
    name === "SSE" ? server.openStreams.length : server.openSockets.length;

  beforeEach(async () => {
    server = await new RealtimeServer().start();
  });
  afterEach(async () => {
    client?.disconnect();
    await server.stop();
  });

  /** Ends the open connection from the side of the server. */
  const drop = () => {
    if (name === "SSE") server.streams.at(-1)!.response.destroy();
    else server.sockets.at(-1)!.ws.terminate();
  };

  it("a first connect to a server that is away rejects, and that is all", async () => {
    await server.stop();
    make();
    expect(await outcome(client.connect())).toMatch(/^rejected: /);
    expect(states).toEqual(["connecting", "disconnected"]);

    await server.start();
    await pause(150);
    expect(server.attempts).toEqual([]);
    expect(await outcome(client.connect())).toBe("resolved");
    // From now on it stays connected.
    drop();
    await until(() => expect(server.attempts).toHaveLength(2));
    await until(() => expect(client.getState()).toBe("connected"));
  });

  it("goes on after a failed first connect when it is told to", async () => {
    await server.stop();
    make({ retryInitialConnect: true });
    expect(await outcome(client.connect())).toMatch(/^rejected: /);
    expect(client.getState()).toBe("reconnecting");

    await server.start();
    await until(() => expect(client.getState()).toBe("connected"));
    expect(openConnections()).toBe(1);
  });

  it("survives an outage longer than ten attempts", async () => {
    make({ reconnectDelay: 2, maxReconnectDelay: 5 });
    await client.connect();
    await server.stop();
    await until(() => {
      const tries = states.filter((state) => state === "connecting").length;
      expect(tries).toBeGreaterThan(20);
    });
    expect(states).not.toContain("disconnected");

    await server.start();
    await until(() => expect(client.getState()).toBe("connected"));
    await pause(50);
    expect(openConnections()).toBe(1);
  });

  it("makes one attempt at a time and counts it once", async () => {
    make({ maxReconnectAttempts: 4 });
    await client.connect();
    server.refuse = () => 503;
    const before = server.attempts.length;
    drop();

    await until(() => expect(client.getState()).toBe("disconnected"));
    await pause(200);
    expect(server.attempts.length - before).toBe(4);
    expect(states).toEqual([
      "connecting",
      "connected",
      ...Array.from({ length: 4 }, () => ["reconnecting", "connecting"]).flat(),
      "disconnected",
    ]);
  });

  it("disconnect() during an outage ends it for good", async () => {
    make();
    await client.connect();
    await server.stop();
    await until(() =>
      expect(states.filter((s) => s === "reconnecting").length).toBe(3),
    );
    client.disconnect();
    await server.start();
    await pause(300);
    expect(client.getState()).toBe("disconnected");
    expect(server.attempts).toHaveLength(1);
  });

  it("disconnect() while the token is on its way cancels the connect", async () => {
    let deliver!: (token: string) => void;
    let signal: AbortSignal | undefined;
    make({
      tokenProvider: (_force, attemptSignal) => {
        signal = attemptSignal;
        return new Promise((resolve) => (deliver = resolve));
      },
    });
    const connecting = client.connect();
    await until(() => expect(deliver).toBeDefined());
    client.disconnect();
    expect(await outcome(connecting)).toBe("resolved");
    expect(signal?.aborted).toBe(true);

    deliver("late");
    await pause(100);
    expect(server.attempts).toHaveLength(0);
    expect(states).toEqual(["connecting", "disconnected"]);
  });

  it("disconnect() during the handshake cancels the connect", async () => {
    server.mute = true;
    make();
    const connecting = client.connect();
    await until(() => expect(server.attempts).toHaveLength(1));
    client.disconnect();
    expect(await outcome(connecting)).toBe("resolved");
    expect(client.getState()).toBe("disconnected");
  });

  it("disconnect() during connect() is no unhandled rejection, however it is awaited", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      server.mute = true;
      make();
      const after = vi.fn();
      void client.connect();
      void client.connect().then(after);
      void (async () => {
        await client.connect();
        after();
      })();
      await until(() => expect(server.attempts).toHaveLength(1));
      client.disconnect();
      await until(() => expect(after).toHaveBeenCalledTimes(2));
      await pause(50);
      expect(unhandled).not.toHaveBeenCalled();
      expect(client.getState()).toBe("disconnected");
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("disconnect() and connect() at once leave exactly one connection", async () => {
    make();
    const first = client.connect();
    client.disconnect();
    const second = client.connect();
    expect(await outcome(first)).toBe("resolved");
    expect(await outcome(second)).toBe("resolved");
    await pause(100);
    expect(openConnections()).toBe(1);
    expect(client.getState()).toBe("connected");
  });

  it("a second connect() joins the first, and one during the back-off tries at once", async () => {
    make({ reconnectDelay: 60_000, maxReconnectDelay: 60_000 });
    await Promise.all([client.connect(), client.connect()]);
    expect(client.getState()).toBe("connected");
    expect(server.attempts).toHaveLength(1);

    await server.stop();
    await until(() => expect(client.getState()).toBe("reconnecting"));
    await server.start();
    expect(await outcome(client.connect())).toBe("resolved");
    await pause(50);
    expect(openConnections()).toBe(1);
  });

  it.each([401, 403])(
    "gets a new token after a %i, once the connection was up",
    async (status) => {
      const forced: Array<boolean | undefined> = [];
      make({
        tokenProvider: async (force) => {
          forced.push(force);
          return force ? "good" : "old";
        },
      });
      await client.connect();
      server.refuse = (request) =>
        /good/.test(request.url + String(request.headers.authorization))
          ? undefined
          : status;
      drop();
      await until(() => expect(server.attempts.at(-1)).toBe("good"));
      await until(() => expect(client.getState()).toBe("connected"));
      expect(forced).toEqual([false, false, true]);
    },
  );

  it.runIf(explains)(
    "a first connect whose cached token is refused tries a new one",
    async () => {
      server.refuse = (request) =>
        /good/.test(request.url + String(request.headers.authorization))
          ? undefined
          : 401;
      make({ tokenProvider: async (force) => (force ? "good" : "old") });
      expect(await outcome(client.connect())).toBe("resolved");
      expect(server.attempts).toEqual(["old", "good"]);
      expect(states).toEqual(["connecting", "connected"]);
    },
  );

  it("a first connect whose token is refused for good rejects and stops", async () => {
    server.refuse = () => 401;
    make();
    expect(await outcome(client.connect())).toMatch(/^rejected: /);
    const { length } = server.attempts;
    expect(length).toBeLessThanOrEqual(2);
    await pause(150);
    expect(server.attempts).toHaveLength(length);
    expect(client.getState()).toBe("disconnected");
  });

  it("asks again for a new token when getting one failed", async () => {
    const forced: Array<boolean | undefined> = [];
    make({
      tokenProvider: async (force) => {
        forced.push(force);
        if (forced.length === 3) throw new NetworkError("login is down");
        return "token";
      },
    });
    await client.connect();
    server.refuse = () => (forced.length === 2 ? 401 : undefined);
    drop();
    await until(() => expect(forced).toHaveLength(4));
    await until(() => expect(client.getState()).toBe("connected"));
    expect(forced).toEqual([false, false, true, true]);
  });

  it("a connect() during the back-off replaces the planned attempt", async () => {
    let asked = 0;
    let slow = false;
    make({
      reconnectDelay: 100,
      maxReconnectDelay: 100,
      tokenProvider: async () => {
        asked++;
        if (slow) await pause(400);
        return "token";
      },
    });
    await client.connect();
    slow = true;
    drop();
    await until(() => expect(client.getState()).toBe("reconnecting"));
    expect(await outcome(client.connect())).toBe("resolved");
    expect(asked).toBe(2);
    expect(openConnections()).toBe(1);
  });

  it("a connection that is dropped at once does not count as healthy", async () => {
    make({ maxReconnectAttempts: 3 });
    client.onStateChange((state) => {
      if (state === "connected") drop();
    });
    await client.connect();
    await until(() => expect(client.getState()).toBe("disconnected"));
    expect(server.attempts).toHaveLength(4);
  });

  it("a 403 does not make every attempt ask for a new token", async () => {
    const forced: Array<boolean | undefined> = [];
    make({
      tokenProvider: async (force) => {
        forced.push(force);
        return "token";
      },
    });
    await client.connect();
    server.refuse = () => 403;
    drop();
    await until(() => expect(forced.length).toBeGreaterThan(6));
    expect(forced.filter(Boolean)).toHaveLength(1);
  });

  it.each([404, 403, 401, 502])(
    "a %i of a proxy while the API restarts is an outage like any other",
    async (status) => {
      const forced: Array<boolean | undefined> = [];
      make({
        tokenProvider: async (force) => {
          forced.push(force);
          return "token";
        },
      });
      await client.connect();
      server.refuse = () => status;
      server.refusedBy = "proxy";
      drop();
      await until(() => expect(forced.length).toBeGreaterThan(8));
      expect(states).not.toContain("disconnected");
      // The class of the runtime does not say whose answer it was.
      expect(forced.filter(Boolean)).toHaveLength(explains ? 0 : 1);
      server.refuse = () => undefined;
      await until(() => expect(client.getState()).toBe("connected"));
    },
  );

  it("goes back to its token when there is no new one after a 403", async () => {
    make({
      tokenProvider: async (force) => {
        if (force) throw new Error("only one token");
        return "token";
      },
    });
    await client.connect();
    server.refuse = () => 403;
    drop();
    await until(() => expect(server.attempts.length).toBeGreaterThan(3));
    server.refuse = () => undefined;
    await until(() => expect(client.getState()).toBe("connected"));
  });

  describe("an end that is not the user's", () => {
    let heard: Array<[ConnectionState, string | undefined]>;
    const listen = () => {
      heard = [];
      client.onStateChange((state, error) =>
        heard.push([state, error?.message]),
      );
    };
    const gaveUp = async (reason: RegExp) => {
      await until(() => expect(client.getState()).toBe("disconnected"));
      expect(heard.at(-1)![0]).toBe("disconnected");
      expect(heard.at(-1)![1]).toMatch(reason);
      const attempts = server.attempts.length;
      await pause(150);
      expect(server.attempts).toHaveLength(attempts);
    };

    it("comes with its reason when the login is refused", async () => {
      let revoked = false;
      let asked = 0;
      make({
        tokenProvider: async () => {
          asked++;
          if (revoked) throw new AuthenticationError("Invalid API key");
          return "token";
        },
      });
      listen();
      await client.connect();
      expect(heard[1]).toEqual(["connected", undefined]);
      revoked = true;
      drop();
      await gaveUp(/Invalid API key/);
      expect(asked).toBe(2);
      // The program may try again once it has put things right.
      revoked = false;
      expect(await outcome(client.connect())).toBe("resolved");
    });

    it.runIf(explains)("comes when new tokens are refused too", async () => {
      make();
      listen();
      await client.connect();
      server.refuse = () => 401;
      drop();
      await gaveUp(/401/);
      expect(server.attempts).toHaveLength(5); // one open, one old, three new
    });

    it("comes when the token provider always throws", async () => {
      let broken = false;
      make({
        reconnectDelay: 1,
        maxReconnectDelay: 2,
        tokenProvider: async () => {
          if (broken) throw new Error("no such setting");
          return "token";
        },
      });
      listen();
      await client.connect();
      broken = true;
      drop();
      await gaveUp(/no such setting/);
      expect(heard.filter(([state]) => state === "connecting")).toHaveLength(
        11,
      );
    });

    it("does not come while the login is only out of reach", async () => {
      let away = false;
      let asked = 0;
      make({
        reconnectDelay: 1,
        maxReconnectDelay: 2,
        tokenProvider: async () => {
          asked++;
          if (away) throw new NetworkError("fetch failed");
          return "token";
        },
      });
      await client.connect();
      away = true;
      drop();
      await until(() => expect(asked).toBeGreaterThan(25));
      expect(states).not.toContain("disconnected");
      away = false;
      await until(() => expect(client.getState()).toBe("connected"));
    });

    it("is a process warning when nobody listens for the state", async () => {
      const warn = vi
        .spyOn(process, "emitWarning")
        .mockImplementation(() => {});
      try {
        let revoked = false;
        const silent = new Client({
          ...server.options,
          ...transportOptions,
          tokenProvider: async () => {
            if (revoked) throw new AuthenticationError("Invalid API key");
            return "token";
          },
        });
        client = silent;
        await silent.connect();
        revoked = true;
        drop();
        await until(() => expect(warn).toHaveBeenCalledTimes(1));
        expect(String(warn.mock.calls[0][0])).toContain("Invalid API key");
      } finally {
        warn.mockRestore();
      }
    });
  });

  it("an outage does not ask for a new token each time", async () => {
    const forced: Array<boolean | undefined> = [];
    make({
      tokenProvider: async (force) => {
        forced.push(force);
        return "token";
      },
    });
    await client.connect();
    await server.stop();
    await until(() => expect(forced.length).toBeGreaterThan(5));
    // Once where the runtime does not say why the connection failed.
    expect(forced.filter(Boolean)).toHaveLength(explains ? 0 : 1);
  });

  it("a listener that throws or disconnects does not disturb the connection", async () => {
    make();
    const seen: string[] = [];
    client.onStateChange((state) => {
      if (state === "connecting") throw new Error("listener");
      if (state === "connected") client.disconnect();
    });
    client.onStateChange((state) => seen.push(state));
    await outcome(client.connect());
    await until(() => expect(openConnections()).toBe(0));
    expect(seen).toEqual(["connecting", "connected", "disconnected"]);
  });

  it("delivers nothing after disconnect()", async () => {
    make();
    const events: unknown[] = [];
    client.on("job.created", (event) => {
      events.push(event);
      client.disconnect();
    });
    await client.connect();
    await until(() => expect(openConnections()).toBe(1));
    for (const id of ["1", "2", "3"]) {
      server.publish("JobCreated", { job_id: id, queue_name: "a" });
    }
    await until(() => expect(openConnections()).toBe(0));
    expect(events).toHaveLength(1);
  });

  it("gives up after a given number of attempts", async () => {
    await server.stop();
    make({ maxReconnectAttempts: 0 });
    expect(await outcome(client.connect())).toMatch(/^rejected/);
    expect(client.getState()).toBe("disconnected");
    make({ autoReconnect: false });
    expect(await outcome(client.connect())).toMatch(/^rejected/);
    expect(client.getState()).toBe("disconnected");
  });
});

it("an address that cannot work is told once, without the token in it", async () => {
  const client = new WebSocketRealtimeClient({
    baseUrl: "http://127.0.0.1",
    wsUrl: "ws://[broken",
    token: "secret",
    WebSocket: WsWebSocket,
  });
  expect(await outcome(client.connect())).toMatch(/^rejected: .*token=\*\*\*/);
  expect(client.getState()).toBe("disconnected");
});

describe("a server that says nothing", () => {
  let silent: Server;
  afterEach(() => {
    vi.useRealTimers();
    silent?.close();
  });

  it.each(transports)(
    "%s: connect() ends after 30 seconds",
    async (_name, Client, options) => {
      const sockets: Array<{ destroy(): void }> = [];
      silent = createServer((socket) => sockets.push(socket));
      await new Promise<void>((resolve) =>
        silent.listen(0, "127.0.0.1", resolve),
      );
      const { port } = silent.address() as AddressInfo;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const client = new Client({
        baseUrl: `http://127.0.0.1:${port}`,
        wsUrl: `ws://127.0.0.1:${port}`,
        token: "token",
        ...options,
      });
      const failed = vi.fn();
      client.connect().catch(failed);
      while (sockets.length === 0) await new Promise(setImmediate);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(failed).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_100);
      expect(failed).toHaveBeenCalledTimes(1);
      expect(String(failed.mock.calls[0][0])).toMatch(/30 seconds/);
      expect(client.getState()).toBe("disconnected");
      for (const socket of sockets) socket.destroy();
    },
  );
});
