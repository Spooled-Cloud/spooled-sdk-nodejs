/**
 * Organizations Resource
 *
 * Handles organization operations including webhook token management.
 */

import type { HttpClient } from "../utils/http.js";
import { idSegment } from "../utils/path.js";
import { UnsupportedOperationError } from "../errors.js";
import type {
  Organization,
  OrganizationSummary,
  CreateOrganizationParams,
  CreateOrganizationResponse,
  UpdateOrganizationParams,
  OrganizationUsage,
  OrganizationMember,
  BillingEmailVerification,
  CheckSlugResponse,
  WebhookTokenResponse,
} from "../types/organizations.js";

export class OrganizationsResource {
  constructor(private readonly http: HttpClient) {}

  /**
   * Create a new organization (public endpoint, no auth required)
   */
  async create(
    params: CreateOrganizationParams,
  ): Promise<CreateOrganizationResponse> {
    return this.http.post<CreateOrganizationResponse>("/organizations", params);
  }

  /**
   * List organizations
   */
  async list(): Promise<OrganizationSummary[]> {
    return this.http.get<OrganizationSummary[]>("/organizations");
  }

  /**
   * Get an organization by ID
   */
  async get(id: string): Promise<Organization> {
    return this.http.get<Organization>(
      `/organizations/${idSegment(id, "organization id")}`,
    );
  }

  /**
   * Update an organization
   */
  async update(
    id: string,
    params: UpdateOrganizationParams,
  ): Promise<Organization> {
    return this.http.put<Organization>(
      `/organizations/${idSegment(id, "organization id")}`,
      params,
    );
  }

  /**
   * Delete an organization
   */
  async delete(id: string): Promise<void> {
    await this.http.delete(
      `/organizations/${idSegment(id, "organization id")}`,
    );
  }

  /**
   * Get organization usage and limits
   */
  async getUsage(): Promise<OrganizationUsage> {
    return this.http.get<OrganizationUsage>("/organizations/usage");
  }

  /**
   * Get organization members
   */
  async getMembers(id: string): Promise<OrganizationMember[]> {
    return this.http.get<OrganizationMember[]>(
      `/organizations/${idSegment(id, "organization id")}/members`,
    );
  }

  /**
   * Check slug availability
   */
  async checkSlug(slug: string): Promise<CheckSlugResponse> {
    return this.http.get<CheckSlugResponse>("/organizations/check-slug", {
      params: { slug },
    });
  }

  /**
   * Generate a unique slug from an organization name
   */
  async generateSlug(name: string): Promise<{ slug: string }> {
    return this.http.post<{ slug: string }>("/organizations/generate-slug", {
      name,
    });
  }

  /**
   * Send a 6-digit code to the billing address of the organization, to confirm
   * it with {@link OrganizationsResource.verifyBillingEmail}. A confirmed
   * address can sign in by email.
   */
  async startBillingEmailVerification(): Promise<BillingEmailVerification> {
    return this.http.post<BillingEmailVerification>(
      "/organizations/billing-email/verification",
    );
  }

  /**
   * Confirm the billing address with the code that was sent to it
   */
  async verifyBillingEmail(code: string): Promise<BillingEmailVerification> {
    return this.http.post<BillingEmailVerification>(
      "/organizations/billing-email/verify",
      { code },
    );
  }

  /**
   * Get the webhook token for the current organization.
   *
   * Calls that come in to Spooled (`POST /webhooks/{org_id}/custom`, or
   * `client.ingest.custom()`) prove themselves with this token in the
   * `X-Webhook-Token` header. It has nothing to do with the signature of the
   * webhooks Spooled sends to you: those are signed with the `secret` of the
   * webhook, see `verifyWebhookSignature()`.
   *
   * @example
   * ```typescript
   * const { webhookToken, webhookUrl } = await client.organizations.getWebhookToken();
   * console.log('Webhook token:', webhookToken);
   * ```
   */
  async getWebhookToken(): Promise<WebhookTokenResponse> {
    return this.http.get<WebhookTokenResponse>("/organizations/webhook-token");
  }

  /**
   * Regenerate the webhook token for the current organization.
   *
   * The old token stops working at once: every caller of
   * `POST /webhooks/{org_id}/custom` needs the new one.
   *
   * @example
   * ```typescript
   * const { webhookToken: newToken } = await client.organizations.regenerateWebhookToken();
   * console.log('New webhook token:', newToken);
   * ```
   */
  async regenerateWebhookToken(): Promise<WebhookTokenResponse> {
    return this.http.post<WebhookTokenResponse>(
      "/organizations/webhook-token/regenerate",
    );
  }

  /**
   * Clear/delete the webhook token for the current organization.
   *
   * @deprecated The API refuses this operation on purpose (an org without a
   * webhook token would have an open public ingestion endpoint) and always
   * answers with an error. This method now throws
   * {@link UnsupportedOperationError} without a network call; rotate the token
   * with {@link OrganizationsResource.regenerateWebhookToken} instead. It will
   * be removed in the next major release.
   */
  async clearWebhookToken(): Promise<void> {
    throw new UnsupportedOperationError(
      "organizations.clearWebhookToken",
      "clearing the webhook token is not allowed; use organizations.regenerateWebhookToken() to rotate it",
    );
  }
}
