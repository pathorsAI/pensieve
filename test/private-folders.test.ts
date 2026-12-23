/**
 * Private folders, end to end through every read path.
 *
 * Workspace "acme" has a private folder /core listed for owner + alice. Bob is
 * a workspace member who is NOT on the list: every endpoint must hand him
 * neither the content, nor the title, nor a snippet, nor a graph node or edge
 * of anything under /core. Workspace "plain" holds the same documents with no
 * rule at all, and must behave exactly as before.
 */
// @ts-ignore Bun exposes this module at runtime; the app intentionally does not ship Bun's ambient types.
import { beforeAll, describe, expect, test } from "bun:test";

const { db, signInAs } = await import("./harness");
const schema = await import("../lib/schema");
const { NextRequest } = await import("next/server");
const docRoute = await import("../app/o/[slug]/d/[...path]/route");
const searchRoute = await import("../app/api/search/route");
const graphRoute = await import("../app/api/graph/route");
const sharesRoute = await import("../app/api/shares/route");
const pathAccessRoute = await import("../app/api/path-access/route");
const shareDocRoute = await import("../app/s/[token]/d/[...path]/route");
const shareLanding = await import("../app/s/[token]/route");
const frameRoute = await import("../app/v/[token]/d/[...path]/route");
const docFrameApi = await import("../app/api/doc-frame/route");
const { callTool } = await import("../lib/mcp");
const { resolveShare } = await import("../lib/share");

const owner = { id: "u-owner", name: "Olivia Owner", email: "owner@acme.test" };
const alice = { id: "u-alice", name: "Alice Listed", email: "alice@acme.test" };
const bob = { id: "u-bob", name: "Bob Unlisted", email: "bob@acme.test" };
const outsider = { id: "u-out", name: "Out Sider", email: "out@else.test" };

// Every string that identifies private material. None may appear in anything Bob receives.
const SECRETS = ["Salary bands", "薪資級距", "payroll", "/core/salary", "Hiring handbook", "/core/handbook", "chart.png"];

const B64_PNG = btoa("\x89PNG fake");

async function seedWorkspace(orgId: string, slug: string) {
  await db.insert(schema.organization).values({ id: orgId, name: slug.toUpperCase(), slug });
  await db.insert(schema.member).values([
    { id: `${orgId}-m1`, organizationId: orgId, userId: owner.id, role: "owner" },
    { id: `${orgId}-m2`, organizationId: orgId, userId: alice.id, role: "member" },
    { id: `${orgId}-m3`, organizationId: orgId, userId: bob.id, role: "member" },
  ]);
  const doc = (path: string, title: string, text: string, links: string[] = [], date = "2026-11-01") => ({
    id: `${orgId}${path}`, organizationId: orgId, path, title, date, tags: ["zebra-tag"], links,
    html: `<html><body><h1>${title}</h1><p>${text}</p><img src="/core/chart.png"></body></html>`, text,
  });
  await db.insert(schema.document).values([
    doc("/core/salary", "Salary bands 2027 薪資級距", "zebra quarterly payroll numbers 斑馬 confidential", ["/notes/public"]),
    doc("/core/handbook", "Hiring handbook", "zebra hiring rubric", ["/notes/public"]),
    doc("/notes/public", "Public zebra notes", "zebra notes for the whole team 斑馬", ["/core/salary", "/corex/note"], "2026-10-01"),
    doc("/corex/note", "Corex note", "zebra corex is not core", ["/notes/public"], "2026-09-01"),
  ]);
  await db.insert(schema.asset).values([
    { id: `${orgId}-a1`, organizationId: orgId, path: "/core/chart.png", contentType: "image/png", data: B64_PNG, source: "test" },
    { id: `${orgId}-a2`, organizationId: orgId, path: "/notes/style.css", contentType: "text/css", data: btoa("body{}"), source: "test" },
  ]);
}

const req = (url: string, init?: RequestInit) => new NextRequest(new URL(url, "http://localhost:3000"), init as never);
const json = (method: string, url: string, body: unknown) =>
  req(url, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

async function getDoc(slug: string, path: string) {
  const parts = path.split("/").filter(Boolean);
  return docRoute.GET(req(`/o/${slug}/d${path}`), { params: Promise.resolve({ slug, path: parts }) });
}
const frameSrc = async (slug: string, path: string) =>
  docFrameApi.GET(req(`/api/doc-frame?${new URLSearchParams({ org: slug, path })}`));
/** What the reader's browser puts in the isolated frame: `at` swaps in another path under the same token. */
async function getFrame(slug: string, path: string, at = path) {
  const { src } = await (await frameSrc(slug, path)).json() as { src: string };
  const token = new URL(src).pathname.split("/")[2];
  return frameRoute.GET(req(`/v/${token}/d${at}`), { params: Promise.resolve({ token, path: at.split("/").filter(Boolean) }) });
}
async function search(slug: string, q: string, extra = "") {
  const r = await searchRoute.GET(req(`/api/search?org=${slug}&q=${encodeURIComponent(q)}${extra}`));
  return { status: r.status, text: await r.text() };
}
async function graph(slug: string) {
  const r = await graphRoute.GET(req(`/api/graph?org=${slug}`));
  const text = await r.text();
  return { text, body: JSON.parse(text) as { nodes: { id: string; private?: boolean }[]; edges: { from: string; to: string }[] } };
}
async function mcp(userId: string, name: string, args: Record<string, unknown>) {
  const r = await callTool(name, args, { userId });
  return { text: r.content[0].text, isError: !!r.isError };
}
const expectNoSecrets = (s: string) => { for (const x of SECRETS) expect(s).not.toContain(x); };

beforeAll(async () => {
  await db.insert(schema.user).values([owner, alice, bob, outsider]);
  await seedWorkspace("org-acme", "acme");
  await seedWorkspace("org-plain", "plain");
  // the rule under test is created through the settings API, as an admin would
  signInAs(owner);
  const r = await pathAccessRoute.POST(json("POST", "/api/path-access?org=acme", { prefix: "core/", userIds: [owner.id, alice.id] }));
  expect(r.status).toBe(200);
});

describe("document + asset route", () => {
  test("unlisted member gets the same 404 as a missing page, for docs and assets", async () => {
    signInAs(bob);
    for (const p of ["/core/salary", "/core/salary.html", "/core/handbook", "/core/chart.png"]) {
      const r = await getDoc("acme", p);
      expect(r.status).toBe(404);
      expectNoSecrets(await r.text());
      expect((await frameSrc("acme", p)).status).toBe(404);
    }
    const missing = await getDoc("acme", "/core/does-not-exist");
    expect(missing.status).toBe(404);
  });

  test("segment-wise prefix: /corex is not under /core", async () => {
    signInAs(bob);
    const r = await getDoc("acme", "/corex/note");
    expect(r.status).toBe(200);
    expect(await (await getFrame("acme", "/corex/note")).text()).toContain("zebra corex is not core");
  });

  test("listed member reads docs and assets normally", async () => {
    signInAs(alice);
    const d = await getDoc("acme", "/core/salary");
    expect(d.status).toBe(200);
    expect(await (await getFrame("acme", "/core/salary")).text()).toContain("zebra quarterly payroll");
    expect((await getFrame("acme", "/core/salary", "/core/chart.png")).status).toBe(200);
    const a = await getDoc("acme", "/core/chart.png");
    expect(a.status).toBe(200);
    expect(a.headers.get("content-type")).toBe("image/png");
  });

  test("no rule: everything stays team-visible", async () => {
    signInAs(bob);
    expect((await getDoc("plain", "/core/salary")).status).toBe(200);
    expect((await getDoc("plain", "/core/chart.png")).status).toBe(200);
  });
});

describe("document frame", () => {
  test("a team document carries no private title or file, even for a listed reader", async () => {
    signInAs(alice);
    const html = await (await getFrame("acme", "/notes/public")).text();
    expect(html).toContain("Corex note");  // team neighbours stay
    expectNoSecrets(html.replaceAll("/core/chart.png", ""));  // the document's own <img>
    expect((await getFrame("acme", "/notes/public", "/core/chart.png")).status).toBe(404);
    expect((await getFrame("acme", "/notes/public", "/notes/style.css")).status).toBe(200);
  });

  test("a private document still lists its neighbours", async () => {
    signInAs(alice);
    const html = await (await getFrame("acme", "/core/salary")).text();
    expect(html).toContain("Public zebra notes");
  });

  test("a token opens its own document only, and dies with membership or the list", async () => {
    signInAs(alice);
    expect((await getFrame("acme", "/notes/public", "/core/salary")).status).toBe(404);
    expect((await getFrame("acme", "/notes/public", "/corex/note")).status).toBe(404);
    const { src } = await (await frameSrc("acme", "/core/salary")).json() as { src: string };
    const token = new URL(src).pathname.split("/")[2];
    const open = (t = token) => frameRoute.GET(req(`/v/${t}/d/core/salary`), { params: Promise.resolve({ token: t, path: ["core", "salary"] }) });
    expect((await open()).status).toBe(200);
    expect((await open(token.slice(0, -4) + "AAAA")).status).toBe(404);
    expect((await open("nonsense")).status).toBe(404);

    const { and, eq } = await import("drizzle-orm");
    const mine = and(eq(schema.member.organizationId, "org-acme"), eq(schema.member.userId, alice.id));
    const [row] = await db.delete(schema.member).where(mine).returning();
    expect((await open()).status).toBe(404);
    await db.insert(schema.member).values(row);

    const list = and(eq(schema.pathAccessMember.userId, alice.id));
    const rows = await db.delete(schema.pathAccessMember).where(list).returning();
    expect((await open()).status).toBe(404);
    await db.insert(schema.pathAccessMember).values(rows);

    const real = Date.now;
    try {
      Date.now = () => real() + 16 * 60 * 1000;
      expect((await open()).status).toBe(404);
    } finally { Date.now = real; }
    expect((await open()).status).toBe(200);
  });
});

describe("/api/search", () => {
  test("unlisted member: no private hit, title or snippet — latin and CJK", async () => {
    signInAs(bob);
    for (const q of ["zebra", "payroll", "salary", "core", "斑馬", "薪資"]) {
      const r = await search("acme", q);
      expect(r.status).toBe(200);
      expectNoSecrets(r.text);
    }
    const hits = JSON.parse((await search("acme", "zebra")).text).hits as { path: string }[];
    expect(hits.map((h) => h.path).sort()).toEqual(["/corex/note", "/notes/public"]);
  });

  test("private documents do not eat the LIMIT", async () => {
    signInAs(bob);
    // /core/salary outranks the rest on "payroll zebra"; with limit=1 Bob must still get a hit
    const hits = JSON.parse((await search("acme", "zebra", "&limit=1")).text).hits as { path: string }[];
    expect(hits.length).toBe(1);
    expect(hits[0].path.startsWith("/core/")).toBe(false);
  });

  test("folder filter on the private folder returns nothing", async () => {
    signInAs(bob);
    const r = await search("acme", "zebra", "&folder=/core");
    expect(JSON.parse(r.text).hits).toEqual([]);
  });

  test("listed member finds private documents", async () => {
    signInAs(alice);
    const paths = (JSON.parse((await search("acme", "payroll")).text).hits as { path: string }[]).map((h) => h.path);
    expect(paths).toContain("/core/salary");
    const cjk = (JSON.parse((await search("acme", "薪資")).text).hits as { path: string }[]).map((h) => h.path);
    expect(cjk).toContain("/core/salary");
  });

  test("no rule: unchanged", async () => {
    signInAs(bob);
    const paths = (JSON.parse((await search("plain", "payroll")).text).hits as { path: string }[]).map((h) => h.path);
    expect(paths).toContain("/core/salary");
  });
});

describe("/api/graph (also the source of in-document backlinks)", () => {
  test("unlisted member: no private node, no edge touching one, no title", async () => {
    signInAs(bob);
    const { text, body } = await graph("acme");
    expectNoSecrets(text);
    expect(body.nodes.map((n) => n.id).sort()).toEqual(["/corex/note", "/notes/public"]);
    for (const e of body.edges) {
      expect(e.from.startsWith("/core/")).toBe(false);
      expect(e.to.startsWith("/core/")).toBe(false);
    }
    expect(body.nodes.some((n) => n.private)).toBe(false);
  });

  test("listed member sees private nodes, flagged for the lock icon", async () => {
    signInAs(alice);
    const { body } = await graph("acme");
    expect(body.nodes.find((n) => n.id === "/core/salary")?.private).toBe(true);
    expect(body.nodes.find((n) => n.id === "/notes/public")?.private).toBeUndefined();
    expect(body.edges).toContainEqual({ from: "/notes/public", to: "/core/salary" });
    expect(body.edges).toContainEqual({ from: "/core/handbook", to: "/notes/public" });
  });

  test("no rule: unchanged", async () => {
    signInAs(bob);
    const { body } = await graph("plain");
    expect(body.nodes.length).toBe(4);
    expect(body.nodes.some((n) => n.private)).toBe(false);
  });
});

describe("MCP tools", () => {
  test("search_documents hides private hits", async () => {
    const r = await mcp(bob.id, "search_documents", { workspace: "acme", query: "zebra" });
    expectNoSecrets(r.text);
    expect(r.text).toContain("/notes/public");
    const a = await mcp(alice.id, "search_documents", { workspace: "acme", query: "payroll" });
    expect(a.text).toContain("/core/salary");
  });

  test("list_documents hides private docs, even when asked for the folder", async () => {
    const all = await mcp(bob.id, "list_documents", { workspace: "acme" });
    expectNoSecrets(all.text);
    expect(all.text).toContain("/notes/public");
    const scoped = await mcp(bob.id, "list_documents", { workspace: "acme", prefix: "/core" });
    expectNoSecrets(scoped.text);
    const a = await mcp(alice.id, "list_documents", { workspace: "acme", prefix: "/core" });
    expect(a.text).toContain("/core/salary");
    expect(a.text).toContain("/core/handbook");
  });

  test("read_document: unlisted member gets the not-found answer", async () => {
    const r = await mcp(bob.id, "read_document", { workspace: "acme", path: "/core/salary" });
    expect(r.isError).toBe(true);
    expectNoSecrets(r.text.replace("No document at `/core/salary`", ""));
    const missing = await mcp(bob.id, "read_document", { workspace: "acme", path: "/core/nope" });
    expect(r.text.replace("/core/salary", "X")).toBe(missing.text.replace("/core/nope", "X"));
    const a = await mcp(alice.id, "read_document", { workspace: "acme", path: "/core/salary" });
    expect(a.text).toContain("payroll");
  });

  test("related_documents drops private neighbours entirely", async () => {
    const r = await mcp(bob.id, "related_documents", { workspace: "acme", path: "/notes/public" });
    expectNoSecrets(r.text);
    expect(r.text).toContain("/corex/note");
    const self = await mcp(bob.id, "related_documents", { workspace: "acme", path: "/core/salary" });
    expect(self.isError).toBe(true);
    const a = await mcp(alice.id, "related_documents", { workspace: "acme", path: "/notes/public" });
    expect(a.text).toContain("/core/salary");
    expect(a.text).toContain("/core/handbook");
  });

  test("list_workspaces counts only readable documents", async () => {
    const r = await mcp(bob.id, "list_workspaces", {});
    expect(r.text).toContain("acme — ACME (2 documents)");
    expect(r.text).toContain("plain — PLAIN (4 documents)");
    const a = await mcp(alice.id, "list_workspaces", {});
    expect(a.text).toContain("acme — ACME (4 documents)");
  });
});

describe("/api/shares and share links", () => {
  test("unlisted member cannot create or revoke a share in a private folder", async () => {
    signInAs(bob);
    const create = await sharesRoute.POST(json("POST", "/api/shares", { org: "acme", path: "/core/salary" }));
    expect(create.status).toBe(404);
    const revoke = await sharesRoute.POST(json("POST", "/api/shares", { org: "acme", path: "/core/salary", revoke: true }));
    expect(revoke.status).toBe(404);
    const ok = await sharesRoute.POST(json("POST", "/api/shares", { org: "acme", path: "/notes/public" }));
    expect(ok.status).toBe(200);
  });

  test("listed member can share; the link serves; unlisted members do not see it listed", async () => {
    signInAs(alice);
    const r = await sharesRoute.POST(json("POST", "/api/shares", { org: "acme", path: "/core/salary" }));
    expect(r.status).toBe(200);
    const { token } = await r.json() as { token: string };

    const landing = await shareLanding.GET(req(`/s/${token}`), { params: Promise.resolve({ token }) });
    expect(landing.status).toBe(200);
    const body = await shareDocRoute.GET(req(`/s/${token}/d/core/salary`),
      { params: Promise.resolve({ token, path: ["core", "salary"] }) });
    expect(await body.text()).toContain("Salary bands");

    signInAs(bob);
    const list = await sharesRoute.GET(req("/api/shares?org=acme"));
    expectNoSecrets(await list.text());
    signInAs(alice);
    expect(await (await sharesRoute.GET(req("/api/shares?org=acme"))).text()).toContain("/core/salary");
  });

  test("a share dies when its creator is taken off the folder's list", async () => {
    signInAs(owner);
    const g = await (await pathAccessRoute.GET(req("/api/path-access?org=acme"))).json() as { rules: { id: string }[] };
    const ruleId = g.rules[0].id;
    signInAs(alice);
    const { token } = await (await sharesRoute.POST(json("POST", "/api/shares", { org: "acme", path: "/core/handbook" }))).json() as { token: string };
    expect(await resolveShare(token)).not.toBeNull();

    signInAs(owner);
    await pathAccessRoute.PATCH(json("PATCH", "/api/path-access?org=acme", { id: ruleId, userIds: [owner.id] }));
    expect(await resolveShare(token)).toBeNull();
    const landing = await shareLanding.GET(req(`/s/${token}`), { params: Promise.resolve({ token }) });
    expect(landing.status).toBe(404);
    // put alice back for the remaining tests
    await pathAccessRoute.PATCH(json("PATCH", "/api/path-access?org=acme", { id: ruleId, userIds: [owner.id, alice.id] }));
    expect(await resolveShare(token)).not.toBeNull();
  });

  test("no rule: shares unchanged", async () => {
    signInAs(bob);
    const r = await sharesRoute.POST(json("POST", "/api/shares", { org: "plain", path: "/core/salary" }));
    expect(r.status).toBe(200);
  });
});

describe("MCP share tools", () => {
  test("unlisted member cannot share, see or revoke a private share; same answer as a missing doc", async () => {
    const r = await mcp(bob.id, "share_document", { workspace: "acme", path: "/core/salary" });
    expect(r.isError).toBe(true);
    const missing = await mcp(bob.id, "share_document", { workspace: "acme", path: "/core/nope" });
    expect(r.text.replace("/core/salary", "X")).toBe(missing.text.replace("/core/nope", "X"));
    const rv = await mcp(bob.id, "revoke_share", { workspace: "acme", path: "/core/salary" });
    expect(rv.isError).toBe(true);
    const list = await mcp(bob.id, "list_shares", { workspace: "acme" });
    expectNoSecrets(list.text);
  });

  test("outsider is turned away at the workspace", async () => {
    const r = await mcp(outsider.id, "share_document", { workspace: "acme", path: "/notes/public" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("No workspace");
  });

  test("share -> same URL as the app, link serves, list shows it, revoke kills it", async () => {
    const r = await mcp(alice.id, "share_document", { workspace: "plain", path: "notes/public.html" });
    expect(r.isError).toBe(false);
    const url = /\S*\/s\/([a-f0-9]{40})/.exec(r.text);
    expect(url).not.toBeNull();
    const token = url![1];

    signInAs(alice);
    const app = await (await sharesRoute.POST(json("POST", "/api/shares", { org: "plain", path: "/notes/public" }))).json() as { token: string };
    expect(app.token).toBe(token);
    const again = await mcp(alice.id, "share_document", { workspace: "plain", path: "/notes/public" });
    expect(again.text).toContain("Already shared");
    expect(again.text).toContain(token);

    expect(await resolveShare(token)).not.toBeNull();
    const listed = await mcp(bob.id, "list_shares", { workspace: "plain", path: "/notes/public" });
    expect(listed.text).toContain(token);

    const rv = await mcp(bob.id, "revoke_share", { workspace: "plain", path: "/notes/public" });
    expect(rv.text).toContain("Revoked");
    expect(await resolveShare(token)).toBeNull();
    const twice = await mcp(bob.id, "revoke_share", { workspace: "plain", path: "/notes/public" });
    expect(twice.text).toContain("was not shared");
    const none = await mcp(bob.id, "list_shares", { workspace: "plain", path: "/notes/public" });
    expect(none.text).toContain("is not shared");
  });

  test("cannot share a document that does not exist", async () => {
    const r = await mcp(alice.id, "share_document", { workspace: "plain", path: "/does/not/exist" });
    expect(r.isError).toBe(true);
  });
});

describe("/api/path-access (settings)", () => {
  test("plain members can neither read nor change the rules", async () => {
    signInAs(bob);
    const g = await (await pathAccessRoute.GET(req("/api/path-access?org=acme"))).json() as { rules: unknown[]; canManage: boolean };
    expect(g).toMatchObject({ rules: [], canManage: false });
    expect((await pathAccessRoute.POST(json("POST", "/api/path-access?org=acme", { prefix: "/notes", userIds: [bob.id] }))).status).toBe(403);
    expect((await pathAccessRoute.DELETE(json("DELETE", "/api/path-access?org=acme", { id: "x" }))).status).toBe(403);
  });

  test("non-members are turned away", async () => {
    signInAs(outsider);
    expect((await pathAccessRoute.GET(req("/api/path-access?org=acme"))).status).toBe(403);
    expect((await graphRoute.GET(req("/api/graph?org=acme"))).status).toBe(403);
  });

  test("admin view lists the rule with its members", async () => {
    signInAs(owner);
    const g = await (await pathAccessRoute.GET(req("/api/path-access?org=acme"))).json() as
      { rules: { prefix: string; userIds: string[] }[]; members: { id: string }[] };
    expect(g.rules.map((r) => r.prefix)).toEqual(["/core"]);
    expect(g.rules[0].userIds.sort()).toEqual([alice.id, owner.id].sort());
    expect(g.members.length).toBe(3);
  });

  test("validation: root, traversal, duplicates, non-member ids", async () => {
    signInAs(owner);
    for (const prefix of ["/", "", "/a/../b", "  "]) {
      expect((await pathAccessRoute.POST(json("POST", "/api/path-access?org=acme", { prefix, userIds: [] }))).status).toBe(400);
    }
    expect((await pathAccessRoute.POST(json("POST", "/api/path-access?org=acme", { prefix: "/core/", userIds: [] }))).status).toBe(409);
    const r = await pathAccessRoute.POST(json("POST", "/api/path-access?org=acme", { prefix: "/tmp-x", userIds: [outsider.id, owner.id] }));
    const created = await r.json() as { id: string; userIds: string[] };
    expect(created.userIds).toEqual([owner.id]);
    expect((await pathAccessRoute.DELETE(json("DELETE", "/api/path-access?org=acme", { id: created.id }))).status).toBe(200);
  });

  test("a rule from another workspace cannot be edited or deleted", async () => {
    signInAs(owner);
    const g = await (await pathAccessRoute.GET(req("/api/path-access?org=acme"))).json() as { rules: { id: string }[] };
    expect((await pathAccessRoute.DELETE(json("DELETE", "/api/path-access?org=plain", { id: g.rules[0].id }))).status).toBe(404);
  });

  test("nested rule: the longest prefix wins", async () => {
    signInAs(owner);
    const r = await pathAccessRoute.POST(json("POST", "/api/path-access?org=acme", { prefix: "/core/handbook", userIds: [owner.id, alice.id, bob.id] }));
    const { id } = await r.json() as { id: string };
    signInAs(bob);
    expect((await getDoc("acme", "/core/handbook")).status).toBe(200);
    expect((await getDoc("acme", "/core/salary")).status).toBe(404);
    const { body } = await graph("acme");
    expect(body.nodes.map((n) => n.id)).toContain("/core/handbook");
    expect(body.nodes.map((n) => n.id)).not.toContain("/core/salary");
    signInAs(owner);
    await pathAccessRoute.DELETE(json("DELETE", "/api/path-access?org=acme", { id }));
    signInAs(bob);
    expect((await getDoc("acme", "/core/handbook")).status).toBe(404);
  });

  test("removing the rule makes the folder team-visible again", async () => {
    signInAs(owner);
    const g = await (await pathAccessRoute.GET(req("/api/path-access?org=acme"))).json() as { rules: { id: string }[] };
    await pathAccessRoute.DELETE(json("DELETE", "/api/path-access?org=acme", { id: g.rules[0].id }));
    signInAs(bob);
    expect((await getDoc("acme", "/core/salary")).status).toBe(200);
  });
});
