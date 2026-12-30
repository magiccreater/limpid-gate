/**
 * Record the deterministic scan as evidence (T-008): secret findings become a
 * `secret_scan` attempt, weak-crypto findings (T-027) a `pattern_scan` attempt from
 * WEAK_CRYPTO_SOURCE, quantum-vulnerable ones one from QUANTUM_CRYPTO_SOURCE, everything else a `pattern_scan` attempt. The scanner
 * redacts secret values, so findings are safe to store. A risky pattern counts as
 * a blocking finding here, and `GatePolicy.patternScan` decides whether it blocks
 * or only warns, as for the crypto scans; a lockfile change is only a note. A blocking secret
 * fails the gate on its own, whatever any model reviewer says (plan rule 7).
 */
import { QUANTUM_CRYPTO_SOURCE, WEAK_CRYPTO_SOURCE, type ScanFinding } from "../contracts";
import type { GateLedger } from "../ledger/store";
import { scanDiff, SCANNER_VERSION } from "../scanner";

export const SCANNER_SOURCE = "limpid-scanner";

export interface ScanEvidenceResult {
  secret: { evidenceId: number; blockingCount: number; findings: ScanFinding[] };
  pattern: { evidenceId: number; blockingCount: number; findings: ScanFinding[] };
  weakCrypto: { evidenceId: number; blockingCount: number; findings: ScanFinding[] };
  quantumCrypto: { evidenceId: number; blockingCount: number; findings: ScanFinding[] };
}

export async function recordScanEvidence(ledger: GateLedger, revisionId: number, diff: string, guard: () => void = () => {}): Promise<ScanEvidenceResult> {
  const scan = scanDiff(diff);
  const secrets = scan.findings.filter((f) => f.category === "secret");
  const weakCrypto = scan.findings.filter((f) => f.category === "weak_crypto");
  const quantumCrypto = scan.findings.filter((f) => f.category === "quantum_crypto");
  const patterns = scan.findings
    .filter((f) => !["secret", "weak_crypto", "quantum_crypto"].includes(f.category))
    .map((f) => ({ ...f, blocking: f.category !== "lockfile_change" }));
  const record = async (kind: "secret_scan" | "pattern_scan", findings: ScanFinding[], source = SCANNER_SOURCE) => {
    const blockingCount = findings.filter((f) => f.blocking).length;
    guard();
    const { evidenceId } = await ledger.startAttempt(revisionId, kind, source);
    guard();
    await ledger.finishAttempt(evidenceId, {
      status: blockingCount > 0 ? "fail" : "pass",
      blockingCount,
      findings: findings.map((f) => ({ ...f, scannerVersion: SCANNER_VERSION })),
    });
    return { evidenceId, blockingCount, findings };
  };
  return {
    secret: await record("secret_scan", secrets),
    pattern: await record("pattern_scan", patterns),
    weakCrypto: await record("pattern_scan", weakCrypto, WEAK_CRYPTO_SOURCE),
    quantumCrypto: await record("pattern_scan", quantumCrypto, QUANTUM_CRYPTO_SOURCE),
  };
}
