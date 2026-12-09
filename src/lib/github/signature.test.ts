import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { verifyWebhookSignature } from "./signature";

const sign = (secret: string, body: string) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

describe("verifyWebhookSignature", () => {
  it("accepts the right signature", () => {
    expect(verifyWebhookSignature("s3cret", '{"a":1}', sign("s3cret", '{"a":1}'))).toBe(true);
  });
  it("rejects a wrong secret, a changed body, and missing or malformed headers", () => {
    expect(verifyWebhookSignature("s3cret", '{"a":1}', sign("other", '{"a":1}'))).toBe(false);
    expect(verifyWebhookSignature("s3cret", '{"a":2}', sign("s3cret", '{"a":1}'))).toBe(false);
    expect(verifyWebhookSignature("s3cret", "{}", null)).toBe(false);
    expect(verifyWebhookSignature("s3cret", "{}", "sha1=abc")).toBe(false);
    expect(verifyWebhookSignature("", "{}", sign("", "{}"))).toBe(false);
  });
});
