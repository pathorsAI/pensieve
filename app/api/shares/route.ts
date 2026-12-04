import { NextResponse } from "next/server";
import { requireMember } from "@/lib/access";
import { createShare, listShares, revokeShare } from "@/lib/share";

/** GET /api/shares?org=<slug> — every live share in the workspace. */
export async function GET(req: Request) {
  const slug = new URL(req.url).searchParams.get("org") ?? "";
  const access = await requireMember(slug);
  if (!access) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  return NextResponse.json({ shares: await listShares(access.user.id, access.org.id) });
}

/**
 * POST /api/shares
 *   { org, path }              -> create (or return the existing) share link
 *   { org, path, revoke:true } -> revoke; the token dies with the row
 *
 * Any member may share, matching the rest of the app — no route checks
 * member.role today. If publishing should be owner-only, change it in
 * lib/share.ts so the MCP share tools follow.
 */
export async function POST(req: Request) {
  const body = await req.json() as { org?: string; path?: string; revoke?: boolean };
  const access = await requireMember(body.org ?? "");
  if (!access) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  const path = (body.path ?? "").replace(/\.(html|md)$/, "");
  if (!path.startsWith("/")) return NextResponse.json({ error: "bad path" }, { status: 400 });

  if (body.revoke) {
    const r = await revokeShare(access.user.id, access.org.id, path);
    if (!r.ok) return NextResponse.json({ error: r.error }, { status: 404 });
    return NextResponse.json({ ok: true, revoked: true });
  }

  const r = await createShare(access.user.id, access.org.id, path);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: 404 });
  return NextResponse.json({ token: r.token, url: r.url });
}
