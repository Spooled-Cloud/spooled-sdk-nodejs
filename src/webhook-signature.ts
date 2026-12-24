/**
 * Checking that a webhook really comes from Spooled.
 */

import { Buffer } from "buffer";
import { createHmac, timingSafeEqual } from "crypto";

/** Five minutes, for a slow delivery and for clocks that differ. */
const DEFAULT_TOLERANCE_SECS = 300;

/** Request headers as `fetch` (`Headers`) or Node.js (`req.headers`) have them */
export type WebhookHeaders =
  | { get(name: string): string | null }
  | Record<string, string | string[] | undefined>;

/**
 * Whether a delivery of an outgoing webhook was signed with `secret`.
 *
 * Spooled signs `<X-Spooled-Timestamp>.<raw body>` with HMAC-SHA256 and sends
 * the result as `X-Spooled-Signature: sha256=<hex>`. A delivery whose time is
 * more than `toleranceSecs` away from now is refused, so that a captured one
 * cannot be sent again later.
 *
 * Whatever a sender puts into the request gives `false`, never an exception.
 *
 * @param rawBody - The request body exactly as it arrived. Not the parsed JSON,
 *   and not that turned into text again: the bytes would differ.
 * @param headers - The request headers, in upper or lower case
 * @param secret - The `secret` the webhook was created with (not the webhook
 *   token of the organization). An empty one never matches.
 * @param toleranceSecs - Allowed age in seconds, both ways (default: 300)
 *
 * @example
 * ```typescript
 * app.post("/hooks/spooled", express.raw({ type: "*\/*" }), (req, res) => {
 *   if (!verifyWebhookSignature(req.body, req.headers, secret)) {
 *     return res.sendStatus(401);
 *   }
 *   const event = JSON.parse(req.body.toString());
 *   res.sendStatus(200);
 * });
 * ```
 */
export function verifyWebhookSignature(
  rawBody: string | Uint8Array | ArrayBuffer,
  headers: WebhookHeaders,
  secret: string,
  toleranceSecs: number = DEFAULT_TOLERANCE_SECS,
): boolean {
  const body = toBytes(rawBody);
  const timestamp = header(headers, "x-spooled-timestamp");
  const signature = /^sha256=([0-9a-f]{64})$/i.exec(
    header(headers, "x-spooled-signature"),
  );
  if (!body || !secret || !signature || !/^\d{1,15}$/.test(timestamp)) {
    return false;
  }
  const tolerance = toleranceSecs > 0 ? toleranceSecs : DEFAULT_TOLERANCE_SECS;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > tolerance) {
    return false;
  }
  const expected = createHmac("sha256", secret)
    .update(`${timestamp}.`)
    .update(body)
    .digest();
  return timingSafeEqual(Buffer.from(signature[1], "hex"), expected);
}

function toBytes(body: unknown): Uint8Array | undefined {
  if (typeof body === "string") {
    return Buffer.from(body, "utf8");
  }
  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }
  return body instanceof Uint8Array ? body : undefined;
}

/** The value of a header in lower case, "" when it is not there. */
function header(headers: WebhookHeaders | undefined, name: string): string {
  let value: string | string[] | null | undefined;
  if (typeof headers?.get === "function") {
    value = headers.get(name);
  } else {
    for (const [key, entry] of Object.entries(headers ?? {})) {
      if (key.toLowerCase() === name) value = entry;
    }
  }
  return String((Array.isArray(value) ? value[0] : value) ?? "").trim();
}
