import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Verify GitHub's X-Hub-Signature-256 header against the raw request body.
 * Returns false for a missing, malformed or wrong signature. Never throws.
 */
export function verifyWebhookSignature(
  secret: string,
  rawBody: string,
  signatureHeader: string | null,
): boolean {
  if (!secret || !signatureHeader?.startsWith("sha256=")) return false;
  const expected = Buffer.from(
    "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex"),
    "utf8",
  );
  const received = Buffer.from(signatureHeader, "utf8");
  return expected.length === received.length && timingSafeEqual(expected, received);
}
