/**
 * URL path segments
 *
 * An id from outside (`jobs.get(req.params.id)`) used to go into the path as it
 * was: `../api-keys/K` or `x?delete_jobs=true` reached another endpoint with
 * the application's own key. Every id and name in a path goes through here.
 */

import { ValidationError } from "../errors.js";

/**
 * Never part of an id the API issues or accepts. Escaping them is not enough:
 * a proxy may decode `%2F` or `%2e%2e` again before it routes the request.
 */
const NOT_IN_AN_ID = /[/\\?#%\p{Cc}]/u;

function refuse(what: string, rule: string): never {
  // The value stays out of the message: it may come from an end user, and
  // error messages end up in responses and logs.
  throw new ValidationError(
    `Invalid ${what}: ${rule}`,
    "INVALID_PATH_PARAMETER",
    { parameter: what },
  );
}

/**
 * Escape a name the caller chose (a queue name) as one path segment.
 *
 * The server decides which names exist, so any character is escaped, not
 * refused. An empty name, `.` and `..` have no escaped form: URL parsers drop
 * them, `%2e%2e` included.
 */
export function nameSegment(name: string, what: string): string {
  const value = typeof name === "number" ? String(name) : name;
  if (typeof value !== "string" || value === "") {
    refuse(what, "it must be a non-empty string");
  }
  if (value === "." || value === "..") {
    refuse(what, 'it must not be "." or ".."');
  }
  try {
    return encodeURIComponent(value);
  } catch {
    return refuse(what, "it is not valid Unicode text");
  }
}

/**
 * Check an id the server issued and escape it as one path segment.
 *
 * An id that could name another route is refused before a request leaves.
 */
export function idSegment(id: string, what: string): string {
  if (typeof id === "string" && NOT_IN_AN_ID.test(id)) {
    refuse(
      what,
      "it must not contain a slash, a backslash, ?, #, % or a control character",
    );
  }
  return nameSegment(id, what);
}
