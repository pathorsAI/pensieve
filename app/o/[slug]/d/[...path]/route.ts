import { and, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import * as schema from "@/lib/schema";
import { accessUrl, requireMember } from "@/lib/access";
import { readerFor } from "@/lib/path-access";
import { getDict } from "@/lib/i18n";
import { inline, mountDocFrame } from "@/lib/doc-client";
import { assetResponse, DOC_SANDBOX, frameUrl } from "@/lib/doc-frame";

const esc = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * The canonical URL of a document. The response is a page of ours holding the
 * document in an isolated frame (lib/doc-frame.ts) plus the toolbar back into
 * the workspace. Never put document HTML into this response: it runs on the
 * app's origin, with the reader's session.
 */
export async function GET(req: Request, ctx: { params: Promise<{ slug: string; path: string[] }> }) {
  const { slug, path } = await ctx.params;
  const access = await requireMember(slug);
  if (!access) {
    const url = new URL(req.url);
    return Response.redirect(new URL(accessUrl(url.pathname), url), 302);
  }
  const rawPath = "/" + path.map(decodeURIComponent).join("/");
  const docPath = rawPath.replace(/\.(html|md)$/, "");
  // Private folders: a path the reader may not see answers exactly like a
  // missing one, so probing cannot tell "private" from "absent".
  const reader = await readerFor(access.user.id, access.org.id);
  const assetRows = await db.select().from(schema.asset).where(and(
    eq(schema.asset.organizationId, access.org.id), eq(schema.asset.path, rawPath))).limit(1);
  if (assetRows.length) {
    return reader.canRead(rawPath) ? assetResponse(assetRows[0]) : new Response("not found", { status: 404 });
  }
  const rows = await db.select({ title: schema.document.title }).from(schema.document).where(and(
    eq(schema.document.organizationId, access.org.id), eq(schema.document.path, docPath))).limit(1);
  if (!rows.length || !reader.canRead(docPath)) return new Response("not found", { status: 404 });

  const { t } = await getDict();
  const src = await frameUrl(access.user.id, access.org, docPath);
  const mount = inline(function (o: Parameters<typeof mountDocFrame>[1]) {
    const w = globalThis as unknown as { pnsvMount: typeof mountDocFrame };
    w.pnsvMount(document.getElementById("doc")!, { ...o, hash: location.hash });
  }, { slug, src, title: rows[0].title, sandbox: DOC_SANDBOX, standalone: true });
  const home = `/o/${encodeURIComponent(slug)}`;

  const html = `<!DOCTYPE html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(rows[0].title)}</title>
<style>${PAGE_CSS}</style>
</head>
<body>
<div id="doc"></div>
<nav class="pnsv-bar" aria-label="Pensieve">
<a href="${esc(home)}" title="${esc(t.doc.workspaceHomeHint)}"><span class="pnsv-dot"></span><span class="pnsv-ws">${esc(access.org.name)}</span></a>
<span class="pnsv-sep"></span>
<a href="${esc(`${home}#${docPath}`)}" title="${esc(t.doc.openInWorkspaceHint)}"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>${esc(t.doc.openInWorkspace)}</a>
</nav>
<script>window.pnsvMount=(()=>{const __name=(f)=>f;return (${mountDocFrame.toString()})})()</script>
${mount}
</body>
</html>`;
  return new Response(html, { headers: {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  } });
}

const PAGE_CSS = `html,body{margin:0;height:100%;overflow:hidden;background:#fff}
@media (prefers-color-scheme:dark){html,body{background:#131211}}
#doc{height:100%}
.pnsv-bar{position:fixed;bottom:16px;left:16px;z-index:1;display:flex;align-items:stretch;max-width:calc(100vw - 32px);font:12.5px/1 -apple-system,BlinkMacSystemFont,'PingFang TC','Noto Sans TC',sans-serif;border-radius:999px;background:rgba(20,26,27,.88);color:#F1F2F0;box-shadow:0 2px 12px rgba(0,0,0,.18);-webkit-backdrop-filter:blur(8px);backdrop-filter:blur(8px);overflow:hidden}
.pnsv-bar a{color:inherit;text-decoration:none;display:flex;align-items:center;gap:8px;padding:8px 13px;min-width:0;transition:background .15s}
.pnsv-bar a:hover{background:rgba(255,255,255,.12)}
.pnsv-bar a:focus-visible{outline:2px solid #7FA8F0;outline-offset:-2px}
.pnsv-dot{width:7px;height:7px;border-radius:50%;background:#7FA8F0;box-shadow:0 0 0 3px rgba(127,168,240,.22);flex:none}
.pnsv-ws{font:11px/1 ui-monospace,Menlo,monospace;letter-spacing:.06em;max-width:20ch;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pnsv-sep{width:1px;background:rgba(255,255,255,.18);flex:none}
.pnsv-bar svg{width:14px;height:14px;flex:none}
@media (prefers-color-scheme:dark){.pnsv-bar{background:rgba(40,48,52,.9);color:#E4E8E7}}
@media (max-width:560px){.pnsv-ws{display:none}}
@media print{.pnsv-bar{display:none}}`;
