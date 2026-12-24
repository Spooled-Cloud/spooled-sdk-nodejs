/**
 * API Keys Resource
 *
 * Handles API key operations.
 */

import type { HttpClient } from "../utils/http.js";
import { hasMoreFromHeaders } from "../utils/paging.js";
import { idSegment } from "../utils/path.js";
import type { ListPage } from "../types/common.js";
import type {
  ApiKeySummary,
  CreateApiKeyParams,
  CreateApiKeyResponse,
  ListApiKeysParams,
  UpdateApiKeyParams,
} from "../types/api-keys.js";

/** The API's page size for `GET /api-keys`, also the largest one. */
const API_KEYS_PAGE_LIMIT = 100;

export class ApiKeysResource {
  constructor(private readonly http: HttpClient) {}

  /**
   * List API keys (without sensitive data), newest first: at most 100 in one
   * call. {@link ApiKeysResource.listPage} tells whether there are more.
   */
  async list(params?: ListApiKeysParams): Promise<ApiKeySummary[]> {
    return (await this.listPage(params)).data;
  }

  /**
   * List one page of API keys with `hasMore` from the `X-Has-More` header. The
   * next page starts at `offset + data.length`.
   */
  async listPage(params?: ListApiKeysParams): Promise<ListPage<ApiKeySummary>> {
    const response = await this.http.request<ApiKeySummary[]>("/api-keys", {
      method: "GET",
      params: { limit: params?.limit, offset: params?.offset },
    });
    const data = response.data ?? [];
    return {
      data,
      hasMore: hasMoreFromHeaders(
        response.headers,
        data.length,
        params?.limit,
        API_KEYS_PAGE_LIMIT,
        API_KEYS_PAGE_LIMIT,
      ),
    };
  }

  /**
   * Create a new API key
   */
  async create(params: CreateApiKeyParams): Promise<CreateApiKeyResponse> {
    return this.http.post<CreateApiKeyResponse>("/api-keys", params);
  }

  /**
   * Get an API key by ID (without sensitive data)
   */
  async get(id: string): Promise<ApiKeySummary> {
    return this.http.get<ApiKeySummary>(
      `/api-keys/${idSegment(id, "API key id")}`,
    );
  }

  /**
   * Update an API key
   */
  async update(id: string, params: UpdateApiKeyParams): Promise<ApiKeySummary> {
    return this.http.put<ApiKeySummary>(
      `/api-keys/${idSegment(id, "API key id")}`,
      params,
    );
  }

  /**
   * Revoke an API key
   */
  async revoke(id: string): Promise<void> {
    await this.http.delete(`/api-keys/${idSegment(id, "API key id")}`);
  }
}
