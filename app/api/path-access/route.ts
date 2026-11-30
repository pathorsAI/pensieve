import { NextRequest, NextResponse } from "next/server";
import { and, eq, inArray } from "drizzle-orm";
import { requireMember } from "@/lib/access";
import { db } from "@/lib/db";
import { normalizePrefix } from "@/lib/path-access";
import * as schema from "@/lib/schema";

// Private folders. Only owners and admins see or change the rules: the list
// itself names private paths and who may read them.
const canManage = (role: string) => role === "owner" || role === "admin";

async function managerFor(request: NextRequest) {
  const slug = request.nextUrl.searchParams.get("org") ?? "";
  const access = slug ? await requireMember(slug) : null;
  return access && canManage(access.role) ? access : null;
}

const forbidden = () => NextResponse.json({ error: "owner or admin required" }, { status: 403 });

/** Requested user ids, kept only if they are members of this workspace. Null when the input is malformed. */
async function memberIds(orgId: string, raw: unknown): Promise<string[] | null> {
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) return null;
  const wanted = [...new Set(raw as string[])];
  if (!wanted.length) return [];
  const rows = await db.select({ userId: schema.member.userId }).from(schema.member)
    .where(and(eq(schema.member.organizationId, orgId), inArray(schema.member.userId, wanted)));
  return rows.map((r) => r.userId);
}

async function setMembers(ruleId: string, userIds: string[]) {
  await db.delete(schema.pathAccessMember).where(eq(schema.pathAccessMember.pathAccessId, ruleId));
  if (userIds.length) {
    await db.insert(schema.pathAccessMember).values(userIds.map((userId) => ({ pathAccessId: ruleId, userId })));
  }
}

async function prefixTaken(orgId: string, prefix: string, exceptId?: string) {
  const rows = await db.select({ id: schema.pathAccess.id }).from(schema.pathAccess)
    .where(and(eq(schema.pathAccess.organizationId, orgId), eq(schema.pathAccess.pathPrefix, prefix)));
  return rows.some((r) => r.id !== exceptId);
}

async function ownedRule(orgId: string, id: unknown) {
  if (typeof id !== "string") return null;
  const rows = await db.select().from(schema.pathAccess)
    .where(and(eq(schema.pathAccess.id, id), eq(schema.pathAccess.organizationId, orgId))).limit(1);
  return rows[0] ?? null;
}

export async function GET(request: NextRequest) {
  const slug = request.nextUrl.searchParams.get("org") ?? "";
  const access = slug ? await requireMember(slug) : null;
  if (!access) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  if (!canManage(access.role)) return NextResponse.json({ rules: [], members: [], canManage: false });

  const [rules, grants, members] = await Promise.all([
    db.select({ id: schema.pathAccess.id, prefix: schema.pathAccess.pathPrefix, createdAt: schema.pathAccess.createdAt })
      .from(schema.pathAccess).where(eq(schema.pathAccess.organizationId, access.org.id))
      .orderBy(schema.pathAccess.pathPrefix),
    db.select({ ruleId: schema.pathAccessMember.pathAccessId, userId: schema.pathAccessMember.userId })
      .from(schema.pathAccessMember)
      .innerJoin(schema.pathAccess, eq(schema.pathAccess.id, schema.pathAccessMember.pathAccessId))
      .where(eq(schema.pathAccess.organizationId, access.org.id)),
    db.select({ id: schema.user.id, name: schema.user.name, email: schema.user.email })
      .from(schema.member).innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
      .where(eq(schema.member.organizationId, access.org.id)).orderBy(schema.user.name),
  ]);
  const byRule = new Map<string, string[]>();
  for (const g of grants) byRule.set(g.ruleId, [...(byRule.get(g.ruleId) ?? []), g.userId]);
  return NextResponse.json({
    rules: rules.map((r) => ({ ...r, userIds: byRule.get(r.id) ?? [] })),
    members,
    canManage: true,
    me: access.user.id,
  });
}

/** { prefix, userIds } → create a private folder. */
export async function POST(request: NextRequest) {
  const access = await managerFor(request);
  if (!access) return forbidden();
  const body = await request.json().catch(() => null) as { prefix?: unknown; userIds?: unknown } | null;
  const prefix = typeof body?.prefix === "string" ? normalizePrefix(body.prefix) : null;
  if (!prefix) return NextResponse.json({ error: "invalid folder" }, { status: 400 });
  const userIds = await memberIds(access.org.id, body?.userIds ?? []);
  if (!userIds) return NextResponse.json({ error: "userIds must be a list of ids" }, { status: 400 });
  if (await prefixTaken(access.org.id, prefix)) return NextResponse.json({ error: "folder already private" }, { status: 409 });

  const id = crypto.randomUUID();
  await db.insert(schema.pathAccess).values({ id, organizationId: access.org.id, pathPrefix: prefix, createdBy: access.user.id });
  await setMembers(id, userIds);
  return NextResponse.json({ ok: true, id, prefix, userIds });
}

/** { id, prefix?, userIds? } → rename the folder and/or replace its list. */
export async function PATCH(request: NextRequest) {
  const access = await managerFor(request);
  if (!access) return forbidden();
  const body = await request.json().catch(() => null) as { id?: unknown; prefix?: unknown; userIds?: unknown } | null;
  const rule = await ownedRule(access.org.id, body?.id);
  if (!rule) return NextResponse.json({ error: "not found" }, { status: 404 });

  let prefix = rule.pathPrefix;
  if (body?.prefix !== undefined) {
    const next = typeof body.prefix === "string" ? normalizePrefix(body.prefix) : null;
    if (!next) return NextResponse.json({ error: "invalid folder" }, { status: 400 });
    if (await prefixTaken(access.org.id, next, rule.id)) return NextResponse.json({ error: "folder already private" }, { status: 409 });
    prefix = next;
  }
  let userIds: string[] | null = null;
  if (body?.userIds !== undefined) {
    userIds = await memberIds(access.org.id, body.userIds);
    if (!userIds) return NextResponse.json({ error: "userIds must be a list of ids" }, { status: 400 });
  }

  await db.update(schema.pathAccess).set({ pathPrefix: prefix, updatedAt: new Date() }).where(eq(schema.pathAccess.id, rule.id));
  if (userIds) await setMembers(rule.id, userIds);
  return NextResponse.json({ ok: true, id: rule.id, prefix });
}

/** { id } → drop the rule; the folder becomes team-visible again. */
export async function DELETE(request: NextRequest) {
  const access = await managerFor(request);
  if (!access) return forbidden();
  const body = await request.json().catch(() => null) as { id?: unknown } | null;
  const rule = await ownedRule(access.org.id, body?.id);
  if (!rule) return NextResponse.json({ error: "not found" }, { status: 404 });
  await db.delete(schema.pathAccess).where(eq(schema.pathAccess.id, rule.id));
  return NextResponse.json({ ok: true });
}
