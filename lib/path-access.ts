/**
 * Private folders: the single place that decides whether a workspace member may
 * read a path. Documents and assets share the same rules.
 *
 * Three tiers, outermost first:
 *   public  — a share link (lib/share.ts), anyone holding the URL
 *   team    — every workspace member (requireMember), the default for any path
 *   private — a path_access rule: only the users listed on it
 *
 * Every read of document or asset rows on behalf of a member goes through a
 * Reader from readerFor(): canRead() for one path, filter() for rows already
 * fetched, where() to push the same decision into SQL so a hidden row can
 * neither appear in a result nor eat a LIMIT. All three call decide().
 */
import { eq } from "drizzle-orm";
import { db } from "./db";
import * as schema from "./schema";
import { makeReader, type AccessRule, type Reader } from "./path-rules";

export { decide, makeReader, normalizePrefix, readableSql, ruleFor, underPrefix, type AccessRule, type Reader } from "./path-rules";

/** Every private-folder rule in a workspace with its member set — one round trip. */
export async function loadRules(orgId: string): Promise<AccessRule[]> {
  const rows = await db
    .select({ id: schema.pathAccess.id, prefix: schema.pathAccess.pathPrefix, userId: schema.pathAccessMember.userId })
    .from(schema.pathAccess)
    .leftJoin(schema.pathAccessMember, eq(schema.pathAccessMember.pathAccessId, schema.pathAccess.id))
    .where(eq(schema.pathAccess.organizationId, orgId));
  const byId = new Map<string, { id: string; prefix: string; members: Set<string> }>();
  for (const r of rows) {
    const rule = byId.get(r.id) ?? { id: r.id, prefix: r.prefix, members: new Set<string>() };
    if (r.userId) rule.members.add(r.userId);
    byId.set(r.id, rule);
  }
  return [...byId.values()];
}

/**
 * The batch entry point: load the workspace's rules once, then decide any
 * number of paths. Callers must already have established that `userId` is a
 * member of `orgId` — this only narrows team access, it never grants it.
 */
export async function readerFor(userId: string, orgId: string): Promise<Reader> {
  return makeReader(userId, orgId, await loadRules(orgId));
}

/** Single-path convenience over readerFor. */
export async function canRead(userId: string, orgId: string, path: string): Promise<boolean> {
  return (await readerFor(userId, orgId)).canRead(path);
}
