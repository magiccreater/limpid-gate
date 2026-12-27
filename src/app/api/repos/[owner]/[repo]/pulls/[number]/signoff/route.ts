import { handleSignoff } from "@/lib/signoff/handler";
import { signoffDeps } from "@/lib/server/deps";

type Context = { params: Promise<{ owner: string; repo: string; number: string }> };

/** Whether the signed-in person can sign this PR off, and why not. */
export async function GET(request: Request, { params }: Context): Promise<Response> {
  return handleSignoff(request, await params, signoffDeps());
}

/** Sign off on the revision they saw: `{ "revisionId": n }`. */
export async function POST(request: Request, { params }: Context): Promise<Response> {
  return handleSignoff(request, await params, signoffDeps());
}
