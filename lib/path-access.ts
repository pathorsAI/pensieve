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
import { eq, sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { db } from "./db";
import * as schema from "./schema";

export type AccessRule = { id: string; prefix: string; members: ReadonlySet<string> };

/** True when `path` is `prefix` itself or lies under it — segment-wise, so /core never covers /corex. */
export function underPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(prefix + "/");
}

/** The rule governing a path: the longest matching prefix, or null (team-visible). */
export function ruleFor(path: string, rules: readonly AccessRule[]): AccessRule | null {
  let best: AccessRule | null = null;
  for (const r of rules) {
    if (underPrefix(path, r.prefix) && (!best || r.prefix.length > best.prefix.length)) best = r;
  }
  return best;
}

/** The access decision. Everything else in this file is plumbing around it. */
export function decide(path: string, rules: readonly AccessRule[], userId: string): boolean {
  const rule = ruleFor(path, rules);
  return !rule || rule.members.has(userId);
}

/**
 * Canonical form of a folder prefix typed by an admin: leading slash, no
 * trailing slash, no empty / "." / ".." segments. Returns null for anything
 * that is not a usable folder — including "/", which would make the whole
 * workspace private and is better done by not inviting people.
 */
export function normalizePrefix(raw: string): string | null {
  const segs = String(raw ?? "").trim().split("/").filter(Boolean);
  if (!segs.length) return null;
  if (segs.some((s) => s === "." || s === ".." || s.trim() !== s)) return null;
  return "/" + segs.join("/");
}

/**
 * SQL boolean equivalent of decide() for a path column. Rules are matched
 * longest first, so the first WHEN that fires is the governing rule. The rule
 * set is small (a handful per workspace) and already in memory, so it is
 * inlined as parameters rather than joined.
 */
export function readableSql(rules: readonly AccessRule[], userId: string, pathCol: AnyPgColumn | SQL): SQL {
  if (!rules.length) return sql`true`;
  const ordered = [...rules].sort((a, b) => b.prefix.length - a.prefix.length);
  const arms = ordered.map((r) =>
    sql`when (${pathCol} = ${r.prefix} or starts_with(${pathCol}, ${r.prefix + "/"})) then ${sql.raw(r.members.has(userId) ? "true" : "false")}`);
  return sql`(case ${sql.join(arms, sql` `)} else true end)`;
}

export type Reader = {
  userId: string;
  orgId: string;
  canRead(path: string): boolean;
  /** Whether a path sits under any private rule (for the lock icon). Only meaningful for paths the caller can read. */
  isPrivate(path: string): boolean;
  filter<T>(rows: readonly T[], pathOf: (row: T) => string): T[];
  where(pathCol: AnyPgColumn | SQL): SQL;
};

export function makeReader(userId: string, orgId: string, rules: readonly AccessRule[]): Reader {
  return {
    userId,
    orgId,
    canRead: (path) => decide(path, rules, userId),
    isPrivate: (path) => ruleFor(path, rules) !== null,
    filter: (rows, pathOf) => rows.filter((r) => decide(pathOf(r), rules, userId)),
    where: (pathCol) => readableSql(rules, userId, pathCol),
  };
}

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
