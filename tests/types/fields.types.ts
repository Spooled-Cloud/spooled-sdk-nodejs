/**
 * Compile-time checks: fields the API sends and takes.
 * Checked by `npm run typecheck`; nothing here runs.
 */

import type {
  AdminUpdateOrganizationParams,
  CreateWorkflowParams,
  JobStatus,
  SpooledClient,
} from "../../src/index.js";

declare const client: SpooledClient;

export async function received() {
  const system: boolean | undefined = (await client.apiKeys.get("k")).isSystem;
  const queues: string[] | undefined = (
    await client.apiKeys.create({ name: "k" })
  ).queues;
  const dead: number | undefined = (await client.queues.getStats("q"))
    .deadletterJobs;
  const health = await client.health.get();
  const grpc: boolean | undefined = health.grpc;
  const scheduler: boolean | undefined = health.scheduler;
  const later: number | undefined = (await client.dashboard.get()).jobs
    .scheduled;
  const organization = await client.organizations.get("o");
  const verified: string | null | undefined =
    organization.billingEmailVerifiedAt;
  const pending: string | null | undefined = organization.pendingBillingEmail;
  const plan: string | undefined = (await client.auth.me()).organization
    ?.planTier;
  const customer: string | null | undefined = (
    await client.admin.getOrganization("o")
  ).stripeCustomerId;
  const created = await client.workflows.create({ name: "w", jobs: [] });
  const started: boolean = created.status === "running";
  const [step] = await client.workflows.jobs.list("w");
  const status = step.status as JobStatus; // the names the API uses
  const running: boolean = status === "processing" || status === "scheduled";
  const [run] = await client.schedules.getHistory("s");
  const over: boolean = run.jobStatus === "completed";
  return [
    system,
    queues,
    dead,
    grpc,
    scheduler,
    later,
    verified,
    pending,
  ].concat([plan, customer, started, running, over]);
}

export const adminUpdate: AdminUpdateOrganizationParams = {
  stripeCustomerId: "cus_1",
  stripeSubscriptionId: null,
};
export const workflow: CreateWorkflowParams = {
  name: "w",
  jobs: [{ key: "k", queueName: "q", payload: {}, expiresAt: new Date(0) }],
};
