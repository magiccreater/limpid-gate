import { describe, expect, it } from "vitest";
import { defaultPolicy, policyVersion } from "./policy";

describe("policy version (T-007)", () => {
  it("test_ac_005: any change to the policy gives a new version (adversarial test 10)", () => {
    const base = defaultPolicy({ LIMPID_TRUSTED_CHECKS: "15368:verify" });
    const stricter = defaultPolicy({ LIMPID_TRUSTED_CHECKS: "15368:verify,15368:lint" });
    expect(policyVersion(base)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(policyVersion(stricter)).not.toBe(policyVersion(base));
    expect(policyVersion({ ...base, humanSignoff: true })).not.toBe(policyVersion(base));
    expect(policyVersion({ ...base, minModelFamilies: 2 })).not.toBe(policyVersion(base));
  });

  it("order and duplicates of the same checks don't change the version", () => {
    const a = defaultPolicy({ LIMPID_TRUSTED_CHECKS: "15368:verify,15368:lint" });
    const b = defaultPolicy({ LIMPID_TRUSTED_CHECKS: "15368:lint, 15368:verify,15368:lint" });
    expect(policyVersion(a)).toBe(policyVersion(b));
  });

  it("the default policy requires the trusted checks and keeps the other rules off", () => {
    expect(defaultPolicy({ LIMPID_TRUSTED_CHECKS: "15368:verify" })).toEqual({
      requiredCiChecks: [{ appId: 15368, name: "verify" }],
      secretScan: "off",
      patternScan: "off",
      minModelFamilies: 0,
      humanSignoff: false,
    });
  });
});
