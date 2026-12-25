/**
 * Schedule Types
 *
 * Types for schedule/cron-related operations.
 */

import type {
  JobStatus,
  JsonValue,
  ListParams,
  ScheduleRunStatus,
} from "./common.js";

/** Full schedule model. Optional fields are `null` when they are not set: check them with `== null`. */
export interface Schedule {
  id: string;
  organizationId: string;
  name: string;
  description?: string;
  cronExpression: string;
  timezone: string;
  queueName: string;
  payloadTemplate: JsonValue;
  priority: number;
  maxRetries: number;
  timeoutSeconds: number;
  isActive: boolean;
  lastRunAt?: string;
  /**
   * How the last run ended (API 0.1.135+): `running` while its job has not
   * ended, `failed` when the job was dead-lettered or cancelled or the run
   * could not create one, `null` before the first run. A newer server may send
   * other values.
   */
  lastRunStatus?: "running" | "success" | "failed" | (string & {}) | null;
  nextRunAt?: string;
  runCount: number;
  tags?: JsonValue;
  metadata?: JsonValue;
  createdAt: string;
  updatedAt: string;
}

/** Parameters for creating a schedule */
export interface CreateScheduleParams {
  /** Schedule name (1-255 chars) */
  name: string;
  /** Optional description (max 1000 chars) */
  description?: string;
  /** Cron expression (6-field: "sec min hour day month weekday") */
  cronExpression: string;
  /** Timezone (default: 'UTC') */
  timezone?: string;
  /** Target queue name */
  queueName: string;
  /**
   * Job payload template. Required: the API rejects a create without it
   * (HTTP 422), so this is typed as non-optional to surface the omission at
   * compile time rather than as a runtime 422.
   */
  payloadTemplate: JsonValue;
  /** Job priority (-100 to 100) */
  priority?: number;
  /** Max retries for scheduled jobs (0-100) */
  maxRetries?: number;
  /** Timeout in seconds (1-86400) */
  timeoutSeconds?: number;
  /** Tags for created jobs */
  tags?: JsonValue;
  /** Additional metadata */
  metadata?: JsonValue;
}

/** Response for creating a schedule */
export interface CreateScheduleResponse {
  id: string;
  name: string;
  cronExpression: string;
  nextRunAt?: string;
}

/** Parameters for updating a schedule */
export interface UpdateScheduleParams {
  name?: string;
  description?: string;
  cronExpression?: string;
  timezone?: string;
  payloadTemplate?: JsonValue;
  priority?: number;
  maxRetries?: number;
  timeoutSeconds?: number;
  isActive?: boolean;
  tags?: JsonValue;
  metadata?: JsonValue;
}

/** Parameters for listing schedules. They come newest first. */
export interface ListSchedulesParams extends ListParams {
  /** Only schedules that make jobs in this queue */
  queueName?: string;
  /** Only active or only paused schedules */
  isActive?: boolean;
  /** @deprecated The API ignores it. */
  orderBy?: string;
  /** @deprecated The API ignores it. */
  orderDir?: "asc" | "desc";
  /**
   * @deprecated The API ignores it: you always get the schedules of your own
   * organization.
   */
  organizationId?: string;
}

/** Response for manual trigger */
export interface TriggerScheduleResponse {
  jobId: string;
  triggeredAt: string;
}

/** Schedule execution run */
export interface ScheduleRun {
  id: string;
  scheduleId: string;
  jobId?: string;
  status: ScheduleRunStatus;
  errorMessage?: string;
  startedAt: string;
  completedAt?: string;
  /** Status of the job now; `null` when the run made none or it is gone */
  jobStatus?: JobStatus | null;
}
