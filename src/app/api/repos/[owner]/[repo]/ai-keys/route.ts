import { handleAiKeys } from "@/lib/ai-keys/handler";
import { aiKeysDeps } from "@/lib/server/deps";

type Context = { params: Promise<{ owner: string; repo: string }> };

/** Which of the repository's own AI keys are saved (T-029). Never the keys. */
export async function GET(request: Request, { params }: Context): Promise<Response> {
  return handleAiKeys(request, await params, aiKeysDeps);
}

/** Save or replace one: `{ "service": "Groq", "key": "..." }`. */
export async function PUT(request: Request, { params }: Context): Promise<Response> {
  return handleAiKeys(request, await params, aiKeysDeps);
}

/** Delete one: `{ "service": "Groq" }`. */
export async function DELETE(request: Request, { params }: Context): Promise<Response> {
  return handleAiKeys(request, await params, aiKeysDeps);
}
