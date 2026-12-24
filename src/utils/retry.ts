/**
 * Retry Utility
 *
 * Implements exponential backoff with jitter for retrying failed requests.
 */

import type { RetryConfig } from "../config.js";
import { RateLimitError, ServerError, isRetryableError } from "../errors.js";

/** Longest delay `setTimeout` accepts (a larger one fires immediately). */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** Options for a single retry operation */
export interface RetryOptions {
  /** Retry configuration */
  config: RetryConfig;
  /** Optional abort signal to cancel retries */
  signal?: AbortSignal;
  /** Callback for retry events (for logging/debugging) */
  onRetry?: (attempt: number, error: Error, delayMs: number) => void;
}

/**
 * `Retry-After` counts whole seconds, so settings that wait only milliseconds
 * could never honour one: this much is always waited for.
 */
const MIN_SERVER_WAIT_MS = 5000;

/**
 * Calculate delay for a given attempt using exponential backoff with optional jitter
 *
 * @param attempt - Current attempt number (1-based)
 * @param config - Retry configuration
 * @param retryAfterSeconds - Optional Retry-After header value. It is returned
 *   uncut: a request sent earlier than the server asked for is refused again.
 * @returns Delay in milliseconds, jitter included at most `maxDelay` unless the
 *   server asked for more
 */
export function calculateDelay(
  attempt: number,
  config: RetryConfig,
  retryAfterSeconds?: number,
): number {
  if (retryAfterSeconds !== undefined && retryAfterSeconds > 0) {
    return retryAfterSeconds * 1000;
  }

  // Leave room for up to 25% jitter below maxDelay, so that capped delays do
  // not all become equal.
  const cap = config.jitter ? config.maxDelay / 1.25 : config.maxDelay;

  // Calculate exponential delay: baseDelay * factor^(attempt-1)
  let delay = Math.min(
    config.baseDelay * Math.pow(config.factor, attempt - 1),
    cap,
  );

  if (config.jitter) {
    delay += Math.random() * delay * 0.25;
  }

  return Math.floor(delay);
}

/** The `Retry-After` the server sent with this error, in seconds. */
function retryAfterOf(error: Error): number | undefined {
  if (error instanceof RateLimitError) {
    return error.rateLimitInfo.retryAfter;
  }
  return error instanceof ServerError ? error.retryAfter : undefined;
}

/**
 * Check if an error should be retried
 *
 * @param error - The error to check
 * @param attempt - Current attempt number
 * @param config - Retry configuration
 * @returns Whether the error is retryable
 */
export function shouldRetry(
  error: Error,
  attempt: number,
  config: RetryConfig,
): boolean {
  // Don't retry if we've exhausted attempts
  // attempt is 1-based, so with maxRetries=2, we allow attempts 1, 2, 3 (initial + 2 retries)
  if (attempt > config.maxRetries) {
    return false;
  }

  // Use custom retry function if provided
  if (config.retryOn) {
    return config.retryOn(error, attempt);
  }

  // Default: retry on retryable errors
  return isRetryableError(error);
}

/**
 * Sleep for the specified duration
 *
 * @param ms - Duration in milliseconds
 * @param signal - Optional abort signal
 * @returns Promise that resolves after the delay or rejects if aborted
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const timeoutId = setTimeout(
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      },
      Math.min(ms, MAX_TIMER_MS),
    );

    const onAbort = () => {
      clearTimeout(timeoutId);
      reject(new DOMException("Aborted", "AbortError"));
    };

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Execute a function with retry logic
 *
 * @param fn - Async function to execute
 * @param options - Retry options
 * @returns Promise resolving to the function result
 * @throws Last error if all retries fail
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: RetryOptions,
): Promise<T> {
  const { config, signal, onRetry } = options;
  let lastError: Error | undefined;
  // What the retry settings may wait altogether also bounds the waits that the
  // server asks for. Beyond it the caller gets the error, with its
  // `retryAfter`, instead of a call that seems to hang.
  const longestWait = Math.max(
    config.maxDelay * config.maxRetries,
    MIN_SERVER_WAIT_MS,
  );
  let waitedForServer = 0;

  for (let attempt = 1; attempt <= config.maxRetries + 1; attempt++) {
    // Check if aborted before each attempt
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    try {
      return await fn();
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      lastError = err;

      // Check if we should retry
      if (!shouldRetry(err, attempt, config)) {
        throw err;
      }

      const retryAfter = retryAfterOf(err);
      let delayMs: number;
      if (retryAfter !== undefined && retryAfter > 0) {
        delayMs = calculateDelay(attempt, config, retryAfter);
        waitedForServer += delayMs;
        if (waitedForServer > longestWait) {
          throw err;
        }
      } else if (err instanceof RateLimitError && err.getRetryAfter() > 0) {
        // No Retry-After: a guess from the reset time (or a minute).
        delayMs = Math.min(err.getRetryAfter() * 1000, config.maxDelay);
      } else {
        delayMs = calculateDelay(attempt, config);
      }

      // Notify about retry
      onRetry?.(attempt, err, delayMs);

      // Wait before retrying
      await sleep(delayMs, signal);
    }
  }

  // Should not reach here, but throw last error just in case
  throw lastError ?? new Error("Retry failed with unknown error");
}

/**
 * Create a retry wrapper with pre-configured options
 *
 * @param config - Retry configuration
 * @returns Function to wrap async operations with retry logic
 */
export function createRetryWrapper(config: RetryConfig) {
  return function retry<T>(
    fn: () => Promise<T>,
    options?: Partial<Omit<RetryOptions, "config">>,
  ): Promise<T> {
    return withRetry(fn, {
      config,
      ...options,
    });
  };
}
