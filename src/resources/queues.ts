/**
 * Queues Resource
 *
 * Handles queue configuration and control operations.
 */

import type { HttpClient } from "../utils/http.js";
import { nameSegment } from "../utils/path.js";
import type {
  QueueConfig,
  QueueConfigSummary,
  QueueStats,
  UpdateQueueConfigParams,
  PauseQueueResponse,
  ResumeQueueResponse,
  DeleteQueueOptions,
} from "../types/queues.js";

export class QueuesResource {
  constructor(private readonly http: HttpClient) {}

  /**
   * List all queues
   */
  async list(): Promise<QueueConfigSummary[]> {
    return this.http.get<QueueConfigSummary[]>("/queues");
  }

  /**
   * Get queue configuration by name
   */
  async get(name: string): Promise<QueueConfig> {
    return this.http.get<QueueConfig>(
      `/queues/${nameSegment(name, "queue name")}`,
    );
  }

  /**
   * Update queue configuration
   */
  async updateConfig(
    name: string,
    params: UpdateQueueConfigParams,
  ): Promise<QueueConfig> {
    return this.http.put<QueueConfig>(
      `/queues/${nameSegment(name, "queue name")}/config`,
      params,
    );
  }

  /**
   * Get queue statistics
   */
  async getStats(name: string): Promise<QueueStats> {
    return this.http.get<QueueStats>(
      `/queues/${nameSegment(name, "queue name")}/stats`,
    );
  }

  /**
   * Pause a queue
   */
  async pause(name: string, reason?: string): Promise<PauseQueueResponse> {
    return this.http.post<PauseQueueResponse>(
      `/queues/${nameSegment(name, "queue name")}/pause`,
      reason ? { reason } : undefined,
    );
  }

  /**
   * Resume a paused queue
   */
  async resume(name: string): Promise<ResumeQueueResponse> {
    return this.http.post<ResumeQueueResponse>(
      `/queues/${nameSegment(name, "queue name")}/resume`,
    );
  }

  /**
   * Delete a queue configuration
   *
   * Without `deleteJobs` the API only deletes an explicit queue config of an
   * idle queue, and answers 409 otherwise: a queue that exists only because
   * jobs were posted to it has no config to delete, and a queue with pending
   * or processing jobs is not idle. Pass `{ deleteJobs: true }` to delete the
   * queue's jobs (and DLQ rows) along with it.
   */
  async delete(name: string, options?: DeleteQueueOptions): Promise<void> {
    await this.http.delete(`/queues/${nameSegment(name, "queue name")}`, {
      params: options?.deleteJobs ? { deleteJobs: true } : undefined,
    });
  }
}
