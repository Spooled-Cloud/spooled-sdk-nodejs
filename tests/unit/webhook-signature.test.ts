/**
 * verifyWebhookSignature(): HMAC-SHA256 over `<timestamp>.<body>`, keyed with
 * the secret of the webhook.
 */

import { Buffer } from "node:buffer";
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyWebhookSignature } from "../../src/index.js";

const secret = "whsec_test";
const body = '{"event":"job.completed","data":{"name":"Zoë"}}';
const now = () => Math.floor(Date.now() / 1000);
const sign = (
  timestamp: number | string,
  text: string | Buffer = body,
  key = secret,
) =>
  "sha256=" +
  createHmac("sha256", key).update(`${timestamp}.`).update(text).digest("hex");
const signed = (
  timestamp: number | string = now(),
  text?: string | Buffer,
) => ({
  "x-spooled-timestamp": String(timestamp),
  "x-spooled-signature": sign(timestamp, text),
});

describe("verifyWebhookSignature()", () => {
  it("knows the signature of the server", () => {
    // Made with: printf '1700000000.{"event":"job.completed"}' |
    //   openssl dgst -sha256 -hmac whsec_test
    const headers = {
      "X-Spooled-Timestamp": "1700000000",
      "X-Spooled-Signature":
        "sha256=51be9920773f454007b9aaf2ef84578604f287a1ad8b1cf6918458c66aac6bd8",
    };
    const sent = '{"event":"job.completed"}';
    const age = now() - 1700000000 + 60;
    expect(verifyWebhookSignature(sent, headers, secret, age)).toBe(true);
    expect(verifyWebhookSignature(sent, headers, secret)).toBe(false);
  });

  it("takes the body and the headers in every common form", () => {
    const bytes = Buffer.from(body);
    const view = new Uint8Array(bytes);
    const buffer = view.buffer.slice(
      view.byteOffset,
      view.byteOffset + view.length,
    );
    for (const raw of [body, bytes, view, buffer]) {
      expect(verifyWebhookSignature(raw, signed(), secret)).toBe(true);
    }
    const headers = signed();
    for (const form of [
      new Headers(headers),
      Object.fromEntries(
        Object.entries(headers).map(([name, value]) => [name, [value]]),
      ),
      {
        "X-Spooled-Timestamp": headers["x-spooled-timestamp"],
        "X-Spooled-Signature": ` ${headers["x-spooled-signature"]} `,
      },
    ]) {
      expect(verifyWebhookSignature(body, form, secret)).toBe(true);
    }
  });

  it("checks the bytes, not their text", () => {
    const bytes = Buffer.from([0xff, 0xfe, 0x7b, 0x7d]);
    expect(verifyWebhookSignature(bytes, signed(now(), bytes), secret)).toBe(
      true,
    );
  });

  it("refuses another body, secret or time", () => {
    const headers = signed();
    expect(verifyWebhookSignature(`${body} `, headers, secret)).toBe(false);
    expect(verifyWebhookSignature(body, headers, "whsec_other")).toBe(false);
    const later = String(Number(headers["x-spooled-timestamp"]) + 1);
    const moved = { ...headers, "x-spooled-timestamp": later };
    expect(verifyWebhookSignature(body, moved, secret)).toBe(false);
  });

  it("refuses a delivery from more than five minutes ago or ahead", () => {
    for (const [shift, valid] of [
      [-290, true],
      [290, true],
      [-310, false],
      [310, false],
    ] as const) {
      const headers = signed(now() + shift);
      expect(verifyWebhookSignature(body, headers, secret)).toBe(valid);
    }
    const old = signed(now() - 50);
    expect(verifyWebhookSignature(body, old, secret, 100)).toBe(true);
    expect(verifyWebhookSignature(body, old, secret, 10)).toBe(false);
  });

  it("refuses an empty secret, whatever the signature", () => {
    const timestamp = now();
    const forged = {
      "x-spooled-timestamp": String(timestamp),
      "x-spooled-signature": sign(timestamp, body, ""),
    };
    expect(verifyWebhookSignature(body, forged, "")).toBe(false);
    expect(verifyWebhookSignature(body, forged, undefined as any)).toBe(false);
  });

  it("says false, and does not throw, for anything malformed", () => {
    const good = signed();
    const signature = good["x-spooled-signature"];
    const cases: object[] = [
      {},
      { ...good, "x-spooled-signature": undefined },
      { ...good, "x-spooled-timestamp": undefined },
      { ...good, "x-spooled-signature": "" },
      { ...good, "x-spooled-signature": signature.slice(7) },
      { ...good, "x-spooled-signature": signature.slice(0, -2) },
      { ...good, "x-spooled-signature": `${signature}00` },
      { ...good, "x-spooled-signature": `sha256=${"é".repeat(64)}` },
      { ...good, "x-spooled-signature": `sha1=${"0".repeat(40)}` },
      signed("abc"),
      signed(""),
      signed("-5"),
      signed("NaN"),
      signed("1e9"),
      signed("9".repeat(400)),
    ];
    for (const headers of cases) {
      expect(verifyWebhookSignature(body, headers as any, secret)).toBe(false);
    }
    expect(verifyWebhookSignature(body, undefined as any, secret)).toBe(false);
    expect(verifyWebhookSignature({} as any, good, secret)).toBe(false);
    for (const tolerance of [Number.NaN, 0, -1]) {
      // No usable tolerance: the default counts.
      const old = signed(now() - 400);
      expect(verifyWebhookSignature(body, old, secret, tolerance)).toBe(false);
      expect(verifyWebhookSignature(body, good, secret, tolerance)).toBe(true);
    }
  });
});
