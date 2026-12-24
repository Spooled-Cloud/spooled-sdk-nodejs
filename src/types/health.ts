/**
 * Health and Metrics Types
 */

export interface HealthResponse {
  status: string;
  /** Version is omitted from unauthenticated /health responses */
  version?: string | null;
  database: boolean;
  cache: boolean;
  /** The gRPC server accepts calls */
  grpc?: boolean;
  /** The scheduler is running */
  scheduler?: boolean;
}
