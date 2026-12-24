/**
 * Compile-time checks: the realtime events about the service.
 * Checked by `npm run typecheck`; nothing here runs.
 */

import type {
  PingEvent,
  RealtimeErrorEvent,
  RealtimeServiceEvent,
  SpooledRealtime,
  SystemHealthEvent,
} from "../../src/index.js";

declare const realtime: SpooledRealtime;

realtime.on("system.health", (data: SystemHealthEvent["data"]) => data.redis);
realtime.on("error", (data: RealtimeErrorEvent["data"]) => data.message);
realtime.on("ping", (data: PingEvent["data"]) => data.timestamp);

// @ts-expect-error -- not an event of the API
realtime.on("job.exploded", () => {});

realtime.onEvent((event) => {
  const { type } = event as typeof event | RealtimeServiceEvent;
  return type === "system.health" || type === "job.created";
});
