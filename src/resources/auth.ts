/**
 * Auth Resource
 *
 * Handles authentication operations.
 */

import type { HttpClient, RequestOptions } from "../utils/http.js";
import type {
  LoginParams,
  LoginResponse,
  RefreshTokenParams,
  RefreshTokenResponse,
  CurrentUserResponse,
  ValidateTokenParams,
  ValidateTokenResponse,
  StartEmailLoginOptions,
  StartEmailLoginResponse,
  VerifyEmailResponse,
  CompleteSignupParams,
  CompleteSignupResponse,
  CheckEmailResponse,
} from "../types/auth.js";

export class AuthResource {
  constructor(
    private readonly http: HttpClient,
    /** Optional accessor for the client's current refresh token (used by logout) */
    private readonly getRefreshToken?: () => string | undefined,
  ) {}

  /**
   * Exchange API key for JWT tokens
   */
  async login(
    params: LoginParams,
    options?: RequestOptions,
  ): Promise<LoginResponse> {
    return this.http.post<LoginResponse>("/auth/login", params, {
      ...options,
      skipAuthRefresh: true,
    });
  }

  /**
   * Refresh access token using refresh token
   */
  async refresh(params: RefreshTokenParams): Promise<RefreshTokenResponse> {
    // The refresh call is what a 401 triggers; a 401 on it must surface, not
    // wait on (or start) another refresh.
    return this.http.post<RefreshTokenResponse>("/auth/refresh", params, {
      skipAuthRefresh: true,
    });
  }

  /**
   * Logout and revoke the refresh token server-side.
   *
   * The backend requires the refresh token in the body to invalidate the
   * session. When omitted, the client's current refresh token (if any) is
   * used automatically. For a client with an `accessToken`: the API answers 401
   * to an API key.
   */
  async logout(refreshToken?: string): Promise<void> {
    const token = refreshToken ?? this.getRefreshToken?.();
    await this.http.post<void>(
      "/auth/logout",
      token ? { refreshToken: token } : undefined,
    );
  }

  /**
   * Get current user/session info
   *
   * For a client with an `accessToken`: the API answers 401 to an API key.
   */
  async me(): Promise<CurrentUserResponse> {
    return this.http.get<CurrentUserResponse>("/auth/me");
  }

  /**
   * Validate a token
   *
   * POST /auth/validate is `{ valid, error?, claims? }`. Claims use `org_id`
   * (camelCased `orgId`), not `organizationId`. Invalid tokens send `error`,
   * not `message`.
   */
  async validate(params: ValidateTokenParams): Promise<ValidateTokenResponse> {
    const raw = await this.http.post<RawValidateTokenResponse>(
      "/auth/validate",
      params,
    );
    return mapValidate(raw);
  }

  /**
   * Start email-based login flow (sends a 6-digit code). Hand the code to
   * {@link AuthResource.verifyEmail}.
   */
  async startEmailLogin(
    email: string,
    options?: StartEmailLoginOptions,
  ): Promise<StartEmailLoginResponse> {
    return this.http.post<StartEmailLoginResponse>("/auth/email/start", {
      email,
      turnstileToken: options?.turnstileToken,
    });
  }

  /**
   * Check the 6-digit code of {@link AuthResource.startEmailLogin}.
   *
   * @example
   * ```typescript
   * const result = await client.auth.verifyEmail(email, code);
   * if (result.type === "login") {
   *   const { accessToken, refreshToken } = result;
   *   return new SpooledClient({ accessToken, refreshToken });
   * }
   * // A new address: make an organization for it
   * const { apiKey } = await client.auth.completeSignup({
   *   signupToken: result.signupToken,
   *   name: "My Company",
   *   slug: "my-company",
   * });
   * ```
   */
  async verifyEmail(email: string, code: string): Promise<VerifyEmailResponse> {
    return this.http.post<VerifyEmailResponse>(
      "/auth/email/verify",
      { email, code },
      { skipAuthRefresh: true },
    );
  }

  /**
   * Create the organization of a new address, see
   * {@link AuthResource.verifyEmail}
   */
  async completeSignup(
    params: CompleteSignupParams,
  ): Promise<CompleteSignupResponse> {
    return this.http.post<CompleteSignupResponse>(
      "/auth/signup/complete",
      params,
      { skipAuthRefresh: true },
    );
  }

  /**
   * Check whether email signup is open (GET /auth/check-email).
   *
   * Since backend 0.1.130, `exists` and `available` describe the address only
   * when the request carries the operator's admin key; otherwise they are
   * always `false` and `true`. Whether an address has an account is learned
   * from {@link AuthResource.verifyEmail} (`type: "login"` or `"signup"`),
   * after the emailed code.
   */
  async checkEmail(email: string): Promise<CheckEmailResponse> {
    return this.http.get<CheckEmailResponse>("/auth/check-email", {
      params: { email },
    });
  }
}

interface RawValidateTokenResponse {
  valid: boolean;
  message?: string;
  error?: string;
  claims?: {
    organizationId?: string;
    orgId?: string;
    apiKeyId?: string;
    queues?: string[];
    exp?: number;
    iat?: number;
  };
}

function mapValidate(raw: RawValidateTokenResponse): ValidateTokenResponse {
  const claims = raw.claims;
  const organizationId = claims?.organizationId ?? claims?.orgId;
  return {
    valid: raw.valid,
    message: raw.message ?? raw.error,
    error: raw.error ?? raw.message,
    claims: claims
      ? {
          organizationId: organizationId ?? "",
          orgId: claims.orgId ?? organizationId,
          apiKeyId: claims.apiKeyId ?? "",
          queues: claims.queues ?? [],
          exp: claims.exp ?? 0,
          iat: claims.iat ?? 0,
        }
      : undefined,
  };
}
