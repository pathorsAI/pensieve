import { and, eq } from "drizzle-orm";
import { db } from "./db";
import * as schema from "./schema";
import { readerFor } from "./path-access";

/**
 * Shares are served from their own origin so that a shared document — which is
 * author-supplied HTML executed verbatim — can never reach the app's cookies or
 * its member-gated APIs. Empty means "not configured": host separation is then
 * off (local dev). Production sets it in wrangler.jsonc.
 */
export const SHARE_HOST = (process.env.SHARE_HOST ?? "").toLowerCase();

export function shareUrl(token: string) {
  return SHARE_HOST ? `https://${SHARE_HOST}/s/${token}` : `/s/${token}`;
}

/** 160 bits from the CSPRNG — the token is the whole secret, so don't shorten it. */
export function newShareToken() {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Share-link operations, shared by the in-app Share button (/api/shares) and
 * the MCP tools, so both enforce the same rules: the caller must already be a
 * member of the workspace (checked by each caller), and inside a private folder
 * only the people on its list may see, create or revoke a link.
 */
export type ShareInfo = { id: string; path: string; url: string; createdAt: Date; expiresAt: Date | null };

/** Every live share in the workspace that this user may know about. */
export async function listShares(userId: string, orgId: string): Promise<ShareInfo[]> {
  const rows = await db
    .select({ id: schema.share.id, path: schema.share.documentPath,
      createdAt: schema.share.createdAt, expiresAt: schema.share.expiresAt })
    .from(schema.share)
    .where(eq(schema.share.organizationId, orgId));
  // The list names document paths, so shares inside a private folder are only
  // listed for the people on that folder's list.
  const reader = await readerFor(userId, orgId);
  return reader.filter(rows, (r) => r.path).map((r) => ({ ...r, url: shareUrl(r.id) }));
}

export type ShareFailure = { ok: false; error: "no such document" };

/**
 * Create the share link for one document, or return the one that already
 * exists. `path` is the extension-less absolute document path.
 */
export async function createShare(userId: string, orgId: string, path: string):
  Promise<{ ok: true; token: string; url: string; created: boolean } | ShareFailure> {
  // Inside a private folder only the people on its list may publish a share
  // link; anyone else gets the same answer as a missing document.
  const reader = await readerFor(userId, orgId);
  if (!reader.canRead(path)) return { ok: false, error: "no such document" };

  // only documents that exist may be shared — otherwise a typo mints a live
  // token pointing at a path a later sync could fill in
  const docs = await db.select({ id: schema.document.id }).from(schema.document)
    .where(and(eq(schema.document.organizationId, orgId), eq(schema.document.path, path))).limit(1);
  if (!docs.length) return { ok: false, error: "no such document" };

  const existing = await db.select({ id: schema.share.id }).from(schema.share)
    .where(and(eq(schema.share.organizationId, orgId), eq(schema.share.documentPath, path))).limit(1);
  if (existing.length) return { ok: true, token: existing[0].id, url: shareUrl(existing[0].id), created: false };

  const token = newShareToken();
  await db.insert(schema.share).values({
    id: token, organizationId: orgId, documentPath: path, visibility: "link", createdBy: userId,
  });
  return { ok: true, token, url: shareUrl(token), created: true };
}

/** Revoke a document's share link; the token dies with the row. */
export async function revokeShare(userId: string, orgId: string, path: string):
  Promise<{ ok: true; revoked: boolean } | ShareFailure> {
  const reader = await readerFor(userId, orgId);
  if (!reader.canRead(path)) return { ok: false, error: "no such document" };
  const gone = await db.delete(schema.share)
    .where(and(eq(schema.share.organizationId, orgId), eq(schema.share.documentPath, path)))
    .returning({ id: schema.share.id });
  return { ok: true, revoked: gone.length > 0 };
}

const TOKEN_RE = /^[a-f0-9]{40}$/;

export type ResolvedShare = {
  orgId: string; docPath: string;
  /** May the share's creator read this path? Assets the document pulls in from a private folder are checked with it. */
  creatorCanRead: (path: string) => boolean;
};

/**
 * Token -> document. Returns null for unknown, malformed or expired tokens
 * alike, so a probe cannot tell them apart.
 */
export async function resolveShare(token: string): Promise<ResolvedShare | null> {
  if (!TOKEN_RE.test(token)) return null;
  const rows = await db.select().from(schema.share).where(eq(schema.share.id, token)).limit(1);
  const row = rows[0];
  if (!row) return null;
  if (row.expiresAt && row.expiresAt.getTime() <= Date.now()) return null;
  // A link into a private folder stays live only while whoever created it is
  // still on that folder's list: making a folder private, or taking someone off
  // its list, quietly retires the links that were not theirs to keep.
  // A creator whose account is gone (createdBy null) can be on no list.
  const creator = await readerFor(row.createdBy ?? "", row.organizationId);
  if (!creator.canRead(row.documentPath)) return null;
  return { orgId: row.organizationId, docPath: row.documentPath, creatorCanRead: creator.canRead };
}

export const ASSET_EXT = /\.(css|js|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|pdf)$/i;

function normalize(path: string) {
  const out: string[] = [];
  for (const seg of path.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") out.pop();
    else out.push(seg);
  }
  return "/" + out.join("/");
}

/**
 * The asset paths a document actually references. The asset table is only
 * org-scoped, so without this a single share link would expose the whole
 * workspace's asset tree.
 */
export function referencedAssets(html: string, docPath: string): Set<string> {
  const dir = docPath.slice(0, docPath.lastIndexOf("/") + 1);
  const found = new Set<string>();
  for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const ref = m[1].split(/[#?]/)[0];
    if (!ref || !ASSET_EXT.test(ref)) continue;
    if (ref.startsWith("//") || /^[a-z][a-z0-9+.-]*:/i.test(ref)) continue;  // external
    found.add(ref.startsWith("/") ? normalize(ref) : normalize(dir + ref));
  }
  return found;
}

/**
 * Rewrites in-workspace references for the share origin: root-relative asset
 * refs get the share prefix, root-relative document links are defused. Links to
 * unshared documents must not survive — they would leak paths and 404 anyway.
 */
export function rewriteForShare(html: string, token: string) {
  return html.replaceAll(/(href|src)="(\/[^"]*)"/g, (whole, attr: string, ref: string) => {
    const bare = ref.split(/[#?]/)[0];
    if (ASSET_EXT.test(bare)) return `${attr}="/s/${token}/d${ref}"`;
    return attr === "href" ? `href="#" data-pnsv-unshared="1"` : whole;
  });
}
