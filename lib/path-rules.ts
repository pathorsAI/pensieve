/**
 * The pure half of lib/path-access.ts: the access decision itself and its SQL
 * mirror, free of any database handle so it can be unit tested on its own.
 * Import from lib/path-access.ts everywhere else.
 */
import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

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
  const space = sql` `;
  return sql`(case ${sql.join(arms, space)} else true end)`;
}

export type Reader = {
  userId: string;
  orgId: string;
  canRead(path: string): boolean;
  /**
   * May a page showing `from` also carry `path`? Documents run scripts, so
   * whatever a page carries is in its author's hands: on top of canRead, `path`
   * must be readable by everyone who can read `from`.
   */
  canReadFrom(from: string, path: string): boolean;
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
    canReadFrom: (from, path) => {
      if (!decide(path, rules, userId)) return false;
      const inner = ruleFor(path, rules);
      if (!inner) return true;
      const outer = ruleFor(from, rules);
      return !!outer && [...outer.members].every((m) => inner.members.has(m));
    },
    isPrivate: (path) => ruleFor(path, rules) !== null,
    filter: (rows, pathOf) => rows.filter((r) => decide(pathOf(r), rules, userId)),
    where: (pathCol) => readableSql(rules, userId, pathCol),
  };
}

