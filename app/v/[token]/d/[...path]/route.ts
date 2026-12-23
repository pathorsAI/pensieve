import { serveFrame } from "@/lib/doc-frame";

/** The isolated document frame, on SHARE_HOST. Mirrors the depth of /o/<slug>/d/<path> so relative references resolve. */
export async function GET(req: Request, ctx: { params: Promise<{ token: string; path: string[] }> }) {
  const { token, path } = await ctx.params;
  return serveFrame(req, decodeURIComponent(token), path);
}
