---
id: T-027
type: feature
title: Weak-crypto gate rule (RSA, elliptic-curve and Diffie-Hellman, MD5, SHA-1, hard-coded keys)
risk: medium
status: in-review
---

# T-027 · Weak-crypto gate rule

## Why
Chintan asked (2026-12-29, Jira LAW-25) for a quantum-readiness check before the Jan 9 feature freeze: block a pull request that adds RSA or elliptic-curve key exchange, MD5, SHA-1 or a hard-coded key, until it's fixed. On 2026-12-30 Chintan decided RSA and elliptic-curve findings only warn by default, because ordinary code (an RS256 login token, an Ed25519 key) still needs them. It is pattern-based, so it works while AWS refuses this account's Bedrock calls (since 2026-12-19), and no other code-review gate in docs/notes/competitors.md enforces it at merge time.

## What
- FR-001: The scanner flags added lines that use RSA, elliptic-curve or Diffie-Hellman key exchange or signatures (`crypto/rsa`, `crypto/ecc`), MD5 (`crypto/md5`), SHA-1 (`crypto/sha1`), or a literal key passed to a cipher, MAC or token API or assigned to a key-named variable (`crypto/hard-coded-key`). Each finding gives the reason and a replacement (ML-KEM-768 or hybrid X25519+ML-KEM-768, ML-DSA, SHA-256, a secret store).
- FR-002: MD5, SHA-1 and hard-coded-key findings become their own evidence stream, kind `pattern_scan`, source `limpid-crypto`; RSA and elliptic-curve findings another, source `limpid-quantum`. No migration: the ledger already accepts any source.
- FR-003: `GatePolicy.weakCrypto` (block, warn, off; absent means off) judges the first stream and `GatePolicy.quantumCrypto` the second. Wherever the server runs the secret scan (`policyFromConfig` with reviewers), it sets weakCrypto to block and quantumCrypto to warn.
- FR-004: `.limpid.yml` accepts `scans.weak_crypto: warn | block` and `scans.quantum_crypto: warn | block`. As for every other scan, the file can only raise the server's setting.

## Acceptance criteria
- AC-001 (FR-001): Given an added line using one of the listed APIs in TypeScript, Python, Java, Go, C#, Ruby, PHP, shell or JOSE config, then the matching rule is reported with blocking true and a replacement in its message.
- AC-002 (FR-001): Given removed lines, whole-line comments, prose files (.md, .txt, ...), lockfiles, SHA-256, HMAC-SHA1, `usedforsecurity=False`, a line whose code pairs X25519 with ML-KEM, or a key read from the environment, then no weak-crypto finding is reported.
- AC-003 (FR-001): Given a key the secret rules already reported on the same line, then it isn't reported again; key values are redacted to 4 characters.
- AC-004 (FR-001): Given one line that uses two weak algorithms, then each rule is reported once.
- AC-005 (FR-001): Given a 9,000-character line or adversarial repetition, then the scan returns in under 200 ms.
- AC-006 (FR-003): Given reviewers are configured, then the server policy has weakCrypto block; CI-only policies keep their version.
- AC-007 (FR-002, FR-003): Given weakCrypto block, then a weak-crypto finding fails the gate, the fixed diff passes, and a missing, running or errored weak-crypto scan keeps the gate pending or failed.
- AC-008 (FR-003): Given weakCrypto warn, then findings are a note and the gate can pass; off ignores the stream.
- AC-009 (FR-003): The weak-crypto stream and the risky-pattern stream are judged only by their own setting.
- AC-010 (FR-001): The demo diff `demo-weak-crypto.diff` is caught on lines 5, 8, 12 and 17, and its fixed version is clean.
- AC-011 (FR-004): `scans.weak_crypto` accepts warn and block; anything else makes the file invalid.
- AC-012 (FR-004): A file can raise warn to block but never lower block; each setting is its own policy version.
- AC-013 (FR-001): Given a trailing comment such as `// mlkem` or `# usedforsecurity=False`, or the text outside a hashlib call, then the ECC, MD5 and SHA-1 rules still report: the exemptions read only the line's code.

- AC-014 (FR-003): Given the server's default policy, then RSA and elliptic-curve findings are a note that names the scan and the gate can pass, while MD5, SHA-1 and hard-coded keys still fail it.
- AC-015 (FR-004): Given `scans.quantum_crypto: block`, then RSA and elliptic-curve findings fail the gate, and a missing scan keeps it pending; `warn` can't lower a server that blocks. The setting is part of the policy version.

## Out of scope
- The full crypto inventory (certificates, network traffic, a migration plan): planned separately, after the hackathon.
- An inline ignore marker: the pull request being judged could add one. A path allowlist on the base branch is a possible follow-up.
- Listing each finding in the GitHub check summary: the summary gives the counts, as for the other scans; the findings are in the ledger and on the dashboard.

## Rollout
No migration. Deploying changes the server policy version, so each open pull request gets a new revision at its next push or recovery run, and is scanned again.
