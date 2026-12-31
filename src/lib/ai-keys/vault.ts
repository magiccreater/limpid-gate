/**
 * Encrypts a repository's own AI keys (T-029) and opens them again. Server-only.
 *
 * AES-256-GCM with a random nonce. The repository and the service are authenticated with the key, so a stored
 * value copied to another repository, installation or service doesn't open. Nothing here puts a key, or the
 * reason one didn't open, in an error.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { AiKeyStore, RepoId } from "../ledger/store";
import { hostedServiceOf, type HostedService } from "../review/hosted";

const VERSION = "v1:";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** LIMPID_KEY_ENCRYPTION_KEY: 32 bytes in base64. Null when it's unset or anything else. */
export function parseMasterKey(value: string | undefined): Buffer | null {
  const text = value?.trim() ?? "";
  const key = Buffer.from(text, "base64");
  // Node skips characters that aren't base64, so compare with what it read.
  return key.length === 32 && key.toString("base64") === text ? key : null;
}

/** LIMPID_OPERATOR_INSTALLATIONS: the installations that use the operator's keys. Unset or empty: none. */
export function parseOperatorInstallations(value: string | undefined): ReadonlySet<number> {
  if (!value?.trim()) return new Set();
  return new Set(
    value.split(",").map((s) => {
      const id = Number(s.trim());
      if (!/^[1-9]\d*$/.test(s.trim()) || !Number.isSafeInteger(id)) throw new Error("LIMPID_OPERATOR_INSTALLATIONS must be a comma-separated list of GitHub installation ids");
      return id;
    }),
  );
}

/** The hosted services these reviewer models use. Bedrock models have none. */
export const servicesOf = (modelIds: readonly string[]): HostedService[] => [...new Set(modelIds.flatMap((id) => hostedServiceOf(id) ?? []))];

const owner = (repo: RepoId, service: string) => Buffer.from(`limpid-ai-key:${VERSION}${repo.githubInstallationId}:${repo.githubRepoId}:${service}`);

export function sealKey(masterKey: Buffer, repo: RepoId, service: HostedService, key: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", masterKey, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(owner(repo, service));
  const body = Buffer.concat([cipher.update(key, "utf8"), cipher.final()]);
  return VERSION + Buffer.concat([nonce, body, cipher.getAuthTag()]).toString("base64");
}

/** The key, or null if this value wasn't sealed for this repository and service with this master key. */
export function unsealKey(masterKey: Buffer, repo: RepoId, service: string, sealed: string): string | null {
  if (!sealed.startsWith(VERSION)) return null;
  const raw = Buffer.from(sealed.slice(VERSION.length), "base64");
  if (raw.length <= NONCE_BYTES + TAG_BYTES) return null;
  try {
    const decipher = createDecipheriv("aes-256-gcm", masterKey, raw.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(owner(repo, service));
    decipher.setAuthTag(raw.subarray(-TAG_BYTES));
    return Buffer.concat([decipher.update(raw.subarray(NONCE_BYTES, -TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    return null;
  }
}

/** The repository's own keys that can be used now. One that doesn't open is left out, as if it weren't saved. */
export async function openKeys(store: AiKeyStore, masterKey: Buffer | null, repo: RepoId): Promise<Partial<Record<HostedService, string>>> {
  if (!masterKey) return {};
  const keys: Partial<Record<HostedService, string>> = {};
  for (const row of await store.aiKeys(repo)) {
    const key = unsealKey(masterKey, repo, row.service, row.sealed);
    if (key) keys[row.service as HostedService] = key;
  }
  return keys;
}
