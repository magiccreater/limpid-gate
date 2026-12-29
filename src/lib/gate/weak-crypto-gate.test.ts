import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WEAK_CRYPTO_SOURCE, type Evidence, type GatePolicy } from "../contracts";
import { MemoryLedgerStore } from "../ledger/store";
import { recordScanEvidence } from "../review/scan-evidence";
import { revisionPolicy } from "./authorship";
import { evaluateGate } from "./evaluate";
import { canonicalPolicyJson, needsReview, policyFromConfig, policyFromTrusted, policyVersion } from "./policy";
import type { PullSnapshot } from "./reconcile";
import { parseRepoPolicy } from "./repo-policy";

const CI_APP = 15368;
const trusted = [{ appId: CI_APP, name: "verify" }];
const fixture = (name: string) => readFileSync(join(__dirname, "..", "review", "fixtures", name), "utf8");
const policy = (over: Partial<GatePolicy> = {}): GatePolicy => ({
  requiredCiChecks: trusted,
  secretScan: "off",
  patternScan: "off",
  minModelFamilies: 0,
  humanSignoff: false,
  ...over,
});
const ci: Evidence = { kind: "ci_check", source: "verify", producerAppId: CI_APP, attemptNum: 1, status: "pass", blockingCount: 0, modelFamily: null, counts: true };
const stream = (source: string, blockingCount: number, status: Evidence["status"] = blockingCount > 0 ? "fail" : "pass"): Evidence => ({
  kind: "pattern_scan", source, producerAppId: null, attemptNum: 1, status, blockingCount, modelFamily: null, counts: true,
});
const crypto = (blockingCount: number, status?: Evidence["status"]) => stream(WEAK_CRYPTO_SOURCE, blockingCount, status);
const pull = (file: string | null): PullSnapshot => ({
  number: 1, state: "open", headSha: "a".repeat(40), isFork: false, baseSha: "b".repeat(40), baseRepoId: 99, repoPolicy: parseRepoPolicy(file),
});

/** Scan a diff into a fresh ledger and return the evidence the gate would judge. */
async function scanned(diff: string): Promise<Evidence[]> {
  const store = new MemoryLedgerStore();
  const { revisionId } = await store.syncRevision({
    githubInstallationId: 1, accountLogin: "acme", githubRepoId: 2, fullName: "acme/demo", prNumber: 1,
    headSha: "a".repeat(40), baseSha: "b".repeat(40), policyVersion: `sha256:${"0".repeat(64)}`,
  });
  await recordScanEvidence(store, revisionId, diff);
  const { evidence } = await store.snapshot(revisionId);
  return [ci, ...evidence.map((e) => ({ kind: e.kind, source: e.source, producerAppId: null, attemptNum: e.attemptNum, status: e.status, blockingCount: e.blockingCount, modelFamily: null, counts: true }))];
}

/** An added-lines diff for one TypeScript file. */
const adds = (...lines: string[]) =>
  ["diff --git a/src/a.ts b/src/a.ts", "--- a/src/a.ts", "+++ b/src/a.ts", `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n");
const RS256 = `jwt.verify(token, publicKey, { algorithms: ["RS256"] });`;
const ES256 = `jwt.sign(claims, privateKey, { algorithm: "ES256" });`;

describe("weak-crypto gate rule (T-027)", () => {
  it("AC-014: by default RSA and elliptic-curve lines warn, and MD5 on the same diff still blocks", async () => {
    const { weakCrypto, quantumCrypto } = policyFromConfig(trusted, 2);
    expect({ weakCrypto, quantumCrypto }).toEqual({ weakCrypto: "block", quantumCrypto: "warn" });
    const p = policy({ weakCrypto, quantumCrypto });
    expect(evaluateGate({ policy: p, evidence: await scanned(adds(RS256, ES256)), signedOff: false })).toEqual({
      decision: "pass",
      reasons: ["All required evidence passed for this revision.", "Quantum-vulnerable crypto scan reported 2 findings (warning only)."],
    });
    const both = evaluateGate({ policy: p, evidence: await scanned(adds(RS256, `createHash("md5");`)), signedOff: false });
    expect(both.decision).toBe("fail");
    expect(both.reasons[0]).toBe("Weak-crypto scan failed (attempt 1).");
  });

  it("AC-015: scans.quantum_crypto: block makes RSA and elliptic-curve lines fail, and a missing scan waits", async () => {
    const strict = revisionPolicy({ ...policyFromTrusted(trusted), quantumCrypto: "warn" }, pull("version: 1\nscans: {quantum_crypto: block}\n"));
    expect(strict.quantumCrypto).toBe("block");
    expect(evaluateGate({ policy: policy({ quantumCrypto: "block" }), evidence: await scanned(adds(RS256)), signedOff: false })).toMatchObject({
      decision: "fail",
      reasons: ["Quantum-vulnerable crypto scan failed (attempt 1)."],
    });
    // The weak-crypto stream alone never satisfies it.
    expect(evaluateGate({ policy: policy({ quantumCrypto: "block" }), evidence: [ci, crypto(0)], signedOff: false })).toEqual({
      decision: "pending",
      reasons: ["The quantum-vulnerable crypto scan hasn't run on this revision yet."],
    });
  });

  it("AC-015: a file can't lower quantum_crypto, a bad value is invalid, and the setting is part of the policy version", () => {
    const blocking: GatePolicy = { ...policyFromConfig(trusted, 2), quantumCrypto: "block" };
    expect(revisionPolicy(blocking, pull("version: 1\nscans: {quantum_crypto: warn}\n")).quantumCrypto).toBe("block");
    expect(revisionPolicy(policyFromTrusted(trusted), pull(null)).quantumCrypto).toBeUndefined();
    expect(parseRepoPolicy("version: 1\nscans: {quantum_crypto: off}\n")).toEqual({ kind: "invalid", error: "scans.quantum_crypto must be warn or block" });
    const versions = (["off", "warn", "block"] as const).map((quantumCrypto) => policyVersion(policy({ quantumCrypto })));
    expect(new Set(versions).size).toBe(3);
    expect(versions[0]).toBe(policyVersion(policy()));
    expect(needsReview(policy({ quantumCrypto: "warn" }))).toBe(true);
  });

  it("AC-006: the server turns it on as block wherever it runs the scans, and CI-only policies keep their version", () => {
    expect(policyFromConfig(trusted, 2).weakCrypto).toBe("block");
    expect(policyFromConfig(trusted, 0).weakCrypto).toBeUndefined();
    expect(policyVersion(policyFromTrusted(trusted))).toBe(policyVersion({ ...policyFromTrusted(trusted), weakCrypto: "off" }));
    expect(canonicalPolicyJson(policyFromConfig(trusted, 2))).toContain(`"weakCrypto":"block"`);
    expect(policyVersion(policy({ weakCrypto: "warn" }))).not.toBe(policyVersion(policy({ weakCrypto: "block" })));
    expect(needsReview(policy({ weakCrypto: "warn" }))).toBe(true);
  });

  it("AC-007: under block, a weak-crypto finding fails the gate with a reason that names the scan", async () => {
    const result = evaluateGate({ policy: policy({ weakCrypto: "block" }), evidence: await scanned(fixture("demo-weak-crypto.diff")), signedOff: false });
    expect(result.decision).toBe("fail");
    expect(result.reasons).toEqual(["Weak-crypto scan failed (attempt 1)."]);
  });

  it("AC-007: the fixed diff passes, and a missing weak-crypto scan keeps the gate pending", async () => {
    expect(evaluateGate({ policy: policy({ weakCrypto: "block" }), evidence: await scanned(fixture("demo-weak-crypto-fixed.diff")), signedOff: false }).decision).toBe("pass");
    expect(evaluateGate({ policy: policy({ weakCrypto: "block" }), evidence: [ci, stream("limpid-scanner", 0)], signedOff: false })).toEqual({
      decision: "pending",
      reasons: ["The weak-crypto scan hasn't run on this revision yet."],
    });
    expect(evaluateGate({ policy: policy({ weakCrypto: "block" }), evidence: [ci, crypto(0, "running")], signedOff: false }).decision).toBe("pending");
    expect(evaluateGate({ policy: policy({ weakCrypto: "block" }), evidence: [ci, crypto(1, "error")], signedOff: false }).decision).toBe("fail");
  });

  it("AC-008: under warn, findings are shown and never block", () => {
    const result = evaluateGate({ policy: policy({ weakCrypto: "warn" }), evidence: [ci, crypto(3)], signedOff: false });
    expect(result).toEqual({
      decision: "pass",
      reasons: ["All required evidence passed for this revision.", "Weak-crypto scan reported 3 findings (warning only)."],
    });
    expect(evaluateGate({ policy: policy(), evidence: [ci, crypto(3)], signedOff: false }).decision).toBe("pass"); // off
  });

  it("AC-009: the weak-crypto stream and the risky-pattern stream are judged by their own settings", () => {
    // Risky patterns blocking doesn't make a weak-crypto warning block, and vice versa.
    expect(evaluateGate({ policy: policy({ patternScan: "block", weakCrypto: "warn" }), evidence: [ci, stream("limpid-scanner", 0), crypto(2)], signedOff: false }).decision).toBe("pass");
    expect(evaluateGate({ policy: policy({ patternScan: "warn", weakCrypto: "block" }), evidence: [ci, stream("limpid-scanner", 2), crypto(0)], signedOff: false }).decision).toBe("pass");
    // A pattern scan alone never satisfies a required weak-crypto scan.
    expect(evaluateGate({ policy: policy({ patternScan: "block", weakCrypto: "block" }), evidence: [ci, stream("limpid-scanner", 0)], signedOff: false }).decision).toBe("pending");
  });

  it("AC-011: .limpid.yml can set scans.weak_crypto to warn or block, and nothing else", () => {
    expect(parseRepoPolicy("version: 1\nscans:\n  weak_crypto: block\n")).toEqual({ kind: "ok", policy: { weakCrypto: "block" } });
    expect(parseRepoPolicy("version: 1\nscans: {risky_patterns: warn, weak_crypto: warn}\n")).toEqual({ kind: "ok", policy: { riskyPatterns: "warn", weakCrypto: "warn" } });
    for (const bad of ["off", "true", "Block"]) {
      expect(parseRepoPolicy(`version: 1\nscans:\n  weak_crypto: ${bad}\n`)).toEqual({ kind: "invalid", error: "scans.weak_crypto must be warn or block" });
    }
  });

  it("AC-012: a policy file can raise the weak-crypto setting but never lower it, and changing it starts a new revision", () => {
    const server = policyFromConfig(trusted, 2);
    expect(revisionPolicy(server, pull("version: 1\nscans: {weak_crypto: warn}\n")).weakCrypto).toBe("block");
    expect(revisionPolicy(server, pull(null)).weakCrypto).toBe("block");
    const ciOnly = policyFromTrusted(trusted);
    expect(revisionPolicy(ciOnly, pull(null)).weakCrypto).toBeUndefined();
    expect(revisionPolicy(ciOnly, pull("version: 1\nscans: {weak_crypto: warn}\n")).weakCrypto).toBe("warn");
    expect(revisionPolicy({ ...ciOnly, weakCrypto: "warn" }, pull("version: 1\nscans: {weak_crypto: block}\n")).weakCrypto).toBe("block");
    const versions = [null, "version: 1\nscans: {weak_crypto: warn}\n", "version: 1\nscans: {weak_crypto: block}\n"].map((f) => policyVersion(revisionPolicy(ciOnly, pull(f))));
    expect(new Set(versions).size).toBe(3);
  });
});
