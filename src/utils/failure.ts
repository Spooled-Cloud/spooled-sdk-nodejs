/**
 * Failure message coercion
 *
 * A worker that reports a failure must always succeed in doing so: otherwise
 * the job stays `processing` until its lease runs out, then runs again, and the
 * reason is lost. The text of a failure is therefore always made acceptable
 * before it is sent.
 */

/** Longest error text the API stores, in bytes. */
export const MAX_FAILURE_MESSAGE_BYTES = 4096;

/** Marks a cut message, as the API marks the ones it cuts itself. */
const TRUNCATION_SUFFIX = "... [truncated]";

/** Text sent when a handler failed without saying why. */
export const DEFAULT_FAILURE_MESSAGE = "Job failed";

/**
 * Make `message` acceptable to the fail endpoint: empty becomes
 * {@link DEFAULT_FAILURE_MESSAGE}; text over {@link MAX_FAILURE_MESSAGE_BYTES}
 * is cut between two characters and marked.
 */
export function coerceFailureMessage(message: unknown): string {
  const text = message == null ? "" : String(message);
  if (text === "") {
    return DEFAULT_FAILURE_MESSAGE;
  }
  // No character takes more than three bytes per UTF-16 unit.
  if (text.length * 3 <= MAX_FAILURE_MESSAGE_BYTES) {
    return text;
  }
  const bytes = new globalThis.TextEncoder().encode(text);
  if (bytes.length <= MAX_FAILURE_MESSAGE_BYTES) {
    return text;
  }
  let end = MAX_FAILURE_MESSAGE_BYTES - TRUNCATION_SUFFIX.length;
  while ((bytes[end] & 0xc0) === 0x80) {
    end--; // inside a multi-byte character
  }
  return (
    new globalThis.TextDecoder().decode(bytes.subarray(0, end)) +
    TRUNCATION_SUFFIX
  );
}

/**
 * The text of whatever a handler threw. Never throws itself, although anything
 * can be thrown: an object without a prototype cannot be turned into a string.
 */
export function describeThrown(thrown: unknown): string {
  try {
    return coerceFailureMessage(
      thrown instanceof Error ? thrown.message : String(thrown),
    );
  } catch {
    return "The handler threw a value that cannot be shown as text";
  }
}
