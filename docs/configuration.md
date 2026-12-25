# Configuration Guide

This guide covers all configuration options for the Spooled SDK.

## Client Configuration

```typescript
import { SpooledClient, isRetryableError } from "@spooled/sdk";

const client = new SpooledClient({
  // === Authentication (required - one of these) ===
  apiKey: "sp_live_...", // API key (sp_live_/sp_test_; legacy sk_ prefixes are also accepted)
  accessToken: "jwt_token", // Or JWT access token
  refreshToken: "refresh_token", // Optional: for auto token renewal
  adminKey: "admin_...", // Optional: for admin endpoints

  // === API Settings ===
  baseUrl: "https://api.spooled.cloud", // REST API base URL (default)
  wsUrl: "wss://api.spooled.cloud", // WebSocket URL for realtime (default: derived from baseUrl)
  grpcAddress: "grpc.spooled.cloud:443", // gRPC server address (default)
  grpcUseTls: true, // TLS for gRPC (default: on, except for localhost)
  timeout: 30000, // Request timeout in ms (default: 30000)

  // === Retry Configuration ===
  retries: 3, // Shorthand for retry.maxRetries
  retryDelay: 1000, // Shorthand for retry.baseDelay

  retry: {
    maxRetries: 3, // Max retry attempts (default: 3)
    baseDelay: 1000, // Base delay in ms (default: 1000)
    maxDelay: 30000, // Max delay cap in ms (default: 30000)
    factor: 2, // Exponential backoff factor (default: 2)
    jitter: true, // Add randomness to delays (default: true)
    retryOn: (error, attempt) => {
      // Custom retry logic
      return isRetryableError(error) && attempt < 3;
    },
  },

  // === Circuit Breaker ===
  circuitBreaker: {
    enabled: true, // Enable circuit breaker (default: true)
    failureThreshold: 5, // Failures to open circuit (default: 5)
    successThreshold: 3, // Successes to close circuit (default: 3)
    timeout: 30000, // Time before retry after open (default: 30000)
  },

  // === Advanced ===
  headers: {
    // Custom headers for all requests
    "X-Custom-Header": "value",
  },
  fetch: customFetch, // Custom fetch implementation
  userAgent: "my-app/1.0.0", // Custom user agent
  debug: true, // Enable debug logging
  autoRefreshToken: true, // Auto-refresh JWT tokens (default: true)
});
```

## Environment Variables

The SDK does not read environment variables by itself: what you do not pass has its default. If you keep
the settings in the environment, pass them on. These names are used in the examples:

```bash
SPOOLED_API_KEY=sp_live_your_api_key
SPOOLED_API_URL=https://api.spooled.cloud
SPOOLED_WS_URL=wss://api.spooled.cloud
SPOOLED_GRPC_ADDRESS=grpc.spooled.cloud:443
SPOOLED_DEBUG=true
```

Example usage:

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: process.env.SPOOLED_API_KEY!,
  baseUrl: process.env.SPOOLED_API_URL,
  wsUrl: process.env.SPOOLED_WS_URL,
  grpcAddress: process.env.SPOOLED_GRPC_ADDRESS,
  debug: process.env.SPOOLED_DEBUG === "true",
});
```

An option that is `undefined`, like that of a variable that is not set, keeps its default.

## Self-Hosted Deployment

If you're running your own Spooled instance, configure the SDK to point to your server:

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: "sp_live_your_key",

  // Point to your self-hosted instance
  baseUrl: "https://spooled.your-company.com",

  // WebSocket URL (optional - derived from baseUrl if not set)
  // Only needed if WebSocket is on a different host
  wsUrl: "wss://spooled.your-company.com",

  // gRPC address (optional - only if using gRPC workers). TLS is on unless the
  // address is localhost; set grpcUseTls: false for a server without it.
  grpcAddress: "grpc.your-company.com:443",
});
```

### URL Derivation

A path in `baseUrl` is kept, for an API behind a reverse proxy prefix:
`https://example.com/spooled` sends requests to `https://example.com/spooled/api/v1/...`, and realtime
connections as well. A trailing slash is ignored, and so is a trailing `/api` or `/api/v1`, which the
SDK adds itself.

If `wsUrl` is not explicitly set, it's automatically derived from `baseUrl`:

| `baseUrl`                         | Derived `wsUrl`                 |
| --------------------------------- | ------------------------------- |
| `https://api.example.com`         | `wss://api.example.com`         |
| `http://localhost:8080`           | `ws://localhost:8080`           |
| `https://spooled.company.com:443` | `wss://spooled.company.com:443` |

### Local Development

For local development, you might use:

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: "sp_test_local_dev_key",
  baseUrl: "http://localhost:8080",
  grpcAddress: "localhost:50051",
  debug: true,
});
```

## Retry Behavior

The SDK uses exponential backoff with jitter to retry its own HTTP requests after transient failures. This is client-side and separate from job retries on the server, which use a fixed `2^n` second delay capped at 60 s (not configurable):

```
delay = min(maxDelay, baseDelay * factor ^ (attempt - 1)) + up to 25% jitter, never above maxDelay
```

| Attempt | Without jitter | With jitter   |
| ------- | -------------- | ------------- |
| 1       | 1000ms         | 1000-1250ms   |
| 2       | 2000ms         | 2000-2500ms   |
| 3       | 4000ms         | 4000-5000ms   |
| 4       | 8000ms         | 8000-10000ms  |
| 5       | 16000ms        | 16000-20000ms |

When a 429 or a 5xx response carries `Retry-After`, the SDK waits exactly that long, even beyond
`maxDelay`, because an earlier request would be refused again. All waits the server asks for during one
call may add up to `maxDelay * maxRetries` (90 seconds with the defaults, at least 5 seconds). Past
that the call fails at once with the `RateLimitError` (`rateLimitInfo.retryAfter`) or `ServerError`
(`retryAfter`), so you can schedule the work yourself.

### Retryable Errors

By default, these errors trigger retries:

- Network errors (connection refused, DNS failures)
- Timeout errors
- 429 Too Many Requests (waits for `Retry-After`), but not a plan quota
- 5xx Server errors (waits for `Retry-After` when present)

Non-retryable errors:

- 400 Bad Request
- 401 Unauthorized
- 403 Forbidden
- 404 Not Found
- 409 Conflict
- Redirects (code `REDIRECT`): they are not followed, because the credentials would go along to the
  new address. The message names it; set `baseUrl` to the final address of the API.
- A success that is a web page or broken JSON (code `INVALID_RESPONSE`): something in front of the API
  answered, or the answer was cut short, so nothing is known about the request. `complete`, `fail`,
  `release` and the heartbeats are retried all the same.
- A payload that cannot be written as JSON (a `BigInt`, a cycle): the `TypeError` is thrown before a
  request is sent.

### Custom Retry Logic

```typescript
import { SpooledClient, ValidationError } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: "sp_live_...",
  retry: {
    maxRetries: 5,
    retryOn: (error, attempt) => {
      // Don't retry validation errors
      if (error instanceof ValidationError) {
        return false;
      }
      // Retry everything else up to 5 times
      return attempt < 5;
    },
  },
});
```

## Circuit Breaker

The circuit breaker prevents cascading failures by temporarily blocking requests after repeated failures.

### States

```
CLOSED → (failures >= threshold) → OPEN → (timeout expires) → HALF_OPEN
                                                                    ↓
                              CLOSED ← (successes >= threshold) ←──┘
                                                                    ↓
                              OPEN ← (any failure) ←───────────────┘
```

### Configuration

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: "sp_live_...",
  circuitBreaker: {
    enabled: true,
    failureThreshold: 5, // Open after 5 consecutive failures
    successThreshold: 3, // Close after 3 consecutive successes
    timeout: 30000, // Try again after 30 seconds
  },
});
```

While the circuit is half-open, at most `successThreshold` requests at a time test the API; the others
are refused as if it were open.

### Calls That Ignore the Circuit Breaker

`jobs.complete()`, `jobs.fail()`, `jobs.heartbeat()` and `workers.heartbeat()` are always sent, and
their outcome is not counted. They keep a job alive or report its result: refusing them for 30 seconds
after a short outage would lose the lease of every running job and the result of every finished one.

### What Counts as a Failure

One call counts once, however often it was retried. Network errors, timeouts, 408 and 5xx responses count toward `failureThreshold`. Other 4xx
responses do not, and neither does any 429: a rate-limit 429 means "slow down for `Retry-After`
seconds", which the retry layer already does, and a quota 429 is not retried at all. Before 1.4.0 a
burst above the plan limit could open the breaker on rate-limit 429s and fail every call on the
client for `timeout` milliseconds. `isCircuitBreakerFailure` (exported) is the default predicate.

To decide yourself which errors count, or to watch the breaker, add `isFailure` and
`onStateChange` to the `circuitBreaker` option. They are typed by `CircuitBreakerOptions` and
`CircuitStateChange` (both exported), and `createCircuitBreaker()` and `new CircuitBreaker()` take
the same options.

```typescript
import {
  SpooledClient,
  RateLimitError,
  isCircuitBreakerFailure,
} from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: "sp_live_...",
  circuitBreaker: {
    // Replaces the default predicate: also count rate-limit 429s.
    isFailure: (error) =>
      error instanceof RateLimitError || isCircuitBreakerFailure(error),
    onStateChange: ({ from, to, failureCount }) => {
      console.log(`breaker ${from} -> ${to} after ${failureCount} failures`);
    },
  },
});
```

### Handling Circuit Breaker Errors

```typescript
import { CircuitBreakerOpenError } from "@spooled/sdk";

try {
  await client.jobs.create({
    queueName: "emails",
    payload: { to: "user@example.com" },
  });
} catch (error) {
  if (error instanceof CircuitBreakerOpenError) {
    console.log("Circuit breaker is open, try again later");
  }
}
```

## Debug Logging

Enable debug mode to see all API requests and responses:

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: "sp_live_...",
  debug: true,
});
```

Or provide a custom logger:

```typescript
import { SpooledClient } from "@spooled/sdk";

const client = new SpooledClient({
  apiKey: "sp_live_...",
  debug: (message, meta) => {
    console.log(`[Spooled] ${message}`, meta);
  },
});
```

Example output:

```
[Spooled] POST /api/v1/jobs { body: { queue_name: 'emails', ... } }
[Spooled] Response 201 { job_id: 'job_abc123', created: true }
```

## Custom Fetch Implementation

Useful for testing or special runtime environments:

```typescript
import { SpooledClient } from "@spooled/sdk";

// Mock fetch for testing
const mockFetch: typeof fetch = async (input, init) => {
  console.log("Fetching:", input);
  return fetch(input, init);
};

const client = new SpooledClient({
  apiKey: "sp_live_...",
  fetch: mockFetch,
});
```

## Multiple Clients

You can create multiple clients for different environments or API keys:

```typescript
import { SpooledClient } from "@spooled/sdk";

// Spooled Cloud (production)
const cloudClient = new SpooledClient({
  apiKey: "sp_live_production_key",
});

// Self-hosted instance
const selfHostedClient = new SpooledClient({
  apiKey: "sp_live_self_hosted_key",
  baseUrl: "https://spooled.your-company.com",
  grpcAddress: "grpc.your-company.com:443",
});

// Local development
const localClient = new SpooledClient({
  apiKey: "sp_test_dev_key",
  baseUrl: "http://localhost:8080",
  grpcAddress: "localhost:50051",
  debug: true,
});

// Admin client
const adminClient = new SpooledClient({
  apiKey: "sp_live_...",
  adminKey: "admin_super_secret",
});
```

## Type Exports

Import configuration types for TypeScript:

```typescript
import type {
  SpooledClientConfig,
  RetryConfig,
  CircuitBreakerConfig,
  ResolvedConfig,
} from "@spooled/sdk";

const config: SpooledClientConfig = {
  apiKey: "sp_live_...",
  timeout: 60000,
};
```
