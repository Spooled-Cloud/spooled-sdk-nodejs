/**
 * The package ships four bundles (root and ./worker, ESM and CommonJS), each
 * with its own copy of the error classes. An application may load several.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "tsup";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

type Sdk = typeof import("../../src/index.js");
type WorkerEntry = typeof import("../../src/worker/index.js");

const repoRoot = join(import.meta.dirname, "../..");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

let outDir: string;
let esm: Sdk;
let cjs: Sdk;
let esmWorker: WorkerEntry;
let cjsWorker: WorkerEntry;

beforeAll(async () => {
  // Inside the repository, so that the external packages resolve.
  outDir = mkdtempSync(join(repoRoot, "node_modules", ".bundle-test-"));
  await build({
    config: join(repoRoot, "tsup.config.ts"),
    outDir,
    dts: false,
    sourcemap: false,
    silent: true,
  });
  const require = createRequire(import.meta.url);
  esm = (await import(pathToFileURL(join(outDir, "index.js")).href)) as Sdk;
  cjs = require(join(outDir, "index.cjs")) as Sdk;
  esmWorker = (await import(
    pathToFileURL(join(outDir, "worker/index.js")).href
  )) as WorkerEntry;
  cjsWorker = require(join(outDir, "worker/index.cjs")) as WorkerEntry;
}, 180_000);

afterAll(() => {
  if (outDir) rmSync(outDir, { recursive: true, force: true });
});

const ERROR_CLASSES = [
  "SpooledError",
  "AuthenticationError",
  "AuthorizationError",
  "NotFoundError",
  "ConflictError",
  "ValidationError",
  "PayloadTooLargeError",
  "RateLimitError",
  "ServerError",
  "NetworkError",
  "TimeoutError",
  "CircuitBreakerOpenError",
  "UnsupportedOperationError",
] as const;

describe("error classes of different bundles", () => {
  it.each(ERROR_CLASSES)("%s is recognised across bundles", (name) => {
    const make = (sdk: Sdk) => new (sdk[name] as any)("message") as Error;

    expect(esm[name]).not.toBe(cjs[name]);
    expect(make(esm)).toBeInstanceOf(cjs[name]);
    expect(make(cjs)).toBeInstanceOf(esm[name]);
    expect(make(cjs)).toBeInstanceOf(esm.SpooledError);
    expect(esm.isSpooledError(make(cjs))).toBe(true);
  });

  it("keeps the classes apart", () => {
    const conflict = new cjs.ConflictError("taken", "CONFLICT");
    expect(conflict).not.toBeInstanceOf(esm.NotFoundError);
    expect(conflict).not.toBeInstanceOf(esm.RateLimitError);
    expect(new Error("plain")).not.toBeInstanceOf(esm.SpooledError);
    expect({ statusCode: 409, code: "CONFLICT" }).not.toBeInstanceOf(
      esm.SpooledError,
    );
    expect(null).not.toBeInstanceOf(esm.SpooledError);
    expect(esm.isRetryableError(new cjs.ServerError("down"))).toBe(true);
    expect(esm.isRetryableError(conflict)).toBe(false);
  });

  it("matches a class that extends an SDK error by the class itself", () => {
    class PaymentConflict extends esm.ConflictError {}
    class OtherConflict extends esm.ConflictError {}

    const error = new PaymentConflict("taken");
    expect(error).toBeInstanceOf(PaymentConflict);
    expect(error).toBeInstanceOf(esm.ConflictError);
    expect(error).toBeInstanceOf(cjs.ConflictError);
    expect(error).not.toBeInstanceOf(OtherConflict);
    expect(new esm.ConflictError("taken")).not.toBeInstanceOf(PaymentConflict);
    expect(new cjs.ConflictError("taken")).not.toBeInstanceOf(PaymentConflict);
  });
});

describe("a worker from another bundle than its client", () => {
  const pairs: Array<[string, () => Sdk, () => WorkerEntry]> = [
    ["ESM client, ESM ./worker", () => esm, () => esmWorker],
    ["CommonJS client, CommonJS ./worker", () => cjs, () => cjsWorker],
    ["CommonJS client, ESM ./worker", () => cjs, () => esmWorker],
    ["ESM client, ESM root worker", () => esm, () => esm],
  ];

  it.each(pairs)("%s: a lost lease stops the handler", async (_n, c, w) => {
    const calls: string[] = [];
    let claimed = false;
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
      });
    const client = new (c().SpooledClient)({
      apiKey: "sk_test_123",
      fetch: async (input) => {
        const path = new URL(String(input)).pathname;
        calls.push(path);
        if (path.endsWith("/workers/register")) {
          return reply(201, { id: "w1", heartbeat_interval_secs: 60 });
        }
        if (path.endsWith("/jobs/claim")) {
          const jobs = claimed
            ? []
            : [
                {
                  id: "job_1",
                  queue_name: "q",
                  payload: {},
                  retry_count: 0,
                  max_retries: 3,
                  timeout_seconds: 60,
                  lease_id: "lease_1",
                },
              ];
          claimed = true;
          return reply(200, { jobs });
        }
        if (path.endsWith("/jobs/job_1/heartbeat")) {
          return reply(409, { code: "LEASE_EXPIRED", message: "expired" });
        }
        return reply(200, { success: true });
      },
    });

    const worker = new (w().SpooledWorker)(client, {
      queueName: "q",
      concurrency: 1,
      pollInterval: 5,
      leaseDuration: 5,
      heartbeatFraction: 0.01,
    });
    let signal: AbortSignal | undefined;
    worker.process(async (ctx) => {
      signal = ctx.signal;
      await wait(250);
      return { ok: true };
    });

    await worker.start();
    await wait(150);
    expect(signal?.aborted).toBe(true);
    expect(worker.getActiveJobCount()).toBe(0);
    await wait(150);
    expect(calls).not.toContain("/api/v1/jobs/job_1/complete");
    await worker.stop();
  });
});
