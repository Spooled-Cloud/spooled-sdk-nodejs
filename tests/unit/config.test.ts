/**
 * Config tests
 */

import { readFileSync } from "node:fs";
import { describe, it, expect } from "vitest";
import {
  resolveConfig,
  validateConfig,
  DEFAULT_CONFIG,
  SDK_VERSION,
  type SpooledClientConfig,
} from "../../src/config.js";
import { NotFoundError } from "../../src/errors.js";
import { SpooledClient } from "../../src/client.js";
import { SseRealtimeClient } from "../../src/realtime/sse.js";
import { WebSocketRealtimeClient } from "../../src/realtime/websocket.js";

describe("Config", () => {
  it("keeps runtime metadata synchronized with the package version", () => {
    const packageVersion = JSON.parse(
      readFileSync("package.json", "utf8"),
    ).version;
    expect(SDK_VERSION).toBe(packageVersion);
    expect(DEFAULT_CONFIG.userAgent).toBe(`@spooled/sdk-nodejs/${SDK_VERSION}`);
  });

  describe("resolveConfig", () => {
    it("should merge defaults with provided options", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
      });

      expect(config.apiKey).toBe("sk_test_123");
      expect(config.baseUrl).toBe(DEFAULT_CONFIG.baseUrl);
      expect(config.timeout).toBe(DEFAULT_CONFIG.timeout);
      expect(config.retry.maxRetries).toBe(DEFAULT_CONFIG.retry.maxRetries);
    });

    it("should allow overriding defaults", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
        baseUrl: "https://custom.api.com",
        timeout: 60000,
        retries: 5,
      });

      expect(config.baseUrl).toBe("https://custom.api.com");
      expect(config.timeout).toBe(60000);
      expect(config.retry.maxRetries).toBe(5);
    });

    it("should create debug function when debug is true", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
        debug: true,
      });

      expect(config.debug).toBeInstanceOf(Function);
    });

    it("should use custom debug function", () => {
      const customDebug = () => {};
      const config = resolveConfig({
        apiKey: "sk_test_123",
        debug: customDebug,
      });

      expect(config.debug).toBe(customDebug);
    });

    it("should set debug to null when not provided", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
      });

      expect(config.debug).toBeNull();
    });
  });

  describe("validateConfig", () => {
    it("should throw if no auth method provided", () => {
      const config = resolveConfig({} as any);
      expect(() => validateConfig(config)).toThrow(
        "requires either apiKey or accessToken",
      );
    });

    it("accepts an admin key alone (admin-only client)", () => {
      const config = resolveConfig({ adminKey: "sk_admin_secret" });
      expect(() => validateConfig(config)).not.toThrow();
    });

    it("should throw for invalid API key format", () => {
      const config = resolveConfig({
        apiKey: "invalid_key",
      });
      expect(() => validateConfig(config)).toThrow("Invalid API key format");
    });

    it("should accept valid API key format", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
      });
      expect(() => validateConfig(config)).not.toThrow();
    });

    it("should accept access token", () => {
      const config = resolveConfig({
        accessToken: "jwt_token_here",
      });
      expect(() => validateConfig(config)).not.toThrow();
    });

    it("should throw for invalid baseUrl", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
        baseUrl: "invalid-url",
      });
      expect(() => validateConfig(config)).toThrow(
        "baseUrl must start with http",
      );
    });

    it("should throw for invalid timeout", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
        timeout: 0,
      });
      expect(() => validateConfig(config)).toThrow(
        "timeout must be a positive number",
      );
    });

    it("should throw for invalid retry config", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
        retry: { maxRetries: -1 },
      });
      expect(() => validateConfig(config)).toThrow(
        "retry.maxRetries must be non-negative",
      );
    });

    it("should throw if maxDelay < baseDelay", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
        retry: { baseDelay: 5000, maxDelay: 1000 },
      });
      expect(() => validateConfig(config)).toThrow(
        "retry.maxDelay must be >= retry.baseDelay",
      );
    });
  });

  // Regression: reading a key from a .env line leaves a '\n' behind, and
  // undici's fetch rejects `Authorization: Bearer <key>\n` with an opaque
  // `TypeError: HeaderValue`. Trimming at resolveConfig time keeps the fix
  // aligned with the Go / PHP / Python SDKs.
  describe("options passed as undefined", () => {
    it("keep their defaults", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
        retries: undefined,
        retry: {
          maxRetries: undefined,
          baseDelay: undefined,
          maxDelay: undefined,
          factor: undefined,
          jitter: undefined,
        },
        circuitBreaker: {
          enabled: undefined,
          failureThreshold: undefined,
          successThreshold: undefined,
          timeout: undefined,
          isFailure: undefined,
        },
      });
      expect(config.retry).toEqual(DEFAULT_CONFIG.retry);
      expect(config.circuitBreaker).toEqual(DEFAULT_CONFIG.circuitBreaker);
      expect(() => validateConfig(config)).not.toThrow();
    });

    it("null from plain JavaScript counts as undefined", () => {
      const config = resolveConfig({
        apiKey: "sk_test_123",
        retry: { maxRetries: null as unknown as number },
      });
      expect(config.retry.maxRetries).toBe(3);
    });
  });

  it.each([
    ["timeout", { timeout: NaN }],
    ["retry.maxRetries", { retries: NaN }],
    ["retry.baseDelay", { retry: { baseDelay: NaN } }],
    ["retry.maxDelay", { retry: { maxDelay: NaN } }],
    ["retry.factor", { retry: { factor: NaN } }],
    [
      "circuitBreaker.failureThreshold",
      { circuitBreaker: { failureThreshold: NaN } },
    ],
    [
      "circuitBreaker.successThreshold",
      { circuitBreaker: { successThreshold: NaN } },
    ],
    ["circuitBreaker.timeout", { circuitBreaker: { timeout: NaN } }],
  ])("%s refuses a value that is not a number", (name, options) => {
    const config = resolveConfig({ apiKey: "sk_test_123", ...options });
    expect(() => validateConfig(config)).toThrow(name);
  });

  it("still accepts unlimited retries and a breaker that never opens", () => {
    const config = resolveConfig({
      apiKey: "sk_test_123",
      retry: { maxRetries: Infinity, maxDelay: Infinity },
      circuitBreaker: { failureThreshold: Infinity },
    });
    expect(() => validateConfig(config)).not.toThrow();
  });

  describe("base URL", () => {
    const urls = (baseUrl: string, wsUrl?: string) => {
      const config = resolveConfig({ apiKey: "sk_test_123", baseUrl, wsUrl });
      return [config.baseUrl, config.wsUrl];
    };

    it.each([
      ["https://api.example.com", "https://api.example.com"],
      ["https://api.example.com/", "https://api.example.com"],
      ["https://api.example.com:443//", "https://api.example.com:443"],
      ["https://example.com/spooled", "https://example.com/spooled"],
      ["https://example.com/spooled/", "https://example.com/spooled"],
      // The SDK adds this path itself, so it does not count twice.
      ["https://api.example.com/api/v1", "https://api.example.com"],
      ["https://api.example.com/api/v1/", "https://api.example.com"],
      ["https://api.example.com/api", "https://api.example.com"],
      ["https://example.com/spooled/api/v1", "https://example.com/spooled"],
      ["https://api.example.com/API/V1", "https://api.example.com"],
      ["https://example.com/myapi", "https://example.com/myapi"],
      ["https://api.example.com/?x=1#y", "https://api.example.com"],
      ["http://localhost:8080/\n", "http://localhost:8080"],
    ])("%s is used as %s", (given, used) => {
      expect(urls(given)).toEqual([used, used.replace(/^http/, "ws")]);
    });

    it("treats an explicit wsUrl the same way", () => {
      expect(
        urls("https://api.example.com", "wss://live.example.com/rt/"),
      ).toEqual(["https://api.example.com", "wss://live.example.com/rt"]);
    });

    it.each([
      ["https://h.test/", "https://h.test"],
      ["https://h.test/spooled/", "https://h.test/spooled"],
      ["https://h.test/api/v1", "https://h.test"],
    ])("REST, WebSocket and SSE of %s agree", async (baseUrl, prefix) => {
      const requested: string[] = [];
      const client = new SpooledClient({
        apiKey: "sk_test_123",
        baseUrl,
        fetch: async (input) => {
          requested.push(String(input));
          return new Response("{}", {
            headers: { "Content-Type": "application/json" },
          });
        },
      });
      await client.queues.list();
      await client.health.liveness();
      expect(requested).toEqual([
        `${prefix}/api/v1/queues`,
        `${prefix}/health/live`,
      ]);

      const options = { baseUrl, wsUrl: baseUrl, token: "t" };
      const sse = new SseRealtimeClient(options) as unknown as {
        buildSseUrl(): string;
      };
      expect(sse.buildSseUrl()).toBe(`${prefix}/api/v1/events`);
      const ws = new WebSocketRealtimeClient(options) as unknown as {
        buildWsUrl(): Promise<string>;
      };
      expect(await ws.buildWsUrl()).toBe(`${prefix}/api/v1/ws?token=t`);
    });
  });

  describe("a path in baseUrl that does not lead to the API", () => {
    const answering = (status: number, body: string, type = "text/plain") =>
      ({
        apiKey: "sk_test_123",
        fetch: async () =>
          new Response(body, { status, headers: { "Content-Type": type } }),
      }) satisfies Partial<SpooledClientConfig>;
    const notFound = JSON.stringify({ code: "NOT_FOUND", message: "No job" });

    it.each([
      ["another server", "404 page not found", "UNKNOWN_ERROR"],
      ["the API itself", "No route matches this path", "NOT_FOUND"],
    ])("is named in the error of %s", async (_n, message, code) => {
      const ofApi = code === "NOT_FOUND";
      const client = new SpooledClient({
        ...answering(
          404,
          ofApi ? JSON.stringify({ code, message }) : message,
          ofApi ? "application/json" : "text/plain",
        ),
        baseUrl: "https://h.test/v1",
      });
      const error = await client.jobs.get("j1").catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error).toMatchObject({ statusCode: 404, code });
      expect((error as Error).message).toMatch(/baseUrl.*"\/v1"/);
      expect((error as Error).message).toContain(message);
    });

    it.each([
      ["the API itself says 404", "/v1", 404, notFound, "application/json"],
      ["baseUrl has no path", "", 404, "404 page not found", "text/plain"],
      ["something else is wrong", "/v1", 400, "bad request", "text/plain"],
    ])("is not blamed when %s", async (_n, path, status, body, type) => {
      const client = new SpooledClient({
        ...answering(status, body, type),
        baseUrl: `https://h.test${path}`,
      });
      const error = await client.jobs.get("j1").catch((e: unknown) => e);
      expect((error as Error).message).not.toContain("baseUrl");
    });
  });

  describe("credential trimming", () => {
    it("trims trailing newline from apiKey", () => {
      const config = resolveConfig({ apiKey: "sp_test_abc\n" });
      expect(config.apiKey).toBe("sp_test_abc");
    });

    it("trims surrounding whitespace from every credential", () => {
      const config = resolveConfig({
        apiKey: "  sp_test_key  ",
        accessToken: "\tjwt.header.body\n",
        refreshToken: "\r\nrefresh\r\n",
        adminKey: " sk_admin_secret ",
      });

      expect(config.apiKey).toBe("sp_test_key");
      expect(config.accessToken).toBe("jwt.header.body");
      expect(config.refreshToken).toBe("refresh");
      expect(config.adminKey).toBe("sk_admin_secret");
    });

    it("treats whitespace-only credentials as unset", () => {
      const config = resolveConfig({
        apiKey: "   \n",
        accessToken: "\t",
      });

      expect(config.apiKey).toBeUndefined();
      expect(config.accessToken).toBeUndefined();
    });

    it("yields an Authorization header with no CR/LF", () => {
      const config = resolveConfig({
        apiKey: "sp_test_abcdefghijklmnopqrstuvwxyz\n",
      });
      const header = `Bearer ${config.apiKey ?? ""}`;
      expect(header).not.toContain("\n");
      expect(header).not.toContain("\r");
      expect(header).toBe("Bearer sp_test_abcdefghijklmnopqrstuvwxyz");
    });
  });
});
