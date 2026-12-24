/**
 * Compile-time checks: the lost-lease event and the options of a single call.
 * Checked by `npm run typecheck`; nothing here runs.
 */

import {
  SpooledClient,
  SpooledWorker,
  ConflictError,
} from "../../src/index.js";
import type { RequestOptions } from "../../src/index.js";

declare const client: SpooledClient;
declare const worker: SpooledWorker;

worker.on("job:lease_lost", ({ jobId, leaseId, operation, error }) => {
  const id: string = jobId;
  const lease: string | null | undefined = leaseId;
  const found: "heartbeat" | "complete" | "fail" = operation;
  const cause: Error = error;
  return void [id, lease, found, cause];
});

// An async listener is allowed.
worker.on("job:completed", async ({ jobId }) => {
  await client.jobs.get(jobId);
});

export async function callOptions(signal: AbortSignal): Promise<void> {
  const options: RequestOptions = { signal, timeout: 1000, skipRetry: true };
  const { jobs } = await client.jobs.claim(
    { queueName: "q", workerId: "w" },
    options,
  );
  // As in 1.7.0: a claimed job's lease id may be spread in, or left out.
  for (const { id, leaseId } of jobs) {
    await client.jobs.complete(id, {
      workerId: "w",
      ...(leaseId != null && { leaseId }),
    });
  }
}

export function narrows(error: unknown): number {
  // `instanceof` works across bundles at run time and still narrows here.
  if (error instanceof ConflictError) {
    return error.statusCode;
  }
  // @ts-expect-error -- still unknown
  return error.statusCode;
}
