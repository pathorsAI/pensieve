import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/lib/db";
import * as schema from "@/lib/schema";
import { requireMember } from "@/lib/access";
import { CLAIM_FILE, claimedInstallation, claimLine, syncGithubSource } from "@/lib/github";

export async function GET(req: Request) {
  const slug = new URL(req.url).searchParams.get("org") ?? "";
  const access = await requireMember(slug);
  if (!access) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const rows = await db.select().from(schema.syncSource).where(eq(schema.syncSource.organizationId, access.org.id));
  return NextResponse.json({ sources: rows });
}

// { org, repo, branch?, folder?, mount? } → create source (the repo must name this workspace, see claimedInstallation)
// { org, syncId } → run a sync now
// { org, updateId, branch?, folder?, mount? } → edit then resync (prune moves old paths)
// { org, deleteId } → remove source and every document it owns
export async function POST(req: Request) {
  const body = await req.json() as Record<string, string>;
  const access = await requireMember(body.org ?? "");
  if (!access) return NextResponse.json({ error: "forbidden" }, { status: 403 });

  if (body.deleteId) {
    const rows = await db.select().from(schema.syncSource).where(eq(schema.syncSource.id, body.deleteId));
    if (!rows.length || rows[0].organizationId !== access.org.id)
      return NextResponse.json({ error: "not found" }, { status: 404 });
    await db.delete(schema.document).where(eq(schema.document.source, `github:${body.deleteId}`));
    await db.delete(schema.syncSource).where(eq(schema.syncSource.id, body.deleteId));
    return NextResponse.json({ ok: true, deleted: true });
  }

  if (body.updateId) {
    const rows = await db.select().from(schema.syncSource).where(eq(schema.syncSource.id, body.updateId));
    if (!rows.length || rows[0].organizationId !== access.org.id)
      return NextResponse.json({ error: "not found" }, { status: 404 });
    await db.update(schema.syncSource).set({
      branch: body.branch ?? rows[0].branch, folder: body.folder ?? rows[0].folder,
      mount: body.mount || rows[0].mount,
    }).where(eq(schema.syncSource.id, body.updateId));
    const fresh = (await db.select().from(schema.syncSource).where(eq(schema.syncSource.id, body.updateId)))[0];
    try {
      const r = await syncGithubSource(fresh);
      return NextResponse.json({ ok: true, ...r });
    } catch (e) { return NextResponse.json({ error: String(e) }, { status: 500 }); }
  }

  if (body.syncId) {
    const rows = await db.select().from(schema.syncSource).where(eq(schema.syncSource.id, body.syncId));
    if (!rows.length || rows[0].organizationId !== access.org.id)
      return NextResponse.json({ error: "not found" }, { status: 404 });
    try {
      const r = await syncGithubSource(rows[0]);
      return NextResponse.json({ ok: true, ...r });
    } catch (e) {
      return NextResponse.json({ error: String(e) }, { status: 500 });
    }
  }

  return mountRepo(access.org.id, body);
}

/**
 * Create a source. The repo name arrives from the client and the App can read
 * repos of every workspace's GitHub org, so the repo itself must name this workspace.
 */
async function mountRepo(orgId: string, body: Record<string, string>) {
  if (!body.repo) return NextResponse.json({ error: "repo is required" }, { status: 400 });
  const claimed = await claimedInstallation(body.repo, orgId);
  if (!claimed) return NextResponse.json({
    error: `cannot mount that repo: install the GitHub App on it and commit a ${CLAIM_FILE} file ` +
      `containing "${claimLine(orgId)}" to its default branch`,
  }, { status: 403 });

  const id = crypto.randomUUID();
  await db.insert(schema.syncSource).values({
    id, organizationId: orgId, type: "github",
    repo: claimed.repo, branch: body.branch || "main", folder: body.folder || "",
    mount: body.mount || "/", installationId: claimed.installationId,
  });
  return NextResponse.json({ ok: true, id });
}
