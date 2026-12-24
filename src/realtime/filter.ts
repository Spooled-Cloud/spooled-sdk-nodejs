/**
 * Subscription filters, as the client applies them.
 */

import type { RealtimeEvent, SubscriptionFilter } from "./types.js";

/** Events about the connection or the service. No filter holds them back. */
const SERVICE_EVENTS = new Set(["ping", "error", "system.health"]);

/** The same filter gets the same id, in whatever order its fields were written. */
export function filterId(filter: SubscriptionFilter): string {
  return JSON.stringify([
    filter.queueName || null,
    filter.jobId || null,
    filter.workerId || null,
    filter.scheduleId || null,
  ]);
}

export function isServiceEvent(event: RealtimeEvent): boolean {
  return SERVICE_EVENTS.has(event.type);
}

/**
 * Whether an event fits a filter: every field that is set has to match. An
 * event that does not carry a field the filter names does not fit, the same as
 * on the server.
 */
export function matchesFilter(
  event: RealtimeEvent,
  filter: SubscriptionFilter,
): boolean {
  const data = (event.data ?? {}) as Record<string, unknown>;
  const fits = (wanted: string | undefined, actual: unknown) =>
    !wanted || wanted === actual;
  return (
    fits(filter.queueName, data.queueName) &&
    fits(filter.jobId, data.jobId ?? data.currentJobId) &&
    fits(filter.workerId, data.workerId) &&
    fits(filter.scheduleId, data.scheduleId)
  );
}
