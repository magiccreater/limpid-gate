import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { scanDiff, SCANNER_VERSION } from "./index";
import { scanWeakCrypto } from "./weak-crypto";

/** A one-file diff that adds `lines` to `path`. */
function added(path: string, ...lines: string[]): string {
  return [`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, `@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n");
}
const rules = (path: string, line: string) => scanWeakCrypto(path, 1, line, false).map((f) => f.ruleId);
const fixture = (name: string) => readFileSync(join(__dirname, "..", "review", "fixtures", name), "utf8");

describe("weak-crypto rules (T-027)", () => {
  it.each([
    // RSA
    ["src/a.ts", `generateKeyPairSync("rsa", { modulusLength: 2048 })`, "crypto/rsa"],
    ["src/a.ts", "const out = crypto.publicEncrypt(pub, data);", "crypto/rsa"],
    ["app.py", "key = rsa.generate_private_key(public_exponent=65537, key_size=2048)", "crypto/rsa"],
    ["app.py", "key = RSA.generate(2048)", "crypto/rsa"],
    ["A.java", `Cipher c = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding");`, "crypto/rsa"],
    ["A.java", `Signature s = Signature.getInstance("SHA256withRSA");`, "crypto/rsa"],
    ["main.go", "priv, err := rsa.GenerateKey(rand.Reader, 2048)", "crypto/rsa"],
    ["setup.sh", "openssl genrsa -out key.pem 2048", "crypto/rsa"],
    ["auth.ts", `jwt.verify(token, publicKey, { algorithms: ["RS256"] })`, "crypto/rsa"],
    ["web.ts", `subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048 }, true, ["encrypt"])`, "crypto/rsa"],
    ["Svc.cs", "using var rsa = RSA.Create(2048);", "crypto/rsa"],
    // Elliptic curve and Diffie-Hellman
    ["src/a.ts", "const ecdh = crypto.createECDH('prime256v1');", "crypto/ecc"],
    ["src/a.ts", "const dh = crypto.createDiffieHellman(2048);", "crypto/ecc"],
    ["src/a.ts", `generateKeyPairSync("x25519")`, "crypto/ecc"],
    ["app.py", "key = ec.generate_private_key(ec.SECP256R1())", "crypto/ecc"],
    ["app.py", "key = X25519PrivateKey.generate()", "crypto/ecc"],
    ["A.java", `KeyAgreement ka = KeyAgreement.getInstance("ECDH");`, "crypto/ecc"],
    ["A.java", `Signature s = Signature.getInstance("SHA256withECDSA");`, "crypto/ecc"],
    ["main.go", "priv, err := ecdh.P256().GenerateKey(rand.Reader)", "crypto/ecc"],
    ["main.go", "sig, err := ecdsa.SignASN1(rand.Reader, priv, digest)", "crypto/ecc"],
    ["auth.ts", `jwt.sign(claims, privateKey, { algorithm: "ES256" })`, "crypto/ecc"],
    ["deploy.sh", "ssh-keygen -q -t ed25519 -f deploy_key", "crypto/ecc"],
    // MD5
    ["src/a.ts", `createHash("md5").update(body).digest("hex")`, "crypto/md5"],
    ["app.py", "digest = hashlib.md5(data).hexdigest()", "crypto/md5"],
    ["A.java", `MessageDigest md = MessageDigest.getInstance("MD5");`, "crypto/md5"],
    ["main.go", "sum := md5.Sum(data)", "crypto/md5"],
    ["lib.rb", "Digest::MD5.hexdigest(body)", "crypto/md5"],
    ["index.php", "$h = md5($password);", "crypto/md5"],
    // SHA-1
    ["src/a.ts", `createHash('sha1').update(body).digest('hex')`, "crypto/sha1"],
    ["app.py", "digest = hashlib.sha1(data).hexdigest()", "crypto/sha1"],
    ["A.java", `MessageDigest md = MessageDigest.getInstance("SHA-1");`, "crypto/sha1"],
    ["main.go", "h := sha1.New()", "crypto/sha1"],
    ["web.ts", `await crypto.subtle.digest("SHA-1", data)`, "crypto/sha1"],
    ["index.php", "$h = sha1($token);", "crypto/sha1"],
    // Hard-coded keys
    ["src/a.ts", `createCipheriv("aes-256-gcm", "k7Pq2vX9mR4tW8zL1nB6cJ3hF5dG0sYa", iv)`, "crypto/hard-coded-key"],
    ["app.py", `cipher = AES.new(b"0123456789abcdef", AES.MODE_GCM)`, "crypto/hard-coded-key"],
    ["A.java", `SecretKeySpec k = new SecretKeySpec("0123456789abcdef".getBytes(), "AES");`, "crypto/hard-coded-key"],
    ["auth.ts", `const token = jwt.sign(claims, "s3cr3t-signing-value-123");`, "crypto/hard-coded-key"],
    ["config.ts", `export const encryptionKey = "Zm9vYmFyYmF6cXV4cXV1eHh5eg==";`, "crypto/hard-coded-key"],
    ["auth.ts", `const token = jwt.sign({ sub: user.id, role: "admin" }, "s3cr3t-signing-value-123");`, "crypto/hard-coded-key"],
    ["config.ts", `const jwtSecret = "test9xK2mP7qR4vW8zL1";`, "crypto/hard-coded-key"],
  ])("AC-001: %s `%s` is flagged as %s", (path, line, ruleId) => {
    expect(rules(path, line)).toContain(ruleId);
  });

  it("AC-001: every finding is marked blocking, names the rule and suggests a replacement", () => {
    const [rsa] = scanWeakCrypto("a.ts", 7, `generateKeyPairSync("rsa", {})`, false);
    expect(rsa).toMatchObject({ category: "quantum_crypto", severity: "high", filePath: "a.ts", line: 7, ruleId: "crypto/rsa", blocking: true });
    expect(rsa.message).toMatch(/ML-KEM-768/);
    expect(scanWeakCrypto("a.ts", 1, "const ecdh = crypto.createECDH('prime256v1');", false)[0].message).toMatch(/X25519\+ML-KEM-768/);
    expect(scanWeakCrypto("a.ts", 1, `createHash("md5")`, false)[0].message).toMatch(/SHA-256/);
    expect(scanWeakCrypto("a.ts", 1, `createHash("sha1")`, false)[0].message).toMatch(/SHA-256/);
    expect(scanWeakCrypto("a.ts", 1, `createCipheriv("aes-256-gcm", "k7Pq2vX9mR4tW8zL1nB6cJ3hF5dG0sYa", iv)`, false)[0].message).toMatch(/secret store or environment variable/);
  });

  it.each([
    ["src/a.ts", "// We used to call createHash('md5') here."],
    ["src/a.ts", " * generateKeyPairSync('rsa') is not allowed."],
    ["app.py", "# hashlib.sha1(data) was replaced"],
    ["docs/crypto.md", "Never call `createHash(\"md5\")` or `generateKeyPairSync(\"rsa\")`."],
    ["notes.txt", "rsa.generate_private_key(...) is banned"],
    ["src/a.ts", `createHash("sha256").update(body).digest("hex")`],
    ["src/a.ts", `createHmac("sha1", secret).update(body).digest("hex")`],
    ["app.py", "mac = hmac.new(key, msg, hashlib.sha1)"],
    ["app.py", "etag = hashlib.md5(body, usedforsecurity=False).hexdigest()"],
    ["kex.ts", `const classical = generateKeyPairSync("x25519"); const pq = mlkem768.keygen();`],
    ["src/a.ts", "const label = 'rsa'; const name = 'RSA team';"],
    ["src/a.ts", "function md5(s: string) { return s; } const x = md5(input);"],
    ["src/a.ts", "const key = process.env.ENCRYPTION_KEY;"],
    ["src/a.ts", `const encryptionKey = "\${ENCRYPTION_KEY_FROM_VAULT}";`],
    ["src/a.ts", `createCipheriv("aes-256-gcm", key, iv)`],
  ])("AC-002: %s `%s` is not flagged", (path, line) => {
    expect(rules(path, line)).toEqual([]);
  });

  it.each([
    ["auth.ts", `createHash("md5").update(pw); // usedforsecurity=False`, "crypto/md5"],
    ["auth.py", `digest = hashlib.md5(pw).hexdigest()  # usedforsecurity=False`, "crypto/md5"],
    ["auth.ts", `jwt.sign(claims, key, { algorithm: "ES256" }); // mlkem`, "crypto/ecc"],
    ["auth.ts", `jwt.sign(claims, key, { algorithm: "ES256" }); /* hybrid with kyber */`, "crypto/ecc"],
    ["kex.py", `key = X25519PrivateKey.generate()  # ML-KEM later`, "crypto/ecc"],
    ["auth.ts", `const h = createHash("sha1"); const usedforsecurity = false;`, "crypto/sha1"],
  ])("AC-013: a trailing comment or unrelated text can't switch off a rule: %s `%s`", (path, line, ruleId) => {
    expect(rules(path, line)).toContain(ruleId);
  });

  it("AC-013: the exemptions read code only, and quoted // or # stays code", async () => {
    const { codeOnly } = await import("./weak-crypto");
    expect(codeOnly("a.ts", `fetch("https://x.test/#a") // note`)).toBe(`fetch("https://x.test/#a") `);
    expect(codeOnly("a.py", `s = "a # b"  # note`)).toBe(`s = "a # b"  `);
    expect(codeOnly("a.ts", `this.#key = 1; /* c */`)).toBe(`this.#key = 1; `);
    expect(codeOnly("a.ts", `const s = "say \\"hi\\" // not a comment";`)).toBe(`const s = "say \\"hi\\" // not a comment";`);
  });

  it("AC-002: removed lines and lockfiles are never scanned", () => {
    const diff = [
      "diff --git a/src/a.ts b/src/a.ts",
      "--- a/src/a.ts",
      "+++ b/src/a.ts",
      "@@ -1,2 +1,1 @@",
      `-const h = createHash("md5");`,
      `-const k = generateKeyPairSync("rsa", {});`,
      `+const h = createHash("sha256");`,
      "diff --git a/package-lock.json b/package-lock.json",
      "--- a/package-lock.json",
      "+++ b/package-lock.json",
      "@@ -1,0 +1,1 @@",
      `+  "createHash(\\"md5\\")": "1.0.0",`,
    ].join("\n");
    expect(scanDiff(diff).findings.filter((f) => f.ruleId.startsWith("crypto/"))).toEqual([]);
  });

  it("AC-003: a key the secret rules already caught isn't reported twice, and key values are redacted", () => {
    const key = "Zm9vYmFyYmF6cXV4cXV1eHh5eg==";
    const result = scanDiff(added("src/config.ts", `export const api_key = "${key}";`, `export const encryptionKey = "${key}";`));
    expect(result.findings.map((f) => [f.ruleId, f.line])).toEqual([
      ["secret/generic-assignment", 1],
      ["crypto/hard-coded-key", 2],
    ]);
    expect(JSON.stringify(result)).not.toContain(key);
    expect(result.findings[1].message).toContain("Zm9v…");
  });

  it("AC-014: RSA and elliptic-curve findings are quantum_crypto; MD5, SHA-1 and hard-coded keys are weak_crypto", () => {
    const category = (line: string) => scanWeakCrypto("src/a.ts", 1, line, false).map((f) => f.category);
    expect(category(`generateKeyPairSync("rsa", {})`)).toEqual(["quantum_crypto"]);
    expect(category(`jwt.sign(claims, key, { algorithm: "ES256" })`)).toEqual(["quantum_crypto"]);
    expect(category(`createHash("md5")`)).toEqual(["weak_crypto"]);
    expect(category(`createHash("sha1")`)).toEqual(["weak_crypto"]);
    expect(category(`const encryptionKey = "Zm9vYmFyYmF6cXV4cXV1eHh5eg==";`)).toEqual(["weak_crypto"]);
  });

  it("AC-004: one line can raise several rules, each once", () => {
    expect(rules("A.java", `Signature s = Signature.getInstance("SHA1withRSA"); MessageDigest d = MessageDigest.getInstance("SHA-1");`)).toEqual([
      "crypto/rsa",
      "crypto/sha1",
    ]);
  });

  it("AC-005: long and adversarial lines stay linear-time", () => {
    const longLine = `${"getInstance(\"".repeat(600)}${"createHash(".repeat(600)}${"a".repeat(1000)}`;
    const huge = "createHash(\"md5\")".padStart(9000, " ");
    const started = performance.now();
    expect(scanWeakCrypto("a.ts", 1, longLine, false)).toEqual([]);
    expect(scanWeakCrypto("a.ts", 1, huge, false)).toEqual([]); // over the line limit: skipped
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("AC-010: the demo diff is caught line by line and the fixed version is clean", () => {
    const weak = scanDiff(fixture("demo-weak-crypto.diff"));
    expect(weak.scannerVersion).toBe(SCANNER_VERSION);
    expect(weak.findings.filter((f) => f.ruleId.startsWith("crypto/")).map((f) => [f.ruleId, f.filePath, f.line])).toEqual([
      ["crypto/rsa", "src/receipt.ts", 5],
      ["crypto/md5", "src/receipt.ts", 8],
      ["crypto/sha1", "src/receipt.ts", 12],
      ["crypto/hard-coded-key", "src/receipt.ts", 17],
    ]);
    expect(JSON.stringify(weak)).not.toContain("k7Pq2vX9mR4tW8zL1nB6cJ3hF5dG0sYa");
    expect(scanDiff(fixture("demo-weak-crypto-fixed.diff")).findings).toEqual([]);
  });
});
