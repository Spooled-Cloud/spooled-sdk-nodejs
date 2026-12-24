/**
 * Whose answer is it?
 *
 * While the API restarts, a proxy in front of it answers in its place, with a
 * 404, 403 or 502 page of its own. That says nothing about a job, a token or an
 * id: it is an outage.
 */

/** Marks an error made from such an answer; the same in every bundle. */
const NOT_OF_THE_API = Symbol.for("@spooled/sdk/not-of-the-api");

/**
 * Whether an answer with an error status comes from the Spooled API: it has the
 * header `X-Api-Version`, or a body with a text `code` and a text `message`.
 */
export function isApiAnswer(
  versionHeader: string | string[] | null | undefined,
  body: unknown,
): boolean {
  if (versionHeader) {
    return true;
  }
  const { code, message } = (body ?? {}) as Record<string, unknown>;
  return typeof code === "string" && typeof message === "string";
}

/** The body of an answer, when it is JSON. */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** Remember that the answer behind this error was not the API's. */
export function markForeign<T extends Error>(error: T): T {
  Object.defineProperty(error, NOT_OF_THE_API, { value: true });
  return error;
}

/** Whether the error was made from an answer that is not the API's. */
export function isForeign(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error as { [NOT_OF_THE_API]?: boolean })[NOT_OF_THE_API] === true
  );
}
