import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import * as schema from "@/lib/schema";
import { requireMember } from "@/lib/access";
import { readerFor } from "@/lib/path-access";
import { DOC_SANDBOX, frameUrl } from "@/lib/doc-frame";

/** GET /api/doc-frame?org=<slug>&path=<doc path> — a fresh signed frame URL for the workspace shell. */
export async function GET(req: Request) {
  const q = new URL(req.url).searchParams;
  const access = await requireMember(q.get("org") ?? "");
  if (!access) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  const path = (q.get("path") ?? "").replace(/\.(html|md)$/, "");
  const reader = await readerFor(access.user.id, access.org.id);
  const rows = reader.canRead(path) ? await db.select({ id: schema.document.id }).from(schema.document)
    .where(and(eq(schema.document.organizationId, access.org.id), eq(schema.document.path, path))).limit(1) : [];
  if (!rows.length) return NextResponse.json({ error: "not found" }, { status: 404 });
  return NextResponse.json({ src: await frameUrl(access.user.id, access.org, path), sandbox: DOC_SANDBOX },
    { headers: { "cache-control": "no-store" } });
}
