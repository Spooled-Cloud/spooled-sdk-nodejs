/**
 * API Key Types
 *
 * Types for API key operations.
 */

/** API key summary (without sensitive data). Optional fields are `null` when they are not set: check them with `== null`. */
export interface ApiKeySummary {
  id: string;
  name: string;
  queues: string[];
  rateLimit?: number;
  isActive: boolean;
  createdAt: string;
  /**
   * Coarse last-use timestamp, written at most once per key per 5 minutes
   * rather than on every request. Treat it as "used recently", not as a live
   * signal: it can lag actual use by up to 5 minutes, so it cannot answer
   * "is this key in use right now" and idle-key checks must allow for the lag.
   */
  lastUsed?: string;
  expiresAt?: string;
  /**
   * Made by Spooled itself (the key of the dashboard after an email login). It
   * does not count toward the plan's number of keys.
   */
  isSystem?: boolean;
}

/** Parameters for listing API keys */
export interface ListApiKeysParams {
  /** Page size (1-100, default 100) */
  limit?: number;
  /** Keys to skip */
  offset?: number;
}

/** Parameters for creating an API key */
export interface CreateApiKeyParams {
  /** Key name (1-100 chars) */
  name: string;
  /** Allowed queues (empty = all) */
  queues?: string[];
  /** Rate limit override (1-10000) */
  rateLimit?: number;
  /** Expiration date */
  expiresAt?: Date | string;
}

/** Response for creating an API key */
export interface CreateApiKeyResponse {
  id: string;
  /** The raw API key - only shown once! */
  key: string;
  name: string;
  /** Allowed queues (empty = all) */
  queues?: string[];
  createdAt: string;
  expiresAt?: string;
}

/** Parameters for updating an API key */
export interface UpdateApiKeyParams {
  name?: string;
  queues?: string[];
  rateLimit?: number;
  isActive?: boolean;
}
