/**
 * Document isolation, server side.
 *
 * Documents are author-written HTML whose scripts run in a reader's browser,
 * and one person can belong to several workspaces that do not trust each other.
 * So a document never runs on the app's origin. /o/<slug>/d/<path> is a host
 * page of ours; the document is loaded from /v/<token>/d/<path> on SHARE_HOST
 * into a sandbox without allow-same-origin, twice over: the iframe attribute,
 * and a CSP header that still holds when the URL is opened directly. Its origin
 * is opaque, so it has no session, reads no API response, and cannot reach into
 * another document's window.
 *
 * An opaque origin sends no session cookie either, so the frame authenticates
 * with a signed token in the path, where relative image and CSS references keep
 * it. The document's own script can read that token. It is therefore a
 * capability for exactly one document plus the assets everyone who may read
 * that document may read; membership and private folders are re-checked live on
 * every request.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "./db";
import * as schema from "./schema";
import { readerFor, type Reader } from "./path-access";
import { ASSET_EXT, SHARE_HOST } from "./share";
import { docScript, inline, storageShim, type RelatedDoc } from "./doc-client";

export const DOC_SANDBOX =
  "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals allow-downloads";
export const DOC_CSP = `sandbox ${DOC_SANDBOX}`;

const BUCKET = 5 * 60;          // tokens are minted per 5 min window, so reopening a document reuses cached images
const DOC_TTL = 10 * 60;        // the page itself loads at once
const ASSET_TTL = 8 * 60 * 60;  // lazy images load for as long as the tab is being read

type Claims = { o: string; s: string; u: string; p: string; i: number };

const b64url = (b: Uint8Array) =>
  btoa(String.fromCodePoint(...b)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const unb64url = (s: string) =>
  Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.codePointAt(0)!);

async function key() {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error("BETTER_AUTH_SECRET is not set");
  return crypto.subtle.importKey("raw", new TextEncoder().encode(`pensieve:doc-frame:v1:${secret}`),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");
const now = () => Math.floor(Date.now() / 1000);

/** URL of the isolated frame for a document the caller has already been cleared to read. */
export async function frameUrl(userId: string, org: { id: string; slug: string }, path: string): Promise<string> {
  const t = now();
  const claims: Claims = { o: org.id, s: org.slug, u: userId, p: path, i: t - (t % BUCKET) };
  const body = b64url(new TextEncoder().encode(JSON.stringify(claims)));
  const sig = await crypto.subtle.sign("HMAC", await key(), new TextEncoder().encode(body));
  const rel = `/v/${body}.${b64url(new Uint8Array(sig))}/d${encodePath(path)}`;
  if (!SHARE_HOST) return rel;
  const u = new URL(process.env.BETTER_AUTH_URL ?? "https://localhost");
  u.host = SHARE_HOST;
  return u.origin + rel;
}

async function verify(token: string): Promise<(Claims & { age: number }) | null> {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  try {
    if (!await crypto.subtle.verify("HMAC", await key(), unb64url(sig), new TextEncoder().encode(body))) return null;
    const c = JSON.parse(new TextDecoder().decode(unb64url(body))) as Claims;
    const age = now() - c.i;
    return age >= 0 && age <= ASSET_TTL ? { ...c, age } : null;
  } catch { return null; }
}

/** Token -> document + a live reader, or null. Someone removed from the workspace loses access at once. */
async function resolveFrame(token: string) {
  const c = await verify(token);
  if (!c) return null;
  const m = await db.select({ id: schema.member.id }).from(schema.member)
    .where(and(eq(schema.member.organizationId, c.o), eq(schema.member.userId, c.u))).limit(1);
  if (!m.length) return null;
  const reader = await readerFor(c.u, c.o);
  return reader.canRead(c.p) ? { ...c, reader } : null;
}

/**
 * The documents around this one that its page may name. The document's script can
 * read whatever is put in the page, so private neighbours are left out unless
 * everyone who can read this document can read them too. The workspace sidebar,
 * which is ours, still lists them.
 */
async function related(orgId: string, path: string, links: string[], reader: Reader) {
  const cols = { path: schema.document.path, title: schema.document.title };
  const inOrg = eq(schema.document.organizationId, orgId);
  const [outs, ins] = await Promise.all([
    links.length ? db.select(cols).from(schema.document).where(and(inOrg, inArray(schema.document.path, links))) : [],
    db.select(cols).from(schema.document).where(and(inOrg, sql`${schema.document.links} @> ${JSON.stringify([path])}::jsonb`)),
  ]);
  const ok = (d: RelatedDoc) => d.path !== path && reader.canReadFrom(path, d.path);
  return { outs: outs.filter(ok), ins: ins.filter(ok) };
}

/** Root-relative references: documents to their app URL, assets to the signed prefix. */
export function rewriteForFrame(html: string, o: { slug: string; appOrigin: string; base: string }) {
  return html.replaceAll(/(href|src)="(\/(?!\/)[^"]*)"/g, (whole, attr: string, ref: string) => {
    const cut = ref.search(/[?#]/);
    const path = cut < 0 ? ref : ref.slice(0, cut);
    const rest = ref.slice(path.length);
    if (ASSET_EXT.test(path)) return `${attr}="${o.base}${ref}"`;
    if (attr === "src" || path === "/") return whole;
    if (path.startsWith("/o/")) return `href="${o.appOrigin}${ref}"`;
    return `href="${o.appOrigin}/o/${o.slug}/d${path.replace(/\.(html|md)$/, "")}${rest}"`;
  });
}

/** Puts the storage stand-in before any script of the document, and ours after its content. */
export function injectScripts(html: string, first: string, last: string) {
  const head = /<head(?:\s[^>]*)?>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const at = head ? head.index + head[0].length : 0;
  const out = html.slice(0, at) + first + html.slice(at);
  const end = out.lastIndexOf("</body>");
  return end < 0 ? out + last : out.slice(0, end) + last + out.slice(end);
}

const miss = () => new Response("not found", { status: 404, headers: {
  "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "content-security-policy": DOC_CSP } });

/** GET /v/<token>/d/<path> */
export async function serveFrame(req: Request, token: string, segments: string[]): Promise<Response> {
  const f = await resolveFrame(token);
  if (!f) return miss();
  const rawPath = "/" + segments.map(decodeURIComponent).join("/");

  if (rawPath !== f.p) {
    if (!f.reader.canReadFrom(f.p, rawPath)) return miss();
    const rows = await db.select().from(schema.asset).where(and(
      eq(schema.asset.organizationId, f.o), eq(schema.asset.path, rawPath))).limit(1);
    return rows.length ? assetResponse(rows[0], { "access-control-allow-origin": "*" }) : miss();
  }

  if (f.age > DOC_TTL) return miss();
  const rows = await db.select({ html: schema.document.html, links: schema.document.links }).from(schema.document)
    .where(and(eq(schema.document.organizationId, f.o), eq(schema.document.path, f.p))).limit(1);
  if (!rows.length) return miss();

  const appOrigin = SHARE_HOST ? new URL(process.env.BETTER_AUTH_URL ?? req.url).origin : new URL(req.url).origin;
  const base = `/v/${token}/d`;
  const { outs, ins } = await related(f.o, f.p, rows[0].links, f.reader);
  const html = injectScripts(rewriteForFrame(rows[0].html, { slug: f.s, appOrigin, base }),
    inline(storageShim, appOrigin), inline(docScript, { slug: f.s, appOrigin, base, outs, ins }));
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": DOC_CSP,
    "x-content-type-options": "nosniff",
    // the URL is a credential: keep it out of requests to other sites
    "referrer-policy": "no-referrer",
  } });
}

/**
 * An uploaded file. SVG can carry script, so files get the document sandbox as
 * well for when one is opened directly. PDFs run no script on our origin, and
 * Chrome's viewer refuses to open inside a sandbox.
 */
export function assetResponse(a: { data: string; contentType: string }, extra: Record<string, string> = {}) {
  const bytes = Uint8Array.from(atob(a.data), (c) => c.codePointAt(0)!);
  return new Response(bytes, { headers: {
    "content-type": a.contentType,
    "cache-control": "private, max-age=300",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    ...(a.contentType === "application/pdf" ? {} : { "content-security-policy": DOC_CSP }),
    ...extra,
  } });
}
