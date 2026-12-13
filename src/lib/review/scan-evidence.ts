/**
 * Record the deterministic scan as evidence (T-008): secret findings become a
 * `secret_scan` attempt, everything else a `pattern_scan` attempt. The scanner
 * redacts secret values, so findings are safe to store. A blocking secret
 * fails the gate on its own, whatever any model reviewer says (plan rule 7).
 */
import type { ScanFinding } from "../contracts";
import type { GateLedger } from "../ledger/store";
import { scanDiff, SCANNER_VERSION } from "../scanner";

export const SCANNER_SOURCE = "limpid-scanner";

export interface ScanEvidenceResult {
  secret: { evidenceId: number; blockingCount: number; findings: ScanFinding[] };
  pattern: { evidenceId: number; blockingCount: number; findings: ScanFinding[] };
}

export async function recordScanEvidence(ledger: GateLedger, revisionId: number, diff: string, guard: () => void = () => {}): Promise<ScanEvidenceResult> {
  const scan = scanDiff(diff);
  const secrets = scan.findings.filter((f) => f.category === "secret");
  const patterns = scan.findings.filter((f) => f.category !== "secret");
  const record = async (kind: "secret_scan" | "pattern_scan", findings: ScanFinding[]) => {
    const blockingCount = findings.filter((f) => f.blocking).length;
    guard();
    const { evidenceId } = await ledger.startAttempt(revisionId, kind, SCANNER_SOURCE);
    guard();
    await ledger.finishAttempt(evidenceId, {
      status: blockingCount > 0 ? "fail" : "pass",
      blockingCount,
      findings: findings.map((f) => ({ ...f, scannerVersion: SCANNER_VERSION })),
    });
    return { evidenceId, blockingCount, findings };
  };
  return { secret: await record("secret_scan", secrets), pattern: await record("pattern_scan", patterns) };
}
