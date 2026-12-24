/**
 * Admin API Types
 */

import type { JsonValue } from "./common.js";
import type {
  Organization,
  OrganizationUsage,
  PlanLimits,
} from "./organizations.js";

export interface AdminListOrganizationsParams {
  planTier?: string;
  search?: string;
  limit?: number;
  offset?: number;
  sortBy?: string;
  sortOrder?: "asc" | "desc" | string;
}

export interface AdminUsageStats {
  jobsToday: number;
  activeJobs: number;
  queues: number;
  workers: number;
  apiKeys: number;
}

export interface AdminOrganizationSummary {
  id: string;
  name: string;
  slug: string;
  planTier: string;
  billingEmail?: string | null;
  createdAt: string;
  updatedAt: string;
  usage: AdminUsageStats;
}

export interface AdminOrganizationList {
  organizations: AdminOrganizationSummary[];
  total: number;
  limit: number;
  offset: number;
}

export interface AdminOrganizationDetail {
  id: string;
  name: string;
  slug: string;
  planTier: string;
  billingEmail?: string | null;
  settings: JsonValue;
  /** Keys in snake_case, see {@link AdminUpdateOrganizationParams.customLimits} */
  customLimits?: JsonValue | null;
  stripeCustomerId?: string | null;
  stripeSubscriptionId?: string | null;
  stripeSubscriptionStatus?: string | null;
  stripeCurrentPeriodEnd?: string | null;
  stripeCancelAtPeriodEnd?: boolean | null;
  createdAt: string;
  updatedAt: string;
  usageInfo: OrganizationUsage;
  apiKeysCount: number;
  totalJobs: number;
}

export interface AdminUpdateOrganizationParams {
  planTier?: string;
  billingEmail?: string | null;
  settings?: JsonValue;
  /**
   * Limits that replace those of the plan. The keys are the API's own names in
   * snake_case and are sent as they are, for example
   * `{ max_jobs_per_day: 50000, max_queues: null }`; the API answers 400 for a
   * name it does not know, `maxJobsPerDay` included.
   *
   * Counts, where `null` means no limit: `max_jobs_per_day`, `max_active_jobs`,
   * `max_queues`, `max_workers`, `max_api_keys`, `max_schedules`,
   * `max_workflows`, `max_webhooks`. Settings, where `null` keeps the plan's
   * value: `max_payload_size_bytes`, `rate_limit_requests_per_second`,
   * `rate_limit_burst`, `job_retention_days`, `history_retention_days`.
   */
  customLimits?: JsonValue | null;
  /** `null` removes it */
  stripeCustomerId?: string | null;
  /** `null` removes it */
  stripeSubscriptionId?: string | null;
}

export interface AdminCreateOrganizationParams {
  name: string;
  slug: string;
  billingEmail?: string;
  planTier?: string;
}

export interface AdminApiKeyResponse {
  id: string;
  key: string;
  name: string;
  createdAt: string;
}

export interface AdminCreateOrganizationResponse {
  organization: Organization;
  apiKey: AdminApiKeyResponse;
}

export interface AdminCreateApiKeyParams {
  name: string;
  queues?: string[];
}

export interface AdminDeleteOrganizationParams {
  hardDelete?: boolean;
}

export interface PlanCount {
  plan: string;
  count: number;
}

export interface AdminPlatformStats {
  organizations: {
    total: number;
    byPlan: PlanCount[];
    createdToday: number;
    createdThisWeek: number;
  };
  jobs: {
    totalActive: number;
    pending: number;
    processing: number;
    completed24h: number;
    failed24h: number;
  };
  workers: {
    total: number;
    healthy: number;
    degraded: number;
  };
  system: {
    apiVersion: string;
    uptimeSeconds: number;
  };
}

export type AdminPlanLimits = PlanLimits;
