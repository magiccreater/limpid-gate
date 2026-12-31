/**
 * Human sign-off on one revision (T-013b), with its dependencies injected.
 *
 * GET shows whether the PR can be signed off; POST signs the revision the
 * person was looking at. Both check everything live, every time: the session,
 * the GitHub account linked to it, and that account's write access to the
 * repository now. Nothing about access is stored, so losing access on GitHub
 * is enough to lose it here.
 *
 * A sign-off is refused unless it is the only thing missing, and it is written
 * only if the ledger hasn't changed since that was checked.
 */
import type { LedgerStore, PrRef, SignoffRecord } from "../ledger/store";
import type { PullSnapshot } from "../gate/reconcile";
import { revisionPolicy } from "../gate/authorship";
import { evaluateGate } from "../gate/evaluate";
import { gateSteps, type GateStep } from "../gate/steps";
import { invalidPolicyVersion, policyVersion } from "../gate/policy";
import { gatePolicyFor, type WebhookDeps } from "../github/webhook-handler";

export interface Signer {
  /** The app's user id (auth."user".id). */
  userId: string;
  /** The GitHub account id the auth service got from GitHub at sign-in; null if none is linked. */
  githubUserId: number | null;
}

export interface SignoffRepo {
  githubInstallationId: number;
  getPull(prNumber: number): Promise<PullSnapshot | null>;
  /** The account's current login if it can write to the repository now, else null. */
  writerLogin(githubUserId: number): Promise<string | null>;
}

export interface SignoffDeps extends Pick<WebhookDeps, "trusted" | "reviews"> {
  store: LedgerStore;
  signer(request: Request): Promise<Signer | null>;
  /** null if the App isn't installed on the repository (or it doesn't exist). */
  repo(owner: string, repo: string): Promise<SignoffRepo | null>;
  /** Publishes the gate for the PR. A failure is only a delay: the job is queued first. */
  reconcile(pr: PrRef, budgetMs?: number): Promise<void>;
  log?: (event: Record<string, unknown>) => void;
}

/**
 * ready: only the sign-off is missing. waiting: other evidence is missing or failed. updating: the ledger
 * hasn't caught up with GitHub. not_required: the policy doesn't ask for one.
 */
export type SignoffState = "ready" | "signed" | "waiting" | "updating" | "not_required" | "closed";

export interface SignoffView {
  state: SignoffState;
  reasons: string[];
  /** Each check and what it needs, once the ledger matches GitHub. */
  steps?: GateStep[];
  /** Send this back in the POST: it is what the person saw. Null while updating. */
  revisionId: number | null;
  headSha: string;
  baseSha: string;
  signoffs: SignoffRecord[];
  /** The signed-in person's GitHub login. */
  login: string;
}

/** How long opening the page may spend catching up. Shorter than a sign-off's, because the page is waiting. */
const CATCH_UP_MS = 8_000;

const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const reply = (status: number, body: unknown) => Response.json(body, { status, headers: { "cache-control": "private, no-store" } });
// One answer for "no such repository", "not installed" and "no write access", so it can't be used to probe private repositories.
const notFound = () => reply(404, { error: "not_found", message: "No such pull request, Limpid Gate isn't installed there, or your GitHub account can't write to it." });

export async function handleSignoff(request: Request, params: { owner: string; repo: string; number: string }, deps: SignoffDeps): Promise<Response> {
  const log = deps.log ?? ((e) => console.log(JSON.stringify({ source: "signoff", ...e })));
  try {
    return await handle(request, params, deps, log);
  } catch (e) {
    log({ error: e instanceof Error ? e.message : String(e) });
    return reply(502, { error: "unavailable", message: "Couldn't check this pull request. Try again." });
  }
}

async function handle(request: Request, params: { owner: string; repo: string; number: string }, deps: SignoffDeps, log: (event: Record<string, unknown>) => void): Promise<Response> {
  const signing = request.method === "POST";
  // The session is a cookie, so another site could make the browser send it. Browsers set this header; pages can't.
  if (signing && request.headers.get("sec-fetch-site") !== "same-origin") return reply(403, { error: "cross_site" });
  const prNumber = /^[1-9]\d{0,8}$/.test(params.number) ? Number(params.number) : null;
  if (!NAME.test(params.owner) || !NAME.test(params.repo) || /^\.+$/.test(params.owner) || /^\.+$/.test(params.repo) || prNumber === null) return notFound();

  let wanted: number | null = null;
  if (signing) {
    const body = (await request.json().catch(() => null)) as { revisionId?: unknown } | null;
    if (!Number.isSafeInteger(body?.revisionId)) return reply(400, { error: "bad_request", message: "revisionId is required" });
    wanted = body!.revisionId as number;
  }

  const signer = await deps.signer(request);
  if (!signer) return reply(401, { error: "signed_out" });
  if (signer.githubUserId === null) return reply(403, { error: "no_github_account", message: "Sign in with GitHub to sign off." });
  const repo = await deps.repo(params.owner, params.repo);
  const login = repo && (await repo.writerLogin(signer.githubUserId));
  if (!repo || !login) return notFound();
  const pull = await repo.getPull(prNumber);
  if (!pull) return notFound();

  const { view, version, ref, behind } = await look(deps, repo, pull, login);
  /** What's true now, from GitHub and the ledger: `view` is out of date once we've tried to sign. */
  const fresh = async () => (await look(deps, repo, (await repo.getPull(prNumber)) ?? pull, login)).view;
  if (!signing) {
    // Nothing re-checks an open PR when the server's rules change, or when a webhook was missed, so waiting
    // wouldn't help. Catch up now. It only records what GitHub shows, and only for our own page.
    if (!behind || request.headers.get("sec-fetch-site") !== "same-origin") return reply(200, view);
    // GitHub is failing for this PR: keep the job's backoff, or every refresh would use up one of its attempts.
    const retryAt = await deps.store.retryAt(behind);
    if (retryAt && retryAt > new Date()) return reply(200, view);
    const failed = (stage: string) => (e: unknown) => log({ stage, pr: `${behind.owner}/${behind.repo}#${behind.prNumber}`, error: e instanceof Error ? e.message : String(e) });
    await deps.reconcile(behind, CATCH_UP_MS).catch(failed("catch_up"));
    // Reviews this queues wait for the scheduled drain. Starting it here would send the drain secret to an
    // origin read from a request that, unlike a webhook, isn't signed.
    // Look again even after a failure: a webhook or another tab may have caught up at the same moment.
    return reply(200, await fresh().catch((e) => (failed("refresh")(e), view)));
  }

  if (wanted !== view.revisionId) return reply(409, { error: "changed", message: "This pull request changed since you opened it. Look again before signing.", view });
  if (wanted === null || view.state !== "ready" || version === null || !ref) return reply(409, { error: "not_ready", view });
  const outcome = await deps.store.signOff(wanted, version, { userId: signer.userId, githubUserId: signer.githubUserId, githubLogin: login });
  log({ outcome, revision: wanted, pr: `${ref.owner}/${ref.repo}#${ref.prNumber}`, githubUserId: signer.githubUserId });
  if (outcome === "stale") return reply(409, { error: "changed", message: "The evidence changed while you were signing. Look again before signing.", view: await fresh() });
  // The sign-off is saved. If publishing fails here, the queued job is retried by the drain.
  let published = true;
  try {
    await deps.reconcile(ref);
  } catch (e) {
    published = false;
    log({ stage: "reconcile", revision: wanted, error: e instanceof Error ? e.message : String(e) });
  }
  // Never turn a saved sign-off into an error: without a fresh look, say what we know.
  const after = await fresh().catch((e): SignoffView => {
    log({ stage: "refresh", revision: wanted, error: e instanceof Error ? e.message : String(e) });
    return { ...view, state: "updating", revisionId: null };
  });
  return reply(200, { signed: true, published, view: after });
}

async function look(deps: SignoffDeps, repo: SignoffRepo, pull: PullSnapshot, login: string): Promise<{ view: SignoffView; version: number | null; ref: PrRef | null; behind: PrRef | null }> {
  const view: SignoffView = { state: "updating", reasons: [], revisionId: null, headSha: pull.headSha, baseSha: pull.baseSha, signoffs: [], login };
  const none = { version: null, ref: null, behind: null };
  if (pull.state !== "open") return { view: { ...view, state: "closed" }, ...none };
  if (pull.isFork) return { view: { ...view, state: "waiting", reasons: ["Pull requests from forks aren't supported yet."] }, ...none };
  const invalid = pull.repoPolicy?.kind === "invalid" ? pull.repoPolicy.error : null;
  const policy = revisionPolicy(gatePolicyFor(deps.trusted, deps.reviews), pull);
  const current = await deps.store.currentRevision(repo.githubInstallationId, pull.baseRepoId, pull.number);
  const broken: SignoffView = { ...view, state: "waiting", reasons: [`\`.limpid.yml\` on the base branch is invalid: ${invalid}.`] };
  // GitHub's name first: the ledger's is out of date after a rename, and the address bar's can differ in case.
  const fullName = pull.baseRepoName ?? current?.fullName;
  if (!fullName) return { view: invalid === null ? view : broken, ...none };
  const [owner, name] = fullName.split("/");
  const ref: PrRef = { githubInstallationId: repo.githubInstallationId, owner, repo: name, prNumber: pull.number };
  // Never recorded, e.g. opened before the App was installed.
  if (!current) return { view: invalid === null ? view : broken, ...none, behind: ref };
  // Only the revision GitHub shows now can be signed: same head, base and rules.
  const expected = invalid === null ? policyVersion(policy) : invalidPolicyVersion(invalid);
  const behind = current.headSha !== pull.headSha || current.baseSha !== pull.baseSha || current.policyVersion !== expected ? ref : null;
  // Until a broken file is recorded, GitHub can still show the last good result.
  if (invalid !== null) return { view: broken, ...none, behind };
  if (behind) return { view, ...none, behind };
  const snap = await deps.store.snapshot(current.revisionId);
  if (!snap.current) return { view, ...none };
  const seen = { ...view, revisionId: current.revisionId, signoffs: current.signoffs };
  if (!policy.humanSignoff) return { view: { ...seen, state: "not_required" }, version: snap.version, ref, behind: null };
  // Would a sign-off alone make this pass?
  const signed = evaluateGate({ policy, evidence: snap.evidence, signedOff: true });
  const state: SignoffState = signed.decision !== "pass" ? "waiting" : snap.signedOff ? "signed" : "ready";
  const steps = gateSteps({ policy, evidence: snap.evidence, signedOff: snap.signedOff });
  return { view: { ...seen, state, steps, reasons: signed.decision === "pass" ? [] : signed.reasons }, version: snap.version, ref, behind: null };
}
