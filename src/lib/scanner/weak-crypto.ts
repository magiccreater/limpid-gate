/**
 * Weak-crypto rules (T-027): added lines that use cryptography a large quantum computer breaks (RSA,
 * elliptic-curve and Diffie-Hellman key exchange and signatures) or that is already broken (MD5, SHA-1), and
 * keys written into the code. The quantum-vulnerable ones get their own category, `quantum_crypto`, because the
 * gate only warns about them by default; the rest are `weak_crypto` and block.
 *
 * Pattern-based and pure, like the rest of the scanner: no I/O, no clock, and every expression is linear-time
 * (no nested quantifiers), so a long minified line can't stall the scan. To keep false positives low they match
 * real API calls and algorithm names, not the bare words, and they skip whole-line comments, prose files, hybrid
 * post-quantum key exchange (X25519 with ML-KEM) and HMAC-SHA1, which is still sound.
 *
 * There is deliberately no inline "ignore" marker: the pull request being judged could add one.
 */
import type { ScanFinding } from "../contracts";

const MAX_LINE_LENGTH = 8192;

const PROSE_EXTENSIONS = [".md", ".mdx", ".markdown", ".txt", ".rst", ".adoc"];

/** A line that is only a comment, in the comment styles most source files use. */
const COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*|#(?!include|define|if|!|\[)|--|<!--|;;|%|rem\s)/i;

/** Hybrid post-quantum key exchange named in the line's code: classical ECC there is intended. */
const POST_QUANTUM_RE = /\b(?:ml[-_]?kem|mlkem|kyber)/i;

const Q = "[\"'`]"; // any quote

const RSA_RES: RegExp[] = [
  new RegExp(`\\bgenerateKeyPair(?:Sync)?\\s*\\(\\s*${Q}rsa(?:-pss)?${Q}`, "i"), // Node
  /\b(?:publicEncrypt|privateDecrypt)\s*\(/, // Node: RSA only
  /\brsa\.(?:generate_private_key|GenerateKey|GenerateMultiPrimeKey|EncryptPKCS1v15|EncryptOAEP|SignPKCS1v15|SignPSS)\s*\(/, // Python cryptography, Go
  /\bRSA\.(?:generate|import_key|importKey|construct|Create)\s*\(/, // PyCryptodome, .NET
  /\bnew\s+RSACryptoServiceProvider\b/, // .NET
  /\bPKCS1_(?:OAEP|v1_5)\.new\s*\(/, // PyCryptodome
  /\bpki\.rsa\./, // node-forge
  /\bgetInstance\s*\(\s*"(?:RSA|[A-Za-z0-9]{1,20}with(?:RSA|RSAandMGF1))[/"]/, // Java KeyPairGenerator, Cipher, Signature
  /"crypto\/rsa"/, // Go import
  /\bopenssl\s+(?:genrsa|rsautl)\b|-newkey\s+rsa:/, // OpenSSL CLI
  /\bssh-keygen\b.{0,80}-t\s+rsa\b/, // SSH keys
  new RegExp(`${Q}(?:RS|PS)(?:256|384|512)${Q}`), // JWT/JOSE algorithms
  new RegExp(`\\bname\\s*:\\s*${Q}(?:RSA-OAEP|RSASSA-PKCS1-v1_5|RSA-PSS)${Q}`), // WebCrypto
];

const ECC_RES: RegExp[] = [
  new RegExp(`\\bgenerateKeyPair(?:Sync)?\\s*\\(\\s*${Q}(?:ec|ed25519|ed448|x25519|x448|dh)${Q}`, "i"), // Node
  /\bcreate(?:ECDH|DiffieHellman(?:Group)?)\s*\(/, // Node
  /\bec\.(?:generate_private_key|derive_private_key|ECDH|ECDSA)\s*\(/, // Python cryptography
  /\b(?:X25519|X448|Ed25519|Ed448)PrivateKey\.generate\s*\(/, // Python cryptography
  /\b(?:ECC|DSS)\.(?:generate|new)\s*\(/, // PyCryptodome
  /\bgetInstance\s*\(\s*"(?:EC|ECDH|ECDSA|ECMQV|XDH|X25519|X448|EdDSA|Ed25519|Ed448|DH|DiffieHellman|[A-Za-z0-9]{1,20}withECDSA)"/, // Java
  /\becdh\.(?:P256|P384|P521|X25519)\s*\(/, // Go
  /\b(?:ecdsa|ed25519)\.(?:GenerateKey|Sign|SignASN1)\s*\(/, // Go
  /\belliptic\.P(?:224|256|384|521)\s*\(/, // Go
  /"(?:crypto\/(?:ecdh|ecdsa|ed25519|elliptic)|golang\.org\/x\/crypto\/curve25519)"/, // Go imports
  /\bECDiffieHellman(?:Cng)?\.Create\s*\(|\bECDsa(?:Cng)?\.Create\s*\(/, // .NET
  /\bopenssl\s+(?:ecparam|dhparam)\b|-algorithm\s+(?:EC|X25519|X448|ED25519|ED448|DH)\b/i, // OpenSSL CLI
  /\bssh-keygen\b.{0,80}-t\s+(?:ecdsa|ed25519)\b/, // SSH keys
  new RegExp(`${Q}(?:ES256K?|ES384|ES512|EdDSA)${Q}`), // JWT/JOSE algorithms
  new RegExp(`\\bname\\s*:\\s*${Q}(?:ECDH|ECDSA|X25519|Ed25519)${Q}`), // WebCrypto
];

/** `algo` is the hash name as code writes it: "md5" or "sha-?1". */
function hashRes(algo: "md5" | "sha1"): RegExp[] {
  const name = algo === "md5" ? "md5" : "sha-?1";
  const upper = algo === "md5" ? "MD5" : "SHA-?1";
  const go = algo === "md5" ? "md5" : "sha1";
  return [
    new RegExp(`\\bcreateHash\\s*\\(\\s*${Q}${name}${Q}`, "i"), // Node (createHmac is not matched: HMAC-SHA1 is still sound)
    new RegExp(`\\bhashlib\\.${go}\\s*\\(|\\bhashlib\\.new\\s*\\(\\s*${Q}${name}${Q}`, "i"), // Python
    new RegExp(`\\bgetInstance\\s*\\(\\s*"${upper}"`, "i"), // Java MessageDigest
    new RegExp(`\\bDigestUtils\\.${go}(?:Hex)?\\s*\\(`), // Apache Commons
    new RegExp(`\\b${go}\\.(?:New|Sum)\\s*\\(|"crypto/${go}"`), // Go
    new RegExp(`\\bDigest::${go.toUpperCase()}\\b`), // Ruby, Perl
    new RegExp(`\\b${go.toUpperCase()}(?:CryptoServiceProvider|Managed)?\\.(?:Create|HashData)\\s*\\(|\\bnew\\s+${go.toUpperCase()}CryptoServiceProvider\\b`), // .NET
    new RegExp(`\\bCryptoJS\\.${go.toUpperCase()}\\s*\\(`), // crypto-js
    new RegExp(`\\bhash(?:_file)?\\s*\\(\\s*${Q}${go}${Q}`, "i"), // PHP hash()
    new RegExp(`\\b(?:digest\\s*\\(\\s*|hash\\s*:\\s*)${Q}${upper}${Q}`, "i"), // WebCrypto
  ];
}

const MD5_RES = hashRes("md5");
/** Python's own opt-out for non-security uses (a cache key, a file id), as an argument of a hashlib call. */
const NOT_FOR_SECURITY_RE = /\bhashlib\.(?:md5|sha1|new)\s*\([^)#]{0,200}\busedforsecurity\s*=\s*False\b/;

/** Languages whose comments start with `#` (elsewhere `#` can be code: private fields, preprocessor, attributes). */
const HASH_COMMENT_EXTENSIONS = [".py", ".sh", ".bash", ".zsh", ".rb", ".pl", ".r", ".yml", ".yaml", ".toml", ".conf", ".cfg", ".ini", ".ps1", ".php", ".tf"];

/**
 * The line without its trailing comment, so a comment can never switch an exemption on: there is no inline ignore
 * marker. Quotes are tracked (with backslash escapes) so a `//` or `#` inside a string stays. Linear in the line.
 */
export function codeOnly(filePath: string, text: string): string {
  const lower = filePath.toLowerCase();
  const hashComments = HASH_COMMENT_EXTENSIONS.some((ext) => lower.endsWith(ext)) || basenameOf(lower) === "dockerfile";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) return text.slice(0, i);
    else if (c === "#" && hashComments) return text.slice(0, i);
  }
  return text;
}

function basenameOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}
const SHA1_RES = hashRes("sha1");
/** PHP's own functions, matched in PHP files only: elsewhere `md5(` is often a local helper's name. */
const PHP_MD5_RE = /(?<![\w$>:])md5(?:_file)?\s*\(/;
const PHP_SHA1_RE = /(?<![\w$>:])sha1(?:_file)?\s*\(/;

/** A literal key passed straight to a cipher, MAC or token API. Group 1 is the key. */
const KEY_LITERAL_RES: RegExp[] = [
  new RegExp(`\\bcreate(?:Cipheriv|Decipheriv|Hmac)\\s*\\(\\s*${Q}[^"'\`]{1,40}${Q}\\s*,\\s*(?:Buffer\\.from\\s*\\(\\s*)?${Q}([^"'\`]{8,})${Q}`), // Node
  new RegExp(`\\b(?:AES|ChaCha20(?:_Poly1305)?|Fernet|hmac)\\.new\\s*\\(\\s*b?${Q}([^"'\`]{8,})${Q}`), // PyCryptodome, Python hmac
  new RegExp(`\\bFernet\\s*\\(\\s*b?${Q}([^"'\`]{8,})${Q}`), // Python cryptography
  /\bnew\s+SecretKeySpec\s*\(\s*"([^"]{8,})"/, // Java
  new RegExp(`\\bjwt\\.(?:sign|verify)\\s*\\(\\s*(?:[A-Za-z_$][\\w$.]{0,64}|\\{[^{}]{0,200}\\})\\s*,\\s*${Q}([^"'\`]{8,})${Q}`), // jsonwebtoken
];
/** A key-named variable or field set to a literal. Group 1 is the value. */
const KEY_ASSIGN_RE = new RegExp(
  `\\b(?:aes|encryption|encrypt|enc|cipher|crypto|signing|hmac|jwt|master)[_-]?(?:key|secret)\\b${Q}?\\s*[:=]\\s*b?${Q}([^"'\`\\s]{16,})${Q}`,
  "i",
);
const PLACEHOLDER_RE = /^(?:your[_-]|example|changeme|placeholder|replace[_-]?me|dummy|test[_-]?(?:secret|key|token)|xxxx+|\*{4,}|\$\{.+\}|<.+>)/i;

const RULES = {
  rsa: {
    category: "quantum_crypto",
    ruleId: "crypto/rsa",
    severity: "high",
    message:
      "RSA key exchange, encryption or signature added. A large quantum computer breaks RSA (Shor's algorithm), and data recorded today can be decrypted later. For key exchange use ML-KEM-768 (FIPS 203), ideally as hybrid X25519+ML-KEM-768; for signatures plan ML-DSA (FIPS 204), and keep the algorithm configurable.",
  },
  ecc: {
    category: "quantum_crypto",
    ruleId: "crypto/ecc",
    severity: "high",
    message:
      "Elliptic-curve or Diffie-Hellman key exchange or signature added (ECDH, ECDSA, X25519, Ed25519, DH). A large quantum computer breaks these (Shor's algorithm). For key exchange use hybrid X25519+ML-KEM-768 (FIPS 203), not X25519 alone; for signatures plan ML-DSA (FIPS 204), and keep the algorithm configurable.",
  },
  md5: {
    category: "weak_crypto",
    ruleId: "crypto/md5",
    severity: "high",
    message: "MD5 hash added. MD5 collisions are practical, so it can't protect integrity or passwords. Use SHA-256 or SHA-3; for passwords use Argon2id, scrypt or bcrypt.",
  },
  sha1: {
    category: "weak_crypto",
    ruleId: "crypto/sha1",
    severity: "high",
    message: "SHA-1 hash added. SHA-1 collisions are practical (SHAttered, 2017). Use SHA-256 or SHA-3; for passwords use Argon2id, scrypt or bcrypt. HMAC-SHA1 is not flagged.",
  },
} as const;

function isProse(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  return PROSE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function redact(value: string): string {
  return `${value.slice(0, Math.min(4, value.length))}…`;
}

/**
 * Weak-crypto findings for one added line. `hasSecret` is true when the secret rules already reported this
 * line, so a key they caught isn't reported twice.
 */
export function scanWeakCrypto(filePath: string, line: number | null, text: string, hasSecret: boolean): ScanFinding[] {
  if (text.length > MAX_LINE_LENGTH || isProse(filePath) || COMMENT_LINE_RE.test(text)) return [];
  const findings: ScanFinding[] = [];
  const add = (rule: (typeof RULES)[keyof typeof RULES]) =>
    findings.push({ category: rule.category, severity: rule.severity, filePath, line, ruleId: rule.ruleId, message: rule.message, blocking: true });

  // Exemptions look at code only; the rules themselves still see the whole line.
  const code = codeOnly(filePath, text);
  const php = filePath.toLowerCase().endsWith(".php");
  if (RSA_RES.some((re) => re.test(text))) add(RULES.rsa);
  if (!POST_QUANTUM_RE.test(code) && ECC_RES.some((re) => re.test(text))) add(RULES.ecc);
  const forSecurity = !(filePath.toLowerCase().endsWith(".py") && NOT_FOR_SECURITY_RE.test(code));
  if (forSecurity && (MD5_RES.some((re) => re.test(text)) || (php && PHP_MD5_RE.test(text)))) add(RULES.md5);
  if (forSecurity && (SHA1_RES.some((re) => re.test(text)) || (php && PHP_SHA1_RE.test(text)))) add(RULES.sha1);

  if (!hasSecret) {
    let key: string | undefined;
    for (const re of KEY_LITERAL_RES) {
      key = re.exec(text)?.[1];
      if (key) break;
    }
    key ??= KEY_ASSIGN_RE.exec(text)?.[1];
    if (key && !PLACEHOLDER_RE.test(key)) {
      findings.push({
        category: "weak_crypto",
        severity: "critical",
        filePath,
        line,
        ruleId: "crypto/hard-coded-key",
        message: `Hard-coded cryptographic key (${redact(key)}). Anyone with the code can decrypt or forge with it. Load it from a secret store or environment variable, and rotate this one.`,
        blocking: true,
      });
    }
  }
  return findings;
}
