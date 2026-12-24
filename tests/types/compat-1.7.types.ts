/**
 * Code written against 1.7.0. It has to compile for as long as the major
 * version is 1, also where it uses what the API never sends.
 * Checked by `npm run typecheck`; nothing here runs.
 */

import {
  SpooledClient,
  SseRealtimeClient,
  WebSocketRealtimeClient,
} from "../../src/index.js";
import type {
  ConnectionState,
  GrpcRenewLeaseRequest,
  HeartbeatEvent,
  HeartbeatJobParams,
  JobFailedEvent,
  JobProgressEvent,
  JobStartedEvent,
  QueuePausedEvent,
  QueueResumedEvent,
  RealtimeConnectionOptions,
  RealtimeEvent,
  RealtimeEventData,
  RealtimeEventType,
  ScheduleTriggeredEvent,
  SpooledRealtimeOptions,
  WorkerRegisteredEvent,
  WorkflowJob,
} from "../../src/index.js";

declare const client: SpooledClient;

/** An exhaustive map and switch over the event names. */
export const labels: Record<RealtimeEventType, string> = {
  "job.created": "",
  "job.started": "",
  "job.completed": "",
  "job.failed": "",
  "job.progress": "",
  "job.status_changed": "",
  "queue.stats": "",
  "queue.paused": "",
  "queue.resumed": "",
  "worker.registered": "",
  "worker.deregistered": "",
  "worker.heartbeat": "",
  "schedule.triggered": "",
  heartbeat: "",
};

export function text(event: RealtimeEvent): string {
  const at: string = event.timestamp;
  switch (event.type) {
    case "job.failed": {
      const again: boolean = event.data.willRetry;
      return `${at} ${event.data.error} ${again}`;
    }
    case "worker.registered":
      return event.data.hostname.trim();
    case "worker.deregistered":
      return event.data.queueName.trim();
    case "job.created":
    case "job.started":
    case "job.completed":
    case "job.progress":
    case "job.status_changed":
    case "queue.stats":
    case "queue.paused":
    case "queue.resumed":
    case "worker.heartbeat":
    case "schedule.triggered":
    case "heartbeat":
      return event.type;
    default: {
      const nothing: never = event;
      return nothing;
    }
  }
}

/** Events built by hand, as in a test of an application. */
export const failed: JobFailedEvent = {
  type: "job.failed",
  timestamp: "",
  data: { jobId: "", queueName: "", error: "", retryCount: 0, willRetry: true },
};
export const registered: WorkerRegisteredEvent = {
  type: "worker.registered",
  timestamp: "",
  data: { workerId: "", queueName: "", hostname: "" },
};
export type NeverSent =
  | HeartbeatEvent
  | JobProgressEvent
  | JobStartedEvent
  | QueuePausedEvent
  | QueueResumedEvent
  | ScheduleTriggeredEvent;

export async function realtime(options: SpooledRealtimeOptions) {
  const realtime = await client.realtime(options);
  const off: () => void = realtime.on("queue.paused", (data) => data.queueName);
  realtime.on("job.failed", (data: RealtimeEventData<"job.failed">) => {
    const again: boolean = data.willRetry;
    return again;
  });
  realtime.onEvent((event) => labels[event.type]);
  realtime.onEvent(text);
  realtime.onStateChange((state: ConnectionState) => state.length);
  await realtime.connect();
  await realtime.subscribe({ workerId: "w", scheduleId: "s" });
  await realtime.unsubscribe({ queueName: "q", jobId: "j" });
  off();
  realtime.disconnect();
}

export async function transports(options: RealtimeConnectionOptions) {
  const tokenProvider = async (force?: boolean) => (force ? "a" : "b");
  const socket = new WebSocketRealtimeClient({ ...options, tokenProvider });
  await socket.connect();
  await socket.subscribe({ queueName: "q" });
  const stream = new SseRealtimeClient(options);
  await stream.connect({ jobId: "j" });
  await stream.reconnect({ queueName: "q" });
  stream.off("job.created", text);
  const state: ConnectionState = stream.getState();
  return state;
}

/** Every status, with nothing left over, and lengths that are numbers. */
export function exhaustive(
  job: WorkflowJob,
  renewal: GrpcRenewLeaseRequest,
  heartbeat: HeartbeatJobParams,
): number {
  switch (job.status) {
    case "pending":
    case "queued":
    case "running":
      return renewal.extensionSecs * 2;
    case "completed":
    case "failed":
    case "cancelled":
    case "deadletter":
      return heartbeat.leaseDurationSecs * 2;
    default: {
      const nothing: never = job.status;
      return nothing;
    }
  }
}

export async function grpcStreams(signal: AbortSignal) {
  const { queue } = client.grpc;
  await queue.enqueue({
    queueName: "q",
    payload: { a: 1 },
    scheduledAt: "2030-01-01T00:00:00Z",
  });
  const target = { queueName: "q", workerId: "w" };
  const jobs = queue.streamJobs(target, { signal, onConnected: () => {} });
  for await (const job of jobs) {
    const leaseId = job.leaseId as string;
    const lease = { jobId: job.id, workerId: "w", leaseId };
    await queue.renewLease({ ...lease, extensionSecs: 60 });
    await client.jobs.heartbeat(job.id, { ...lease, leaseDurationSecs: 60 });
  }
  jobs.cancel();
  const stream = queue.processJobs();
  stream.send({ dequeue: target });
  for await (const { job, error } of stream.receive()) void [job, error];
  stream.end();
}
