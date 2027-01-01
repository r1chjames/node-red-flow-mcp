import { describe, expect, it } from "vitest";
import { redactJsonText, redactString } from "../src/sensitive.js";

describe("redactJsonText", () => {
  it.each([
    [
      "nested fields",
      '{"a":{"token":"S3"},"b":[{"apiKey":"S3"}]}',
      '{"a":{"token":"[redacted]"},"b":[{"apiKey":"[redacted]"}]}',
    ],
    ["whole objects under a sensitive name", '{"credentials":{"user":"S3"}}', '{"credentials":"[redacted]"}'],
    ["text cut off after a value", '{"password":"S3","note":"kee', '{"password":"[redacted]","note":"kee'],
    [
      "text cut off inside a value",
      '{"note":"keep","password": "S3',
      '{"note":"keep","password": "[redacted]"',
    ],
    ["escaped quotes in cut-off text", '{"password":"S3\\"S3","n":1', '{"password":"[redacted]","n":1'],
    ["numbers in cut-off text", '{"token":333,"n":1', '{"token":"[redacted]","n":1'],
    ["plain text with a URL", "see https://u:S3@h/x?token=S3", "see https://[redacted]@h/x?token=[redacted]"],
  ])("redacts %s", (_name, text, expected) => {
    expect(redactJsonText(text)).toBe(expected);
    expect(redactJsonText(text)).not.toContain("S3");
  });
});

describe("redactString", () => {
  it("stays fast on long unbroken text", () => {
    const text = "x".repeat(200_000);
    const started = performance.now();
    expect(redactString(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});
