/**
 * gRPC streams and values against a real grpc-js server on this machine.
 */

/* eslint-disable no-unused-vars -- TS parameter names and loop variables */

import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import * as grpc from "@grpc/grpc-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpooledClient } from "../../src/client.js";
import {
  asyncIterableFromStream,
  loadProtoDefinition,
  SpooledGrpcClient,
  type GrpcEnqueueRequest,
} from "../../src/grpc/index.js";
import { ServerError, ValidationError } from "../../src/errors.js";

const until = <T>(check: () => T | Promise<T>) =>
  vi.waitFor(check, { timeout: 8000, interval: 5 });
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Stream = grpc.ServerWritableStream<any, any>;

let server: grpc.Server;
let address: string;
let client: SpooledGrpcClient;
/** The streams the server has seen. */
let streams: Array<{ call: Stream; cancelled: boolean }>;
/** What the unary methods received. */
let requests: any[];
let onStream: (call: Stream) => void;

const job = (id: string) => ({ id, leaseId: `lease_${id}` });
const gone = { code: grpc.status.UNAVAILABLE, details: "gone" };

beforeEach(async () => {
  streams = [];
  requests = [];
  onStream = () => {};
  const accept = (call: any) => {
    const entry = { call, cancelled: false };
    streams.push(entry);
    call.on("cancelled", () => (entry.cancelled = true));
    call.on("error", () => {});
    call.sendMetadata(new grpc.Metadata());
    onStream(call);
  };
  const answer =
    (response: object = {}) =>
    (call: any, callback: any) => {
      requests.push(call.request);
      callback(null, response);
    };
  server = new grpc.Server();
  server.addService(loadProtoDefinition().spooled.v1.QueueService.service, {
    Enqueue: answer({ jobId: "j", created: true }),
    Complete: answer({ success: true }),
    RenewLease: answer({ success: true }),
    StreamJobs: accept,
    ProcessJobs: accept,
  } as unknown as grpc.UntypedServiceImplementation);
  const port = await new Promise<number>((resolve, reject) =>
    server.bindAsync(
      "127.0.0.1:0",
      grpc.ServerCredentials.createInsecure(),
      (error, bound) => (error ? reject(error) : resolve(bound)),
    ),
  );
  address = `127.0.0.1:${port}`;
  client = new SpooledGrpcClient({ address, apiKey: "k", timeout: 5000 });
});
afterEach(() => {
  client.close();
  server.forceShutdown();
});

const target = { queueName: "q", workerId: "w" };

describe("leaving a stream", () => {
  it("break cancels StreamJobs", async () => {
    onStream = (call) => call.write(job("1"));
    const onEnd = vi.fn();
    const onError = vi.fn();
    const stream = client.queue.streamJobs(target, { onEnd, onError });
    for await (const { id } of stream) {
      expect(id).toBe("1");
      break;
    }
    await until(() => expect(streams[0].cancelled).toBe(true));
    await until(() => expect(onEnd).toHaveBeenCalledTimes(1));
    expect(onError).not.toHaveBeenCalled();
  });

  it("a second loop over a StreamJobs stream that was left makes a new call", async () => {
    onStream = (call) => call.write(job(String(streams.length)));
    const onConnected = vi.fn();
    const stream = client.queue.streamJobs(target, { onConnected });
    const next = async () => {
      for await (const { id } of stream) return id;
      return "ended";
    };
    expect(await next()).toBe("1");
    expect(await next()).toBe("2");
    expect(await next()).toBe("3");
    await until(() =>
      expect(streams.map((s) => s.cancelled)).toEqual([true, true, true]),
    );
    expect(onConnected).toHaveBeenCalledTimes(3);
    // Until it is cancelled for good.
    stream.cancel();
    expect(await next()).toBe("ended");
    expect(streams).toHaveLength(3);
  });

  it("close() ends the call a second loop made", async () => {
    onStream = (call) => {
      if (streams.length === 1) call.write(job("1"));
    };
    const stream = client.queue.streamJobs(target);
    for await (const { id } of stream) {
      expect(id).toBe("1");
      break;
    }
    const second = (async () => {
      for await (const { id } of stream) return id;
      return "ended";
    })();
    await until(() => expect(streams).toHaveLength(2));
    client.close();
    expect(await second).toBe("ended");
  });

  it.each(["cancel()", "the signal", "close()", "the server"])(
    "a loop over a stream ended by %s ends without an error, the next one too",
    async (how) => {
      const controller = new AbortController();
      const stream = client.queue.streamJobs(target, {
        signal: controller.signal,
      });
      const loop = async () => {
        for await (const { id } of stream) return id;
        return "ended";
      };
      const first = loop();
      await until(() => expect(streams).toHaveLength(1));
      if (how === "cancel()") stream.cancel();
      else if (how === "the signal") controller.abort();
      else if (how === "close()") client.close();
      else streams[0].call.end();
      expect(await first).toBe("ended");
      expect(await loop()).toBe("ended");
    },
  );

  it("an exception in the loop cancels StreamJobs and arrives", async () => {
    onStream = (call) => call.write(job("1"));
    const consume = async () => {
      for await (const { id } of client.queue.streamJobs(target)) {
        throw new Error(`handler of ${id}`);
      }
    };
    await expect(consume()).rejects.toThrow("handler of 1");
    await until(() => expect(streams[0].cancelled).toBe(true));
  });

  it("break cancels a stream wrapped by asyncIterableFromStream()", async () => {
    onStream = (call) => call.write(job("1"));
    const { QueueService } = loadProtoDefinition().spooled.v1;
    const raw: any = new QueueService(
      address,
      grpc.credentials.createInsecure(),
    );
    const items = asyncIterableFromStream(raw.StreamJobs(target));
    const next = async () => {
      for await (const job of items) return job;
      return "ended";
    };
    expect(await next()).toMatchObject({ id: "1" });
    await until(() => expect(streams[0].cancelled).toBe(true));
    // It cannot make the call again, and an empty loop would hide that.
    await expect(next()).rejects.toThrow(/cancelled when the loop .* was left/);
    raw.close();
  });

  it("several receive() loops over one ProcessJobs stream work one after the other", async () => {
    onStream = (call: any) =>
      call.on("data", ({ dequeue, complete }: any) => {
        if (dequeue) {
          call.write({ job: job("1") });
          call.write({ error: { code: "x", message: "late" } });
        }
        if (complete) call.write({ complete: { success: true } });
      });
    const stream = client.queue.processJobs();
    stream.send({ dequeue: target });
    const next = async () => {
      for await (const response of stream.receive()) return response;
      return undefined;
    };
    expect((await next())?.job?.id).toBe("1");
    await pause(50);
    // Arrived between the two loops.
    expect((await next())?.error?.message).toBe("late");
    stream.send({ complete: { ...target, jobId: "1", leaseId: "lease_1" } });
    expect((await next())?.complete?.success).toBe(true);
    expect(streams[0].cancelled).toBe(false);
    stream.cancel();
    expect(await next()).toBeUndefined();
    await until(() => expect(streams[0].cancelled).toBe(true));
  });

  it("close() ends the open streams", async () => {
    const loop = (async () => {
      for await (const _job of client.queue.streamJobs(target)) void _job;
    })();
    await until(() => expect(streams).toHaveLength(1));
    client.close();
    await loop;
    await until(() => expect(streams[0].cancelled).toBe(true));
  });

  it("does not hold on to the abort signal", async () => {
    onStream = (call) => call.end();
    const controller = new AbortController();
    const { signal } = controller;
    const add = vi.spyOn(signal, "addEventListener");
    const remove = vi.spyOn(signal, "removeEventListener");
    for await (const _job of client.queue.streamJobs(target, { signal })) {
      void _job;
    }
    expect(add).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0][1]);
  });
});

describe("a stream that fails before anybody reads it", () => {
  let uncaught: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    uncaught = vi.fn();
    process.on("uncaughtException", uncaught);
  });
  afterEach(() => void process.off("uncaughtException", uncaught));

  it.each(["streamJobs", "processJobs"] as const)(
    "%s: tells the loop instead of ending the process",
    async (method) => {
      onStream = (call) => call.emit("error", gone);
      const onError = vi.fn();
      const stream: any =
        method === "streamJobs"
          ? client.queue.streamJobs(target, { onError })
          : client.queue.processJobs({ onError });
      await until(() => expect(onError).toHaveBeenCalledTimes(1));
      await pause(20);
      expect(uncaught).not.toHaveBeenCalled();

      const read = async () => {
        for await (const _ of stream.receive?.() ?? stream) void _;
      };
      await expect(read()).rejects.toMatchObject({ code: gone.code });
      expect(onError).toHaveBeenCalledTimes(1);
    },
  );
});

describe("onConnected", () => {
  it.each(["streamJobs", "processJobs"] as const)(
    "%s: is called once, when the stream opens",
    async (method) => {
      const onConnected = vi.fn();
      const stream =
        method === "streamJobs"
          ? client.queue.streamJobs(target, { onConnected })
          : client.queue.processJobs({ onConnected });
      await until(() => expect(onConnected).toHaveBeenCalledTimes(1));
      stream.cancel();
      await until(() => expect(streams[0].cancelled).toBe(true));
      expect(onConnected).toHaveBeenCalledTimes(1);
    },
  );

  it("is not called for a server that is away", async () => {
    server.forceShutdown();
    const onConnected = vi.fn();
    const onError = vi.fn();
    client.queue.streamJobs(target, { onConnected, onError });
    await until(() => expect(onError).toHaveBeenCalledTimes(1));
    expect(onConnected).not.toHaveBeenCalled();
  });
});

describe("values", () => {
  /** The JSON a `google.protobuf.Struct` of the request stands for. */
  const plain = (value: any): any => {
    const kind = Object.keys(value ?? {}).find((key) => /Value$/.test(key));
    if (value?.fields) {
      return Object.fromEntries(
        Object.entries(value.fields).map(([key, entry]) => [key, plain(entry)]),
      );
    }
    if (kind === "listValue") return value.listValue.values.map(plain);
    if (kind === "structValue") return plain(value.structValue);
    return kind === "nullValue" ? null : value[kind!];
  };

  class Money {
    constructor(private readonly cents: number) {}
    toJSON() {
      return { cents: this.cents };
    }
  }
  const value = {
    at: new Date(0),
    url: new URL("https://example.com/a"),
    money: new Money(5),
    literal: { toJSON: () => "text" },
    bytes: Buffer.from("ab"),
    missing: undefined,
    fn: () => 1,
    list: [undefined, new Date(0), Number.NaN],
    nested: { at: new Date(0), none: null, yes: true, n: 1.5 },
  };

  it("arrive like over REST", async () => {
    await client.queue.enqueue({ queueName: "q", payload: value });
    await client.queue.complete({
      ...target,
      jobId: "j",
      leaseId: "l",
      result: value,
    });
    const overRest = JSON.parse(JSON.stringify(value));
    expect(plain(requests[0].payload)).toEqual(overRest);
    expect(plain(requests[1].result)).toEqual(overRest);
  });

  it("a BigInt still arrives as its digits, and a cycle is a TypeError", async () => {
    await client.queue.enqueue({ queueName: "q", payload: { id: 2n ** 64n } });
    expect(plain(requests[0].payload)).toEqual({ id: "18446744073709551616" });
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    await expect(
      client.queue.enqueue({ queueName: "q", payload: cycle }),
    ).rejects.toThrow(TypeError);
  });

  it.each([
    ["an ISO string", "2030-01-02T03:04:05.678Z"],
    ["a string with an offset", "2030-01-02T05:04:05.678+02:00"],
    ["a Date", new Date("2030-01-02T03:04:05.678Z")],
    ["a timestamp", { seconds: "1893553445", nanos: 678_000_000 }],
  ])("scheduledAt takes %s", async (_name, scheduledAt) => {
    await client.queue.enqueue({ queueName: "q", scheduledAt });
    expect(requests[0].scheduledAt).toEqual({
      seconds: "1893553445",
      nanos: 678_000_000,
    });
  });

  it("scheduledAt that is no time is refused before a request leaves", async () => {
    for (const scheduledAt of ["tomorrow", new Date(Number.NaN)]) {
      await expect(
        client.queue.enqueue({ queueName: "q", scheduledAt }),
      ).rejects.toThrow(ValidationError);
    }
    expect(requests).toEqual([]);
  });

  it("renewLease() leaves out a length it was not given", async () => {
    await client.queue.renewLease({ ...target, jobId: "j", leaseId: "l" });
    expect(requests[0].extensionSecs).toBe(0);
  });
});

describe("options and errors", () => {
  it("timeout: Infinity means no deadline", async () => {
    const patient = new SpooledGrpcClient({
      address,
      apiKey: "k",
      timeout: Infinity,
    });
    const request: GrpcEnqueueRequest = { queueName: "q" };
    expect((await patient.queue.enqueue(request)).jobId).toBe("j");
    patient.close();
  });

  it("a method the server does not have is not worth a retry", async () => {
    const error = await client.queue.getJob("j").catch((e) => e);
    expect(error).toBeInstanceOf(ServerError);
    expect(error.statusCode).toBe(501);
    expect(error.isRetryable()).toBe(false);
  });

  it("grpcUseTls decides instead of the address", () => {
    const secure = (options: object) => {
      const spooled = new SpooledClient({ apiKey: "sk_test_1", ...options });
      const { queueClient } = spooled.grpc as any;
      const { credentials } = queueClient.getChannel().internalChannel;
      spooled.close();
      return credentials._isSecure();
    };
    expect(secure({ grpcAddress: "spooled.internal:50051" })).toBe(true);
    expect(
      secure({ grpcAddress: "spooled.internal:50051", grpcUseTls: false }),
    ).toBe(false);
    expect(secure({ grpcAddress: "localhost:50051" })).toBe(false);
    expect(secure({ grpcAddress: "localhost:50051", grpcUseTls: true })).toBe(
      true,
    );
  });

  it("withOptions() keeps grpcUseTls for the same address only", () => {
    const parent = new SpooledClient({
      apiKey: "sk_test_1",
      grpcAddress: "spooled.internal:50051",
      grpcUseTls: false,
    });
    expect(parent.withOptions({ timeout: 1 }).getConfig().grpcUseTls).toBe(
      false,
    );
    const elsewhere = parent.withOptions({ grpcAddress: "grpc.example:443" });
    expect(elsewhere.getConfig().grpcUseTls).toBeUndefined();
  });
});

describe("the process", () => {
  it("ends after a loop was left and the client closed", async () => {
    onStream = (call) => call.write(job("1"));
    const script = `
      const { SpooledGrpcClient } = await import("./src/grpc/index.ts");
      const client = new SpooledGrpcClient({ address: "${address}", apiKey: "k" });
      const target = { queueName: "q", workerId: "w" };
      for await (const job of client.queue.streamJobs(target)) break;
      client.queue.processJobs().send({ dequeue: target });
      client.close();
    `;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { stdio: "inherit" },
    );
    expect(await new Promise((resolve) => child.once("exit", resolve))).toBe(0);
  }, 30_000);
});
