/**
 * REST Module
 *
 * The REST API without gRPC and realtime events, for bundles and runtimes that
 * have no use for them. Nothing in here needs a Node.js module.
 */

export { SpooledRestClient } from "../rest-client.js";
export type {
  SpooledClientConfig,
  ResolvedConfig,
  RetryConfig,
  CircuitBreakerConfig,
  DebugFn,
} from "../config.js";
export * from "../errors.js";
export * from "../types/index.js";
export type { RequestOptions } from "../utils/http.js";
