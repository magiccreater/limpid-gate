/** T-029: the real wiring, from the environment to the requests GitHub, the Data API and the AI services get. */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { sealKey } from "../ai-keys/vault";
import { aiKeysDeps, signoffDeps, webhookDeps } from "./deps";

const ULTRA = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free";
const QWEN = "groq/qwen/qwen3.8-27b";
const free = { inputPerMillion: 0, outputPerMillion: 0 };
const secret = (who: string) => ["test", who, "0123456789abcdef"].join("-");

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("AC-290, AC-291, AC-296: the app's own dependencies read the live ids and use the saved keys", async () => {
  const master = randomBytes(32);
  const repo = { githubInstallationId: 42, githubRepoId: 99 };
  const env = {
    AMPLIFY_BACKEND_URL: "https://backend.test", AWS_ACCESS_KEY_ID: "local", AWS_SECRET_ACCESS_KEY: "local", AWS_REGION: "ap-southeast-2",
    GITHUB_APP_ID: "777", GITHUB_APP_PRIVATE_KEY: generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } }).privateKey,
    LIMPID_TRUSTED_CHECKS: "15368:verify", LIMPID_REVIEWER_MODELS: `${ULTRA},${QWEN}`, LIMPID_MODEL_PRICES: JSON.stringify({ [ULTRA]: free, [QWEN]: free }),
    OPENROUTER_API_KEY: secret("operator"), GROQ_API_KEY: secret("operator"), LIMPID_OPERATOR_INSTALLATIONS: "7", LIMPID_KEY_ENCRYPTION_KEY: master.toString("base64"),
  };
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const ai: string[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname === "backend.test") {
      const mine = url.searchParams.get("github_installation_id") === "eq.42" && url.searchParams.get("github_repo_id") === "eq.99";
      return Response.json(mine ? (["OpenRouter", "Groq"] as const).map((service) => ({ service, sealed_key: sealKey(master, repo, service, secret("alice")), saved_at: "2026-12-31T00:00:00+00:00" })) : []);
    }
    if (url.hostname !== "api.github.com") {
      ai.push(new Headers(init?.headers).get("authorization")!);
      return new Response("{}", { status: 429 });
    }
    const answers: Record<string, unknown> = {
      "/repos/acme/demo/installation": { id: 42 }, "/app/installations/42/access_tokens": { token: "t" }, "/repos/acme/demo": { id: 99 },
      "/user/1001": { login: "octo" }, "/repos/acme/demo/collaborators/octo/permission": { permission: "admin", user: { id: 1001 } },
      "/user/1002": { login: "dev" }, "/repos/acme/demo/collaborators/dev/permission": { permission: "write", user: { id: 1002 } },
    };
    return url.pathname in answers ? Response.json(answers[url.pathname]) : Response.json({}, { status: 404 });
  });

  const keys = aiKeysDeps();
  expect(keys).toMatchObject({ modelIds: [ULTRA, QWEN], operators: new Set([7]), masterKey: master });
  const found = (await keys.repo("acme", "demo"))!;
  expect(found).toMatchObject(repo);
  expect([await found.isAdmin(1001), await found.isAdmin(1002), await found.isAdmin(1003)]).toEqual([true, false, false]);
  expect(await keys.repo("acme", "other")).toBeNull();

  const deps = webhookDeps();
  expect(await (await deps.github(42, "acme", "demo")).installation!()).toBe(42);
  const choice = await deps.reviews!.modelFor!(repo);
  if (!("model" in choice)) throw new Error("the saved keys were not used");
  for (const modelId of [ULTRA, QWEN]) await choice.model!.complete({ modelId, system: "s", user: "u", maxOutputTokens: 10, signal: new AbortController().signal }).catch(() => {});
  expect(ai).toEqual([`Bearer ${secret("alice")}`, `Bearer ${secret("alice")}`]);
  expect(await deps.reviews!.modelFor!({ ...repo, githubInstallationId: 43 })).toHaveProperty("missing");
  expect(signoffDeps().reviews!.modelFor).toBeDefined();
  vi.stubEnv("LIMPID_OPERATOR_INSTALLATIONS", "everyone");
  expect(webhookDeps).toThrow(/LIMPID_OPERATOR_INSTALLATIONS/);
});
