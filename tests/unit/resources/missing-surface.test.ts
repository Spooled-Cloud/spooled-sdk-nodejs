/**
 * Endpoints, filters and fields of the API that the client did not offer.
 * The bodies are those of the server.
 */

import { describe, expect, it } from "vitest";
import { SpooledClient } from "../../../src/client.js";

/** A client whose API answers every call with `body`, and what it was asked. */
function answering(body: unknown, headers: Record<string, string> = {}) {
  const requests: string[] = [];
  const client = new SpooledClient({
    accessToken: "token",
    refreshToken: "refresh",
    adminKey: "admin",
    baseUrl: "http://api.test",
    fetch: async (input, init) => {
      const path = String(input).replace("http://api.test/api/v1", "");
      const sent = init?.body ? ` ${String(init.body)}` : "";
      requests.push(`${init?.method} ${path}${sent}`);
      return Response.json(body, { headers });
    },
  });
  return { client, requests };
}

describe("email login and signup", () => {
  it("startEmailLogin() passes the Turnstile token on", async () => {
    const { client, requests } = answering({ message: "", email_sent_to: "" });
    await client.auth.startEmailLogin("a@example.com");
    await client.auth.startEmailLogin("a@example.com", {
      turnstileToken: "ts",
    });
    expect(requests).toEqual([
      'POST /auth/email/start {"email":"a@example.com"}',
      'POST /auth/email/start {"email":"a@example.com","turnstile_token":"ts"}',
    ]);
  });

  it("verifyEmail() returns tokens or a signup token", async () => {
    const login = answering({
      type: "login",
      access_token: "a",
      refresh_token: "r",
      token_type: "Bearer",
      expires_in: 1,
      refresh_expires_in: 2,
    });
    const result = await login.client.auth.verifyEmail("a@b.co", "123456");
    expect(login.requests).toEqual([
      'POST /auth/email/verify {"email":"a@b.co","code":"123456"}',
    ]);
    expect(result.type === "login" && result.accessToken).toBe("a");

    const signup = answering({
      type: "signup",
      signup_token: "s",
      email: "a@b.co",
      expires_in: 1,
      unverified_org_exists: true,
    });
    const next = await signup.client.auth.verifyEmail("a@b.co", "123456");
    expect(next.type === "signup" && next.signupToken).toBe("s");
    expect(next.type === "signup" && next.unverifiedOrgExists).toBe(true);
  });

  it("a wrong code is asked for once, not again after a token refresh", async () => {
    let calls = 0;
    const client = new SpooledClient({
      accessToken: "token",
      refreshToken: "refresh",
      fetch: async () => {
        calls++;
        return Response.json({ code: "X", message: "" }, { status: 401 });
      },
    });
    await expect(client.auth.verifyEmail("a@b.co", "1")).rejects.toThrow();
    expect(calls).toBe(1);
  });

  it("completeSignup()", async () => {
    const { client, requests } = answering({
      organization: { id: "o", name: "N", slug: "n", billing_email: "e" },
      api_key: "sk_live_1",
      access_token: "a",
      refresh_token: "r",
      token_type: "Bearer",
      expires_in: 1,
    });
    const result = await client.auth.completeSignup({
      signupToken: "s",
      name: "N",
      slug: "n",
    });
    expect(requests).toEqual([
      'POST /auth/signup/complete {"signup_token":"s","name":"N","slug":"n"}',
    ]);
    expect(result.apiKey).toBe("sk_live_1");
    expect(result.organization.billingEmail).toBe("e");
  });
});

describe("billing", () => {
  it("confirms the billing address", async () => {
    const { client, requests } = answering({
      status: "code_sent",
      email_sent_to: "a***@b.co",
    });
    const sent = await client.organizations.startBillingEmailVerification();
    expect(sent.emailSentTo).toBe("a***@b.co");
    await client.organizations.verifyBillingEmail("123456");
    expect(requests).toEqual([
      "POST /organizations/billing-email/verification",
      'POST /organizations/billing-email/verify {"code":"123456"}',
    ]);
  });

  it("createCheckout()", async () => {
    const { client, requests } = answering({ url: "u", session_id: "cs_1" });
    const session = await client.billing.createCheckout({ plan: "pro" });
    expect(requests).toEqual(['POST /billing/checkout {"plan":"pro"}']);
    expect(session.sessionId).toBe("cs_1");
  });
});

describe("filters", () => {
  it("reach the API under its names", async () => {
    const { client, requests } = answering([]);
    await client.jobs.getStats();
    await client.jobs.getStats({ queueName: "a b" });
    await client.schedules.list({ queueName: "q", isActive: false, offset: 5 });
    await client.apiKeys.list();
    await client.apiKeys.list({ limit: 10, offset: 20 });
    await client.jobs.dlq.purge({ queueName: "q", limit: 5, confirm: true });
    expect(requests).toEqual([
      "GET /jobs/stats",
      "GET /jobs/stats?queue_name=a+b",
      "GET /schedules?queue_name=q&is_active=false&offset=5",
      "GET /api-keys",
      "GET /api-keys?limit=10&offset=20",
      'POST /jobs/dlq/purge {"queue_name":"q","limit":5,"confirm":true}',
    ]);
  });

  it.each([
    ["true", true],
    ["false", false],
  ])("a page says whether another follows (%s)", async (header, hasMore) => {
    const { client, requests } = answering([{ id: "1" }], {
      "X-Has-More": header,
    });
    expect(await client.apiKeys.listPage({ limit: 1 })).toEqual({
      data: [{ id: "1" }],
      hasMore,
    });
    expect(await client.ingest.listDeliveriesPage({ limit: 1 })).toEqual({
      data: [{ id: "1" }],
      hasMore,
    });
    expect(requests).toEqual([
      "GET /api-keys?limit=1",
      "GET /webhooks/deliveries?limit=1",
    ]);
  });

  it("without the header a full page may have a next one", async () => {
    const { client } = answering([{ id: "1" }]);
    expect((await client.apiKeys.listPage({ limit: 1 })).hasMore).toBe(true);
    expect((await client.apiKeys.listPage()).hasMore).toBe(false);
  });
});

describe("workflow details", () => {
  const detail = {
    id: "wf",
    organization_id: "o",
    name: "N",
    description: "what it does",
    status: "running",
    created_at: "2026-01-01T00:00:00Z",
    started_at: "2026-01-01T00:00:01Z",
    completed_at: null,
    metadata: { team: "a" },
    progress: { total: 1, completed: 0, failed: 0, processing: 1 },
    dependencies: [],
    jobs: [
      {
        id: "j",
        key: "k",
        queue: "q",
        job_type: "mail",
        status: "processing",
        payload: {},
        priority: 0,
        max_retries: 3,
        attempt: 1,
        timeout_ms: 1500,
        created_at: "2026-01-01T00:00:00Z",
        scheduled_at: "2026-01-01T00:00:02Z",
        started_at: "2026-01-01T00:00:03Z",
        completed_at: null,
        failed_at: "2026-01-01T00:00:04Z",
        next_retry_at: "2026-01-01T00:00:05Z",
        metadata: { tag: "x" },
      },
    ],
  };

  it("get() keeps what the server sends", async () => {
    const { client } = answering(detail);
    expect(await client.workflows.get("wf")).toEqual({
      id: "wf",
      name: "N",
      description: "what it does",
      status: "running",
      totalJobs: 1,
      completedJobs: 0,
      failedJobs: 0,
      progressPercent: 0,
      createdAt: "2026-01-01T00:00:00Z",
      startedAt: "2026-01-01T00:00:01Z",
      completedAt: null,
      metadata: { team: "a" },
    });
  });

  it("jobs keep their times, tags and real status", async () => {
    const { client } = answering(detail);
    const [job] = await client.workflows.jobs.list("wf");
    expect(job.status === "processing").toBe(true); // compiles, too
    expect(job).toMatchObject({
      jobType: "mail",
      scheduledAt: "2026-01-01T00:00:02Z",
      failedAt: "2026-01-01T00:00:04Z",
      nextRetryAt: "2026-01-01T00:00:05Z",
      metadata: { tag: "x" },
    });
  });
});
