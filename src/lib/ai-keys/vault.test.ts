import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { MemoryLedgerStore } from "../ledger/store";
import { openKeys, parseMasterKey, parseOperatorInstallations, sealKey, unsealKey } from "./vault";

const master = randomBytes(32);
const repo = { githubInstallationId: 12, githubRepoId: 345 };
const KEY = ["own", "groq", "key", "0123456789"].join("-");

describe("sealing AI keys (T-029)", () => {
  it("AC-294: a sealed key opens only for its own installation, repository and service, with its own master key", () => {
    const sealed = sealKey(master, repo, "Groq", KEY);
    expect(sealed).toMatch(/^v1:/);
    expect(unsealKey(master, repo, "Groq", sealed)).toBe(KEY);
    expect(unsealKey(master, { ...repo, githubInstallationId: 13 }, "Groq", sealed)).toBeNull();
    expect(unsealKey(master, { ...repo, githubRepoId: 346 }, "Groq", sealed)).toBeNull();
    // The same digits, split differently.
    expect(unsealKey(master, { githubInstallationId: 123, githubRepoId: 45 }, "Groq", sealed)).toBeNull();
    expect(unsealKey(master, repo, "OpenRouter", sealed)).toBeNull();
    expect(unsealKey(randomBytes(32), repo, "Groq", sealed)).toBeNull();
  });

  it("AC-294: any changed, cut or unknown value doesn't open, and doesn't throw", () => {
    const sealed = sealKey(master, repo, "Groq", KEY);
    const raw = Buffer.from(sealed.slice(3), "base64");
    for (let i = 0; i < raw.length; i++) {
      const bad = Buffer.from(raw);
      bad[i] ^= 1;
      expect(unsealKey(master, repo, "Groq", `v1:${bad.toString("base64")}`)).toBeNull();
    }
    for (const bad of ["", "v1:", KEY, sealed.slice(3), `v2:${sealed.slice(3)}`, sealed.slice(0, 30), `v1:${raw.subarray(0, -1).toString("base64")}`]) expect(unsealKey(master, repo, "Groq", bad)).toBeNull();
  });

  it("the same key never seals to the same value, and the value doesn't contain it", () => {
    const sealed = Array.from({ length: 50 }, () => sealKey(master, repo, "Groq", KEY));
    expect(new Set(sealed.map((s) => Buffer.from(s.slice(3), "base64").subarray(0, 12).toString("hex"))).size).toBe(50);
    for (const s of sealed) expect(Buffer.from(s.slice(3), "base64").toString("latin1")).not.toContain(KEY.slice(0, 6));
  });

  it("a master key is exactly 32 bytes of base64, or there is none", () => {
    expect(parseMasterKey(` ${master.toString("base64")}\n`)).toEqual(master);
    for (const bad of [undefined, "", " ", "x", randomBytes(16).toString("base64"), randomBytes(33).toString("base64"), master.toString("hex"), `${master.toString("base64")}!`]) expect(parseMasterKey(bad)).toBeNull();
  });

  it("AC-294: openKeys leaves out what doesn't open, and opens nothing without a master key", async () => {
    const store = new MemoryLedgerStore();
    const other = { ...repo, githubRepoId: 999 };
    await store.saveAiKey(other, "Groq", sealKey(master, other, "Groq", KEY));
    await store.saveAiKey(repo, "OpenRouter", sealKey(master, repo, "OpenRouter", KEY));
    await store.saveAiKey(repo, "Groq", (await store.aiKeys(other))[0].sealed); // a row copied from another repository
    expect(await openKeys(store, master, repo)).toEqual({ OpenRouter: KEY });
    expect(await openKeys(store, null, repo)).toEqual({});
  });

  it("AC-293: the operator's installations are positive integers, and unset means nobody", () => {
    for (const none of [undefined, "", "  "]) expect(parseOperatorInstallations(none).size).toBe(0);
    expect([...parseOperatorInstallations(" 12, 34 ")]).toEqual([12, 34]);
    for (const bad of ["0", "-1", "1.5", "acme", "*", "12,", "12,,34", "1e3", "0x10", "12 34", "9".repeat(20)]) expect(() => parseOperatorInstallations(bad)).toThrow(/LIMPID_OPERATOR_INSTALLATIONS/);
  });
});
