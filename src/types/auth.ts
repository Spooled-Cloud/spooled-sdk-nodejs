/**
 * Auth Types
 *
 * Types for authentication operations.
 */

import type { PlanTier } from "./common.js";

/** Login request parameters */
export interface LoginParams {
  /** API key to exchange for JWT tokens */
  apiKey: string;
}

/** Login response */
export interface LoginResponse {
  accessToken: string;
  refreshToken: string;
  tokenType: "Bearer";
  expiresIn: number;
  refreshExpiresIn: number;
}

/** Token refresh parameters */
export interface RefreshTokenParams {
  refreshToken: string;
}

/** Token refresh response */
export interface RefreshTokenResponse {
  accessToken: string;
  tokenType: "Bearer";
  expiresIn: number;
}

/** Organization of the current session */
export interface CurrentUserOrganization {
  id: string;
  name: string;
  slug: string;
  planTier: PlanTier;
  billingEmail?: string | null;
}

/** Current user info response */
export interface CurrentUserResponse {
  organizationId: string;
  /** Name, plan and billing address of the organization */
  organization?: CurrentUserOrganization | null;
  apiKeyId: string;
  queues: string[];
  issuedAt: string;
  expiresAt: string;
}

/** Token validation parameters */
export interface ValidateTokenParams {
  token: string;
}

/** Token validation claims after camelCase. API `org_id` becomes `orgId`. */
export interface TokenClaims {
  organizationId: string;
  orgId?: string;
  apiKeyId: string;
  queues: string[];
  exp: number;
  iat: number;
}

/** POST /auth/validate — `{ valid, error?, claims? }`. `message` is mapped from `error`. */
export interface ValidateTokenResponse {
  valid: boolean;
  message?: string;
  error?: string;
  claims?: TokenClaims;
}

/** Options for `auth.startEmailLogin()` */
export interface StartEmailLoginOptions {
  /**
   * Token of a solved Cloudflare Turnstile challenge. A server that is set up
   * for Turnstile answers 400 without one.
   */
  turnstileToken?: string;
}

/** POST /auth/email/start — backend sends message + email_sent_to, not success */
export interface StartEmailLoginResponse {
  message: string;
  emailSentTo: string;
}

/** `auth.verifyEmail()` for an address that has an account */
export interface VerifyEmailLoginResult {
  type: "login";
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  expiresIn: number;
  refreshExpiresIn: number;
}

/** `auth.verifyEmail()` for an address without an account */
export interface VerifyEmailSignupResult {
  type: "signup";
  /** For `auth.completeSignup()` */
  signupToken: string;
  email: string;
  /** Seconds until `signupToken` runs out */
  expiresIn: number;
  /**
   * An organization uses this address as a billing address that was never
   * confirmed. Its owner signs in with an API key and confirms the address
   * instead of making a second organization.
   */
  unverifiedOrgExists: boolean;
}

/** POST /auth/email/verify: a login, or the way to a signup */
export type VerifyEmailResponse =
  | VerifyEmailLoginResult
  | VerifyEmailSignupResult;

/** Parameters for `auth.completeSignup()` */
export interface CompleteSignupParams {
  /** From `auth.verifyEmail()` */
  signupToken: string;
  /** Organization name (3-100 chars) */
  name: string;
  /** Organization slug (3-50 chars) */
  slug: string;
}

/** POST /auth/signup/complete */
export interface CompleteSignupResponse {
  organization: {
    id: string;
    name: string;
    slug: string;
    billingEmail: string;
  };
  /** The raw API key - only shown once! */
  apiKey: string;
  accessToken: string;
  refreshToken: string;
  tokenType: string;
  expiresIn: number;
}

/**
 * GET /auth/check-email. Since backend 0.1.130, `exists` is always `false` and
 * `available` always `true` unless the request carries the admin key.
 */
export interface CheckEmailResponse {
  exists: boolean;
  available: boolean;
  signupEnabled: boolean;
}
