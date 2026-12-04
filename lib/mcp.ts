import { and, eq, inArray, like, sql } from "drizzle-orm";
import { db } from "./db";
import * as schema from "./schema";
import { searchDocuments } from "./search";
import { memberWorkspaces, requireMemberOf, type Workspace } from "./access";
import { readerFor } from "./path-access";
import { createShare, listShares, revokeShare } from "./share";

const BASE = process.env.BETTER_AUTH_URL ?? "http://localhost:3000";
const BODY_CAP = 40_000;

/** Expected, user-facing failures. Anything else is a bug and gets a generic message. */
export class ToolError extends Error {}

export type ToolContext = { userId: string };

export type Tool = {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  run: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
};

const docUrl = (slug: string, path: string) => `${BASE}/o/${slug}/d${path}`;

/** Share URLs are absolute in production (SHARE_HOST); in local dev they are origin-relative. */
const absolute = (url: string) => (url.startsWith("/") ? `${BASE}${url}` : url);

/** Documents are keyed by extension-less absolute paths; accept the sloppy forms too. */
function normalizePath(raw: string): string {
  // Runs of slashes are already collapsed, so the trailing check needs no quantifier to backtrack over.
  const s = ("/" + String(raw).trim()).replaceAll(/\/+/g, "/").replace(/\.(html|md)$/i, "").replace(/\/$/, "");
  return s || "/";
}

const likeEscape = (s: string) => s.replaceAll(/[%_\\]/g, (m) => "\\" + m);

function str(args: Record<string, unknown>, key: string): string | undefined {
  const v = args[key];
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v !== "string") throw new ToolError(`\`${key}\` must be a string`);
  return v;
}

function int(args: Record<string, unknown>, key: string, fallback: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return fallback;
  const n = typeof v === "number" ? v : Number(v);
  if (!Number.isFinite(n)) throw new ToolError(`\`${key}\` must be a number`);
  return Math.min(max, Math.max(1, Math.trunc(n)));
}

/**
 * Never trust a slug off the wire: an explicit workspace is checked against the
 * member table, an omitted one only resolves when there is exactly one choice.
 */
async function resolveWorkspace(ctx: ToolContext, slug?: string): Promise<Workspace> {
  if (slug) {
    const ws = await requireMemberOf(ctx.userId, slug);
    if (!ws) throw new ToolError(`No workspace \`${slug}\` you are a member of.`);
    return ws;
  }
  const all = await memberWorkspaces(ctx.userId);
  if (!all.length) throw new ToolError("You are not a member of any workspace yet.");
  if (all.length > 1) {
    throw new ToolError(
      `Several workspaces available — pass \`workspace\` with one of: ${all.map((w) => w.slug).join(", ")}`,
    );
  }
  return all[0];
}

const fmtMeta = (d: { date: string | null; tags: string[] }) =>
  [d.date, d.tags.length ? d.tags.map((t) => `#${t}`).join(" ") : null].filter(Boolean).join("  ");

type DocRow = { path: string; title: string; date: string | null; tags: string[] };

/** One document as a listing entry: heading, optional meta, optional snippet, canonical URL. */
function fmtEntry(slug: string, d: DocRow, snippet?: string): string {
  const meta = fmtMeta(d);
  return [
    `${d.title}  [${d.path}]`,
    meta ? `  ${meta}` : null,
    snippet === undefined ? null : `  ${snippet}`,
    `  ${docUrl(slug, d.path)}`,
  ].filter(Boolean).join("\n");
}

const workspaceArg = {
  type: "string",
  description: "Workspace slug. Optional when the user has exactly one workspace.",
};

/** The two path-addressed tools take the same arguments and differ only in how they describe `path`. */
const pathInputSchema = (pathDescription: string) => ({
  type: "object",
  properties: { workspace: workspaceArg, path: { type: "string", description: pathDescription } },
  required: ["path"],
  additionalProperties: false,
});

/** Order matters: `path` is checked before the workspace, so a missing path outranks an ambiguous workspace. */
async function resolveDocArgs(
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ ws: Workspace; path: string }> {
  const raw = str(args, "path");
  if (!raw) throw new ToolError("`path` is required");
  const path = normalizePath(raw);
  const ws = await resolveWorkspace(ctx, str(args, "workspace"));
  return { ws, path };
}

export const tools: Tool[] = [
  {
    name: "list_workspaces",
    title: "List workspaces",
    description:
      "List every Pensieve workspace the signed-in user belongs to, with its slug, display name and document count. " +
      "Call this first when you do not know which workspace to search, or when another tool reports an ambiguous workspace.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    async run(_args, ctx) {
      const all = await memberWorkspaces(ctx.userId);
      if (!all.length) return "You are not a member of any workspace yet.";
      // Counts include only what the user can read: a private folder must not
      // show up even as a number.
      const counts = await Promise.all(all.map(async (w) => {
        const reader = await readerFor(ctx.userId, w.id);
        const [row] = await db
          .select({ n: sql<number>`count(*)::int` })
          .from(schema.document)
          .where(and(eq(schema.document.organizationId, w.id), reader.where(schema.document.path)));
        return [w.id, row?.n ?? 0] as const;
      }));
      const byOrg = new Map<string, number>(counts);
      return all
        .map((w) => {
          const n = byOrg.get(w.id) ?? 0;
          return `${w.slug} — ${w.name} (${n} documents)\n  ${BASE}/o/${w.slug}`;
        })
        .join("\n");
    },
  },
  {
    name: "search_documents",
    title: "Search documents",
    description:
      "Full-text + fuzzy search across a workspace's documents, ranked by relevance (titles outrank passing mentions). " +
      "Returns a snippet per hit plus the document path to feed into read_document. Works for English and Chinese queries. " +
      "Use this to find material; use read_document to actually read it.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceArg,
        query: { type: "string", description: "Search terms. Plain words, not a boolean expression." },
        limit: { type: "integer", description: "Maximum hits to return (default 10, max 50)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async run(args, ctx) {
      const query = str(args, "query");
      if (!query) throw new ToolError("`query` is required");
      const ws = await resolveWorkspace(ctx, str(args, "workspace"));
      const hits = await searchDocuments(await readerFor(ctx.userId, ws.id), query, { limit: int(args, "limit", 10, 50) });
      if (!hits.length) return `No documents in ${ws.slug} match "${query}".`;
      return hits.map((h) => fmtEntry(ws.slug, h, h.snippet)).join("\n\n");
    },
  },
  {
    name: "read_document",
    title: "Read a document",
    description:
      "Return the full plain text of one document, addressed by the path that search_documents / list_documents report. " +
      "A leading slash and an .html/.md suffix are both optional. Long documents are truncated and say so.",
    inputSchema: pathInputSchema('Document path, e.g. "/meetings/2026-08-18-retro".'),
    async run(args, ctx) {
      const { ws, path } = await resolveDocArgs(args, ctx);
      const rows = await db
        .select()
        .from(schema.document)
        .where(and(eq(schema.document.organizationId, ws.id), eq(schema.document.path, path)))
        .limit(1);
      // A private document the user cannot read answers exactly like a missing one.
      const reader = await readerFor(ctx.userId, ws.id);
      if (!rows.length || !reader.canRead(path)) {
        throw new ToolError(`No document at \`${path}\` in ${ws.slug}. Try search_documents or list_documents.`);
      }
      const d = rows[0];
      const body = d.text.length > BODY_CAP ? d.text.slice(0, BODY_CAP) : d.text;
      const truncated = d.text.length > BODY_CAP
        ? `\n\n[truncated: showing the first ${BODY_CAP} of ${d.text.length} characters]`
        : "";
      const head = [d.title, fmtMeta(d), docUrl(ws.slug, d.path)].filter(Boolean).join("\n");
      return `${head}\n\n${body}${truncated}`;
    },
  },
  {
    name: "list_documents",
    title: "Browse documents",
    description:
      "Browse a workspace's document tree, newest first. Filter by path prefix (a folder) and/or by tag. " +
      "Use this to see what exists before searching, or to enumerate a folder such as /meetings.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceArg,
        prefix: { type: "string", description: 'Path prefix to restrict to, e.g. "/meetings".' },
        tag: { type: "string", description: "Only documents carrying this tag." },
        limit: { type: "integer", description: "Maximum documents to return (default 50, max 200)." },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const ws = await resolveWorkspace(ctx, str(args, "workspace"));
      const prefix = str(args, "prefix");
      const tag = str(args, "tag");
      const reader = await readerFor(ctx.userId, ws.id);
      const where = [eq(schema.document.organizationId, ws.id), reader.where(schema.document.path)];
      if (prefix) where.push(like(schema.document.path, `${likeEscape(normalizePath(prefix))}%`));
      if (tag) where.push(sql`${schema.document.tags} @> ${JSON.stringify([tag])}::jsonb`);
      const rows = await db
        .select({ path: schema.document.path, title: schema.document.title, date: schema.document.date, tags: schema.document.tags })
        .from(schema.document)
        .where(and(...where))
        .orderBy(sql`${schema.document.date} desc nulls last`, schema.document.path)
        .limit(int(args, "limit", 50, 200));
      const underPrefix = prefix ? ` under ${prefix}` : "";
      const taggedWith = tag ? ` tagged #${tag}` : "";
      if (!rows.length) return `No documents in ${ws.slug}${underPrefix}${taggedWith}.`;
      return rows.map((r) => fmtEntry(ws.slug, r)).join("\n\n");
    },
  },
  {
    name: "related_documents",
    title: "Neighbours in the link graph",
    description:
      "Walk Pensieve's link graph one hop from a document: the documents it links to, and the documents that link back to it. " +
      "Use it after read_document to pick up the surrounding context a search query would have missed.",
    inputSchema: pathInputSchema("Document path to walk from."),
    async run(args, ctx) {
      const { ws, path } = await resolveDocArgs(args, ctx);
      const reader = await readerFor(ctx.userId, ws.id);
      const self = await db
        .select({ links: schema.document.links, title: schema.document.title })
        .from(schema.document)
        .where(and(eq(schema.document.organizationId, ws.id), eq(schema.document.path, path)))
        .limit(1);
      if (!self.length || !reader.canRead(path)) throw new ToolError(`No document at \`${path}\` in ${ws.slug}.`);

      // Neighbours in a private folder the user cannot read are left out
      // entirely: not listed, not titled, not even reported as unresolved.
      const outPaths = [...new Set(self[0].links.map(normalizePath))].filter((p) => p !== path && reader.canRead(p));
      const out = outPaths.length
        ? await db
            .select({ path: schema.document.path, title: schema.document.title })
            .from(schema.document)
            .where(and(
              eq(schema.document.organizationId, ws.id),
              inArray(schema.document.path, outPaths),
              reader.where(schema.document.path),
            ))
        : [];
      const back = await db
        .select({ path: schema.document.path, title: schema.document.title })
        .from(schema.document)
        .where(and(
          eq(schema.document.organizationId, ws.id),
          sql`${schema.document.links} @> ${JSON.stringify([path])}::jsonb`,
          reader.where(schema.document.path),
        ));

      const known = new Set(out.map((o) => o.path));
      const dangling = outPaths.filter((p) => !known.has(p));
      const block = (label: string, rows: { path: string; title: string }[]) =>
        rows.length ? `${label}:\n` + rows.map((r) => `  ${r.title}  [${r.path}]\n    ${docUrl(ws.slug, r.path)}`).join("\n") : null;

      const parts = [
        `${self[0].title}  [${path}]`,
        block("links to", out),
        block("linked from", back.filter((b) => b.path !== path)),
        dangling.length ? `unresolved links: ${dangling.join(", ")}` : null,
      ].filter(Boolean);
      return parts.length > 1 ? parts.join("\n\n") : `${self[0].title} [${path}] has no neighbours in the link graph.`;
    },
  },
  {
    name: "share_document",
    title: "Create a public share link",
    description:
      "Create the public share link for one document — the same link the Share button in the Pensieve app creates. " +
      "Anyone holding the URL can read the document without signing in, so only use this when the user asked to share it " +
      "with someone outside the workspace. Returns the existing link if the document is already shared. " +
      "Revoke it with revoke_share.",
    inputSchema: pathInputSchema('Document path to share, e.g. "/clients/acme/proposal".'),
    async run(args, ctx) {
      const { ws, path } = await resolveDocArgs(args, ctx);
      const r = await createShare(ctx.userId, ws.id, path);
      if (!r.ok) throw new ToolError(`No document at \`${path}\` in ${ws.slug}. Try search_documents or list_documents.`);
      const what = r.created ? "Created a public share link" : "Already shared";
      return `${what} for [${path}] in ${ws.slug}. Anyone with this URL can read it, no sign-in:\n${absolute(r.url)}`;
    },
  },
  {
    name: "list_shares",
    title: "List public share links",
    description:
      "List the live public share links in a workspace (document path, URL, creation date). " +
      "Pass `path` to check whether one document is shared.",
    inputSchema: {
      type: "object",
      properties: {
        workspace: workspaceArg,
        path: { type: "string", description: "Only the share for this document path." },
      },
      additionalProperties: false,
    },
    async run(args, ctx) {
      const ws = await resolveWorkspace(ctx, str(args, "workspace"));
      const raw = str(args, "path");
      const only = raw ? normalizePath(raw) : undefined;
      const rows = (await listShares(ctx.userId, ws.id)).filter((r) => !only || r.path === only);
      if (!rows.length) return only ? `[${only}] in ${ws.slug} is not shared.` : `No public share links in ${ws.slug}.`;
      return rows
        .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .map((r) => {
          const expires = r.expiresAt ? `, expires ${r.expiresAt.toISOString().slice(0, 10)}` : "";
          return `[${r.path}]  shared ${r.createdAt.toISOString().slice(0, 10)}${expires}\n  ${absolute(r.url)}`;
        })
        .join("\n\n");
    },
  },
  {
    name: "revoke_share",
    title: "Revoke a public share link",
    description:
      "Revoke a document's public share link, like \"取消分享\" in the app. The old URL stops working immediately; " +
      "sharing again later mints a new URL.",
    inputSchema: pathInputSchema("Document path whose share link to revoke."),
    async run(args, ctx) {
      const { ws, path } = await resolveDocArgs(args, ctx);
      const r = await revokeShare(ctx.userId, ws.id, path);
      if (!r.ok) throw new ToolError(`No document at \`${path}\` in ${ws.slug}.`);
      return r.revoked ? `Revoked the share link for [${path}] in ${ws.slug}.` : `[${path}] in ${ws.slug} was not shared.`;
    },
  },
];

const byName = new Map(tools.map((t) => [t.name, t]));

/** MCP `tools/list` payload. */
export const toolDescriptors = tools.map((t) => ({
  name: t.name,
  title: t.title,
  description: t.description,
  inputSchema: t.inputSchema,
}));

/** Runs a tool, mapping failures to an MCP tool result rather than a transport error. */
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolContext,
): Promise<{ content: { type: "text"; text: string }[]; isError?: true }> {
  const tool = byName.get(name);
  if (!tool) return { content: [{ type: "text", text: `Unknown tool \`${name}\`.` }], isError: true };
  try {
    return { content: [{ type: "text", text: await tool.run(args, ctx) }] };
  } catch (e) {
    if (e instanceof ToolError) return { content: [{ type: "text", text: e.message }], isError: true };
    console.error("[mcp]", name, e);
    return { content: [{ type: "text", text: `Tool \`${name}\` failed.` }], isError: true };
  }
}
