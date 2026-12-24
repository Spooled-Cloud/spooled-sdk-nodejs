/**
 * Workflow Types
 *
 * Types for workflow-related operations.
 */

import type {
  WorkflowStatus,
  DependencyMode,
  JsonObject,
  JsonValue,
  ListParams,
} from "./common.js";

/** Full workflow model */
export interface Workflow {
  id: string;
  organizationId: string;
  name: string;
  description?: string;
  status: WorkflowStatus;
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  metadata?: JsonObject;
}

/** Workflow response with progress. Optional fields are `null` when they are not set: check them with `== null`. */
export interface WorkflowResponse {
  id: string;
  name: string;
  description?: string | null;
  status: WorkflowStatus;
  totalJobs: number;
  completedJobs: number;
  failedJobs: number;
  progressPercent: number;
  createdAt: string;
  startedAt?: string | null;
  completedAt?: string;
  metadata?: JsonObject | null;
}

/** Job definition within a workflow */
export interface WorkflowJobDefinition {
  /** Unique key for this job within the workflow */
  key: string;
  /** Queue to enqueue the job to */
  queueName: string;
  /** Job payload */
  payload: JsonObject;
  /** Dependencies (keys of other jobs) */
  dependsOn?: string[];
  /** Dependency mode (default: 'all') */
  dependencyMode?: DependencyMode;
  /** Job priority */
  priority?: number;
  /** Maximum retries */
  maxRetries?: number;
  /** Timeout in seconds */
  timeoutSeconds?: number;
  /** The job is dropped when it has not started by then */
  expiresAt?: Date | string;
}

/** Parameters for creating a workflow */
export interface CreateWorkflowParams {
  /** Workflow name (1-255 chars: letters, digits, spaces and `- _ . : ( )`) */
  name: string;
  /** Optional description (max 1000 chars) */
  description?: string;
  /** Jobs to create (1-100) */
  jobs: WorkflowJobDefinition[];
  /** Additional metadata */
  metadata?: JsonObject;
}

/** Response for creating a workflow */
export interface CreateWorkflowResponse {
  workflowId: string;
  jobIds: Array<{ key: string; jobId: string }>;
  status?: WorkflowStatus;
}

/** Parameters for listing workflows */
export interface ListWorkflowsParams extends ListParams {
  /** Filter by status */
  status?: WorkflowStatus;
}

/** One edge on GET /jobs/{id}/dependencies */
export interface DependencyInfo {
  jobId: string;
  queueName: string;
  status: string;
}

/** GET /jobs/{id}/dependencies */
export interface JobWithDependencies {
  jobId: string;
  dependencies: DependencyInfo[];
  dependents: DependencyInfo[];
  dependenciesMet: boolean;
}

/** Parameters for adding dependencies */
export interface AddDependenciesParams {
  /** Job IDs that this job depends on (backend `depends_on`) */
  dependsOnJobIds?: string[];
  dependsOn?: string[];
  /** Backend `dependency_mode`: all (default) or any */
  dependencyMode?: "all" | "any";
  /** Accepted when it is `all` or `any`; other values are ignored */
  dependencyType?: string;
}

/** Response for adding dependencies */
export interface AddDependenciesResponse {
  added: number;
  dependenciesMet: boolean;
  /**
   * @deprecated Always empty, which does not mean that there are none: the API
   * does not return them here. Use `workflows.jobs.getDependencies(jobId)`.
   */
  dependencies: Array<{
    jobId: string;
    dependsOnJobId: string;
    dependencyType: string;
  }>;
}

/** Job within a workflow */
export interface WorkflowJob {
  /** Job ID */
  id: string;
  /** Workflow ID this job belongs to */
  workflowId: string;
  /**
   * Job key within the workflow. Backend 0.1.129+ returns it on workflow
   * details; it is undefined for workflows created earlier (the key was not
   * stored). The `jobIds` of `workflows.create()` always map keys to job IDs.
   */
  key?: string;
  /** Queue name */
  queueName: string;
  /** The `job_type` of its payload, `"job"` without one */
  jobType?: string;
  /**
   * Current job status.
   *
   * The names in this type are not quite those of the API. It never sends
   * `"queued"` and `"running"`, but `"scheduled"` and `"processing"`. Changing the
   * type would stop an exhaustive `switch` from compiling, so read it as the exact
   * type: `job.status as JobStatus`.
   */
  status:
    | "pending"
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "deadletter";
  /** Job payload */
  payload: JsonObject;
  /** Job result (if completed) */
  result?: JsonObject;
  /** Error message (if failed) */
  error?: string;
  /** Job IDs this job depends on */
  dependsOn: string[];
  /** Job priority */
  priority: number;
  /** Maximum retries */
  maxRetries: number;
  /** Current attempt number */
  attempt: number;
  /** Timeout in seconds */
  timeoutSeconds?: number;
  /** When the job was created */
  createdAt: string;
  /** When the job started running */
  startedAt?: string;
  /** When the job completed */
  completedAt?: string;
  /** When the job is due, if it waits for a time */
  scheduledAt?: string;
  /** When the job failed for good */
  failedAt?: string;
  /** When the job is tried again after a failure */
  nextRetryAt?: string;
  /** Tags of the job */
  metadata?: JsonValue;
}

/** Workflow job status summary */
export interface WorkflowJobStatus {
  /** Job ID */
  jobId: string;
  /** Job key within the workflow; undefined, see {@link WorkflowJob.key} */
  key?: string;
  /** Current status */
  status: string;
  /** Progress percentage (0-100) */
  progress?: number;
}
