import { createServerAuth } from "@aws-amplifygen3/auth-js/server";
import type { Signer } from "../signoff/handler";

/**
 * Who is signed in, from the request's session cookie, and the GitHub account
 * linked to them. Both come from the auth service: the account id is the one
 * GitHub returned at sign-in, which a user can't edit.
 */
export async function requestSigner(request: Request, env: Record<string, string | undefined> = process.env, fetcher: typeof fetch = fetch): Promise<Signer | null> {
  const url = env.AMPLIFY_BACKEND_URL;
  const publishableKey = env.AMPLIFY_BACKEND_PUBLISHABLE_KEY;
  if (!url || !publishableKey) throw new Error("AMPLIFY_BACKEND_URL and AMPLIFY_BACKEND_PUBLISHABLE_KEY must be set");
  const baseUrl = `${url.replace(/\/+$/, "")}/auth`;
  // The SDK knows how each session mode travels but has no server call for linked accounts, so reuse the headers it sends.
  let sent: Headers | null = null;
  const auth = createServerAuth({
    baseUrl,
    publishableKey,
    headers: request.headers,
    fetch: (input, init) => {
      sent = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      return fetcher(input, { ...init, cache: "no-store" });
    },
  });
  const { data, error } = await auth.getUser();
  if (!data.user) {
    if (error && error.status !== 401) throw new Error(`auth service: ${error.message}`);
    return null;
  }
  const response = await fetcher(`${baseUrl}/list-accounts`, { headers: sent ?? {}, cache: "no-store", signal: AbortSignal.timeout(5_000) });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error(`auth service: list-accounts answered ${response.status}`);
  const accounts = (await response.json()) as { providerId?: string; accountId?: string }[];
  const ids = accounts.filter((a) => a.providerId === "github").map((a) => Number(a.accountId));
  // Two linked GitHub accounts would make "who signed" ambiguous.
  return { userId: data.user.id, githubUserId: ids.length === 1 && Number.isSafeInteger(ids[0]) && ids[0] > 0 ? ids[0] : null };
}
