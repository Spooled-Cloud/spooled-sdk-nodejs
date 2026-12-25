/**
 * Ids and names in URL paths: a value from outside must stay one segment of
 * the path it was meant for.
 */

import { describe, expect, it } from "vitest";
import { SpooledClient } from "../../src/client.js";
import { ValidationError } from "../../src/errors.js";
import { SseRealtimeClient } from "../../src/realtime/sse.js";

/** A client that records the target of every request and answers `{}`. */
function recordingClient() {
  const requests: string[] = [];
  const client = new SpooledClient({
    apiKey: "sk_test_123",
    adminKey: "admin_key",
    baseUrl: "http://api.test",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push(`${init?.method} ${url.pathname}${url.search}`);
      return new Response("{}", {
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  return { client, requests };
}

// eslint-disable-next-line no-unused-vars -- names in a function type
type Call = (client: SpooledClient, id: string) => Promise<unknown>;
const lease = { workerId: "w1", leaseId: "l1" };

/** Every method that puts an id in the path, and the path it belongs to. */
const ID_CALLS: Array<[string, Call, string]> = [
  ["jobs.get", (c, id) => c.jobs.get(id), "GET /jobs/ID"],
  ["jobs.cancel", (c, id) => c.jobs.cancel(id), "DELETE /jobs/ID"],
  ["jobs.retry", (c, id) => c.jobs.retry(id), "POST /jobs/ID/retry"],
  [
    "jobs.boostPriority",
    (c, id) => c.jobs.boostPriority(id, 1),
    "PUT /jobs/ID/priority",
  ],
  ["jobs.history", (c, id) => c.jobs.history(id), "GET /jobs/ID/history"],
  [
    "jobs.complete",
    (c, id) => c.jobs.complete(id, lease),
    "POST /jobs/ID/complete",
  ],
  [
    "jobs.fail",
    (c, id) => c.jobs.fail(id, { ...lease, error: "x" }),
    "POST /jobs/ID/fail",
  ],
  [
    "jobs.release",
    (c, id) => c.jobs.release(id, lease),
    "POST /jobs/ID/release",
  ],
  [
    "jobs.heartbeat",
    (c, id) => c.jobs.heartbeat(id, { ...lease, leaseDurationSecs: 30 }),
    "POST /jobs/ID/heartbeat",
  ],
  ["workers.get", (c, id) => c.workers.get(id), "GET /workers/ID"],
  [
    "workers.heartbeat",
    (c, id) => c.workers.heartbeat(id, { currentJobs: 0 }),
    "POST /workers/ID/heartbeat",
  ],
  [
    "workers.deregister",
    (c, id) => c.workers.deregister(id),
    "POST /workers/ID/deregister",
  ],
  ["schedules.get", (c, id) => c.schedules.get(id), "GET /schedules/ID"],
  [
    "schedules.update",
    (c, id) => c.schedules.update(id, {}),
    "PUT /schedules/ID",
  ],
  [
    "schedules.delete",
    (c, id) => c.schedules.delete(id),
    "DELETE /schedules/ID",
  ],
  [
    "schedules.pause",
    (c, id) => c.schedules.pause(id),
    "POST /schedules/ID/pause",
  ],
  [
    "schedules.resume",
    (c, id) => c.schedules.resume(id),
    "POST /schedules/ID/resume",
  ],
  [
    "schedules.trigger",
    (c, id) => c.schedules.trigger(id),
    "POST /schedules/ID/trigger",
  ],
  [
    "schedules.getHistory",
    (c, id) => c.schedules.getHistory(id),
    "GET /schedules/ID/history",
  ],
  ["workflows.get", (c, id) => c.workflows.get(id), "GET /workflows/ID"],
  [
    "workflows.cancel",
    (c, id) => c.workflows.cancel(id),
    "POST /workflows/ID/cancel",
  ],
  [
    "workflows.retry",
    (c, id) => c.workflows.retry(id),
    "POST /workflows/ID/retry",
  ],
  [
    "workflows.jobs.list",
    (c, id) => c.workflows.jobs.list(id),
    "GET /workflows/ID",
  ],
  [
    "workflows.jobs.getDependencies",
    (c, id) => c.workflows.jobs.getDependencies(id),
    "GET /jobs/ID/dependencies",
  ],
  [
    "workflows.jobs.addDependencies",
    (c, id) =>
      c.workflows.jobs.addDependencies(id, { dependsOnJobIds: ["j2"] }),
    "POST /jobs/ID/dependencies",
  ],
  ["webhooks.get", (c, id) => c.webhooks.get(id), "GET /outgoing-webhooks/ID"],
  [
    "webhooks.update",
    (c, id) => c.webhooks.update(id, {}),
    "PUT /outgoing-webhooks/ID",
  ],
  [
    "webhooks.delete",
    (c, id) => c.webhooks.delete(id),
    "DELETE /outgoing-webhooks/ID",
  ],
  [
    "webhooks.test",
    (c, id) => c.webhooks.test(id),
    "POST /outgoing-webhooks/ID/test",
  ],
  [
    "webhooks.getDeliveries",
    (c, id) => c.webhooks.getDeliveries(id),
    "GET /outgoing-webhooks/ID/deliveries",
  ],
  [
    "webhooks.retryDelivery (webhook)",
    (c, id) => c.webhooks.retryDelivery(id, "d1"),
    "POST /outgoing-webhooks/ID/retry/d1",
  ],
  [
    "webhooks.retryDelivery (delivery)",
    (c, id) => c.webhooks.retryDelivery("wh1", id),
    "POST /outgoing-webhooks/wh1/retry/ID",
  ],
  ["apiKeys.get", (c, id) => c.apiKeys.get(id), "GET /api-keys/ID"],
  ["apiKeys.update", (c, id) => c.apiKeys.update(id, {}), "PUT /api-keys/ID"],
  ["apiKeys.revoke", (c, id) => c.apiKeys.revoke(id), "DELETE /api-keys/ID"],
  [
    "organizations.get",
    (c, id) => c.organizations.get(id),
    "GET /organizations/ID",
  ],
  [
    "organizations.update",
    (c, id) => c.organizations.update(id, {}),
    "PUT /organizations/ID",
  ],
  [
    "organizations.delete",
    (c, id) => c.organizations.delete(id),
    "DELETE /organizations/ID",
  ],
  [
    "organizations.getMembers",
    (c, id) => c.organizations.getMembers(id),
    "GET /organizations/ID/members",
  ],
  [
    "ingest.custom",
    (c, id) => c.ingest.custom(id, { queueName: "q", payload: {} }),
    "POST /webhooks/ID/custom",
  ],
  [
    "admin.getOrganization",
    (c, id) => c.admin.getOrganization(id),
    "GET /admin/organizations/ID",
  ],
  [
    "admin.updateOrganization",
    (c, id) => c.admin.updateOrganization(id, {}),
    "PATCH /admin/organizations/ID",
  ],
  [
    "admin.deleteOrganization",
    (c, id) => c.admin.deleteOrganization(id),
    "DELETE /admin/organizations/ID",
  ],
  [
    "admin.createApiKey",
    (c, id) => c.admin.createApiKey(id, { name: "k" }),
    "POST /admin/organizations/ID/api-keys",
  ],
  [
    "admin.resetUsage",
    (c, id) => c.admin.resetUsage(id),
    "POST /admin/organizations/ID/reset-usage",
  ],
];

const NAME_CALLS: Array<[string, Call, string]> = [
  ["queues.get", (c, n) => c.queues.get(n), "GET /queues/ID"],
  [
    "queues.updateConfig",
    (c, n) => c.queues.updateConfig(n, { queueName: "q" }),
    "PUT /queues/ID/config",
  ],
  ["queues.getStats", (c, n) => c.queues.getStats(n), "GET /queues/ID/stats"],
  ["queues.pause", (c, n) => c.queues.pause(n), "POST /queues/ID/pause"],
  ["queues.resume", (c, n) => c.queues.resume(n), "POST /queues/ID/resume"],
  ["queues.delete", (c, n) => c.queues.delete(n), "DELETE /queues/ID"],
];

const REFUSED_IDS: Array<[string, string]> = [
  ["empty", ""],
  ["one dot", "."],
  ["two dots", ".."],
  ["another route", "../queues/orders?delete_jobs=true#"],
  ["an absolute path", "/api/v1/api-keys/K"],
  ["a backslash", "..\\queues\\orders"],
  ["encoded dots", "%2e%2e/queues/orders"],
  ["an encoded slash", "..%2Fqueues"],
  ["a query", "x?delete_jobs=true"],
  ["a fragment", "x#"],
  ["a line break", "x\ny"],
  ["a NUL", "x\u0000"],
  ["a lone surrogate", "x\ud800"],
];

const expected = (template: string, segment: string) =>
  template.replace(" /", " /api/v1/").replace("ID", segment);

describe("ids in request paths", () => {
  it.each(ID_CALLS)(
    "%s refuses an id that is not one path segment",
    async (_name, call) => {
      for (const [label, id] of REFUSED_IDS) {
        const { client, requests } = recordingClient();
        await expect(call(client, id), label).rejects.toBeInstanceOf(
          ValidationError,
        );
        expect(requests, label).toEqual([]);
      }
    },
  );

  it.each(ID_CALLS)("%s sends an ordinary id as it is", async (_n, call, t) => {
    const { client, requests } = recordingClient();
    const id = "018f3c5e-6b0a-7def-8a57-1f2e3d4c5b6a";
    await call(client, id).catch(() => undefined);
    expect(requests).toEqual([expected(t, id)]);
  });

  it("escapes what is left", async () => {
    const { client, requests } = recordingClient();
    await client.jobs.get("a b:é&=+;,@");
    expect(requests).toEqual([
      "GET /api/v1/jobs/a%20b%3A%C3%A9%26%3D%2B%3B%2C%40",
    ]);
  });

  it("refuses a missing id instead of asking for `undefined`", async () => {
    const { client, requests } = recordingClient();
    await expect(
      client.jobs.cancel(undefined as unknown as string),
    ).rejects.toMatchObject({
      name: "ValidationError",
      code: "INVALID_PATH_PARAMETER",
      message: expect.stringContaining("job id"),
    });
    expect(requests).toEqual([]);
  });

  it("does not repeat the refused value in the message", async () => {
    const { client } = recordingClient();
    await expect(client.jobs.get("<script>/x")).rejects.toMatchObject({
      message: expect.not.stringContaining("script"),
    });
  });

  // Catches a new method that forgets the helper.
  it("no resource method lets an argument choose another route", async () => {
    const hostile = "../api-keys/K1";
    const { client, requests } = recordingClient();
    for (const resource of Object.values(client)) {
      if (!resource?.constructor?.name.endsWith("Resource")) continue;
      const targets = [
        resource,
        // Grouped methods (jobs.dlq, workflows.jobs), not the HTTP client.
        ...Object.values(resource as object).filter(
          (value) => value && Object.getPrototypeOf(value) === Object.prototype,
        ),
      ];
      for (const target of targets as Array<Record<string, unknown>>) {
        const names = new Set([
          ...Object.keys(target),
          ...Object.getOwnPropertyNames(Object.getPrototypeOf(target)),
        ]);
        for (const name of names) {
          // Private, and their argument is a path, not an id.
          if (["constructor", "listSummaries", "ack"].includes(name)) continue;
          const method = target[name];
          if (typeof method !== "function") continue;
          // One place at a time: a refused first id would hide the second.
          for (const place of [0, 1, 2]) {
            const args = ["a", "b", "c"];
            args[place] = hostile;
            try {
              await method.apply(target, args);
            } catch {
              // Refused, or not a call that takes strings.
            }
          }
        }
      }
    }
    expect(requests.length).toBeGreaterThan(20);
    expect(requests.filter((r) => r.includes("/api-keys/K1"))).toEqual([]);
  });
});

describe("the job id of an SSE subscription", () => {
  it("is refused like any other id, and the client stays usable", async () => {
    const sse = new SseRealtimeClient({
      baseUrl: "http://api.test",
      wsUrl: "ws://api.test",
      token: "t",
    });
    await expect(sse.connect({ jobId: "../../jobs" })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(sse.getState()).toBe("disconnected");
  });
});

describe("queue names in request paths", () => {
  it.each(NAME_CALLS)("%s escapes the name", async (_n, call, template) => {
    for (const [name, segment] of [
      ["orders", "orders"],
      ["orders.eu-1_x", "orders.eu-1_x"],
      ["замовлення", encodeURIComponent("замовлення")],
      ["old name", "old%20name"],
      ["a/b", "a%2Fb"],
      ["..\\x", "..%5Cx"],
      ["x?delete_jobs=true#", "x%3Fdelete_jobs%3Dtrue%23"],
      ["100%", "100%25"],
    ]) {
      const { client, requests } = recordingClient();
      await call(client, name);
      expect(requests).toEqual([expected(template, segment)]);
    }
  });

  it.each(NAME_CALLS)(
    "%s refuses a name no URL can carry",
    async (_n, call) => {
      for (const name of ["", ".", "..", "x\ud800"]) {
        const { client, requests } = recordingClient();
        await expect(call(client, name)).rejects.toBeInstanceOf(
          ValidationError,
        );
        expect(requests).toEqual([]);
      }
    },
  );
});
