/**
 * Failure text coercion: the fail endpoint stores at most 4096 bytes.
 */

import { Buffer } from "node:buffer";
import { describe, it, expect } from "vitest";
import {
  coerceFailureMessage,
  DEFAULT_FAILURE_MESSAGE,
  describeThrown,
  MAX_FAILURE_MESSAGE_BYTES,
} from "../../src/utils/failure.js";

describe("coerceFailureMessage", () => {
  it("replaces empty text with 'Job failed'", () => {
    expect(coerceFailureMessage("")).toBe(DEFAULT_FAILURE_MESSAGE);
    expect(DEFAULT_FAILURE_MESSAGE).toBe("Job failed");
  });

  it("replaces null/undefined with 'Job failed'", () => {
    expect(coerceFailureMessage(undefined)).toBe("Job failed");
    expect(coerceFailureMessage(null)).toBe("Job failed");
  });

  it("passes ordinary text through unchanged", () => {
    expect(coerceFailureMessage("boom")).toBe("boom");
    const exact = "x".repeat(MAX_FAILURE_MESSAGE_BYTES);
    expect(coerceFailureMessage(exact)).toBe(exact);
  });

  it("cuts longer text to 4096 bytes and says so", () => {
    const out = coerceFailureMessage("x".repeat(5000));
    expect(out).toHaveLength(MAX_FAILURE_MESSAGE_BYTES);
    expect(out).toMatch(/^x+\.\.\. \[truncated\]$/);
  });

  it.each(["é", "語", "😀"])("counts bytes and never splits %s", (char) => {
    const size = Buffer.byteLength(char);
    const within = char.repeat(Math.floor(MAX_FAILURE_MESSAGE_BYTES / size));
    expect(coerceFailureMessage(within)).toBe(within);

    const out = coerceFailureMessage(within + char);
    const bytes = Buffer.byteLength(out);
    expect(bytes).toBeLessThanOrEqual(MAX_FAILURE_MESSAGE_BYTES);
    expect(bytes).toBeGreaterThan(MAX_FAILURE_MESSAGE_BYTES - 4);
    expect(out.replace("... [truncated]", "").replaceAll(char, "")).toBe("");
  });

  it("stringifies non-string input", () => {
    expect(coerceFailureMessage(42)).toBe("42");
  });
});

describe("describeThrown", () => {
  it.each([
    [new Error("boom"), "boom"],
    [new Error(""), "Job failed"],
    ["just text", "just text"],
    [{ code: 1 }, "[object Object]"],
    [Symbol("s"), "Symbol(s)"],
    [undefined, "undefined"],
    [Object.create(null), "The handler threw a value that cannot be shown"],
  ])("never throws (%#)", (thrown, text) => {
    expect(describeThrown(thrown)).toContain(text);
  });
});
