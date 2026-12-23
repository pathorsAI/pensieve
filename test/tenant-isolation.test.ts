/**
 * Two companies on one Pensieve. "north" and "south" hold documents at the SAME
 * paths, so any query that forgets its organization filter shows up as the other
 * company's text. Uma belongs to north only, Sam to south only, Dana to both.
 */
// @ts-ignore Bun exposes this module at runtime; the app intentionally does not ship Bun's ambient types.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";

const { db, signInAs } = await import("./harness");
const schema = await import("../lib/schema");
const { and, eq } = await import("drizzle-orm");
const { NextRequest } = await import("next/server");
const docRoute = await import("../app/o/[slug]/d/[...path]/route");
const searchRoute = await import("../app/api/search/route");
const graphRoute = await import("../app/api/graph/route");
const sharesRoute = await import("../app/api/shares/route");
const sourcesRoute = await import("../app/api/sources/route");
const installationsRoute = await import("../app/api/github/installations/route");
const domainsRoute = await import("../app/api/domains/route");
const shareDocRoute = await import("../app/s/[token]/d/[...path]/route");
const { callTool } = await import("../lib/mcp");

const uma = { id: "u-uma", name: "Uma", email: "uma@north.test", emailVerified: true };
const sam = { id: "u-sam", name: "Sam", email: "sam@south.test", emailVerified: true };
const dana = { id: "u-dana", name: "Dana", email: "dana@gmail.com", emailVerified: true };

const req = (url: string, init?: RequestInit) => new NextRequest(new URL(url, "http://localhost:3000"), init as never);
const post = (url: string, body: unknown) =>
  req(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const doc = (slug: string, path: string) =>
  docRoute.GET(req(`/o/${slug}/d${path}`), { params: Promise.resolve({ slug, path: path.split("/").filter(Boolean) }) });
const mcp = async (userId: string, name: string, args: Record<string, unknown>) =>
  (await callTool(name, args, { userId })).content[0].text;

async function seed(org: string, secret: string) {
  await db.insert(schema.organization).values({ id: `org-${org}`, name: org, slug: org });
  await db.insert(schema.document).values([
    { id: `${org}-1`, organizationId: `org-${org}`, path: "/plan", title: `Plan ${secret}`, text: `walrus ${secret}`,
      html: `<body>${secret}<img src="/logo.png"></body>`, links: ["/budget"], source: `github:src-${org}` },
    { id: `${org}-2`, organizationId: `org-${org}`, path: "/budget", title: `Budget ${secret}`, text: `walrus ${secret}`,
      html: `<body>${secret}</body>`, links: ["/plan"], source: `github:src-${org}` },
    { id: `${org}-3`, organizationId: `org-${org}`, path: `/only-${org}`, title: `Only ${secret}`, text: secret,
      html: secret, links: ["/plan"], source: `github:src-${org}` },
  ]);
  await db.insert(schema.asset).values({ id: `${org}-a`, organizationId: `org-${org}`, path: "/logo.png",
    contentType: "image/png", data: btoa(secret), source: `github:src-${org}` });
  await db.insert(schema.syncSource).values({ id: `src-${org}`, organizationId: `org-${org}`,
    repo: `${org}/docs`, installationId: org === "north" ? "11" : "22" });
}

// ---- a fake GitHub: every repo has the App installed; claims maps repo -> its .pensieve file ----
const claims = new Map<string, string>();
const INSTALLATIONS: Record<string, { id: number; account: string }> = {
  north: { id: 11, account: "north" }, south: { id: 22, account: "south" }, fresh: { id: 33, account: "fresh" },
};
const realFetch = globalThis.fetch;
const realEnv = { id: process.env.GITHUB_APP_ID, key: process.env.GITHUB_APP_PRIVATE_KEY };
const ghCalls: string[] = [];

function fakeGithub(url: string): Response {
  ghCalls.push(url);
  const path = new URL(url).pathname;
  let m = /^\/repos\/([^/]+)\/[^/]+\/installation$/.exec(path);
  if (m) return INSTALLATIONS[m[1].toLowerCase()] ? Response.json({ id: INSTALLATIONS[m[1].toLowerCase()].id }) : new Response("", { status: 404 });
  m = /^\/repos\/([^/]+\/[^/]+)$/.exec(path);
  if (m) return Response.json({ full_name: m[1].toLowerCase() });
  m = /^\/repos\/([^/]+\/[^/]+)\/contents\/\.pensieve$/.exec(path);
  if (m) return claims.has(m[1].toLowerCase()) ? new Response(claims.get(m[1].toLowerCase())) : new Response("", { status: 404 });
  if (path.endsWith("/access_tokens")) return Response.json({ token: path.split("/")[3] });
  m = /^\/app\/installations\/(\d+)$/.exec(path);
  if (m) {
    const inst = Object.values(INSTALLATIONS).find((i) => String(i.id) === m![1])!;
    return Response.json({ id: inst.id, account: { login: inst.account } });
  }
  if (path === "/installation/repositories") return Response.json({ repositories: [{ full_name: "x/repo", default_branch: "main" }] });
  if (path === "/app") return Response.json({ slug: "pensieve-sync" });
  return new Response("", { status: 500 });
}

beforeAll(async () => {
  await db.insert(schema.user).values([uma, sam, dana]);
  await seed("north", "NORTHSECRET");
  await seed("south", "SOUTHSECRET");
  const m = (org: string, userId: string, role: string) => ({ id: `${org}-${userId}`, organizationId: `org-${org}`, userId, role });
  await db.insert(schema.member).values([
    m("north", uma.id, "owner"), m("south", sam.id, "owner"), m("north", dana.id, "member"), m("south", dana.id, "owner"),
  ]);
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const der = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  process.env.GITHUB_APP_ID = "1";
  process.env.GITHUB_APP_PRIVATE_KEY = btoa(String.fromCodePoint(...der));
  globalThis.fetch = (async (u: unknown) => fakeGithub(String(u))) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of [["GITHUB_APP_ID", realEnv.id], ["GITHUB_APP_PRIVATE_KEY", realEnv.key]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});
beforeEach(() => { claims.clear(); ghCalls.length = 0; });

describe("reads stay inside the workspace", () => {
  test("a non-member is turned away from every endpoint", async () => {
    signInAs(uma);
    expect((await doc("south", "/plan")).status).toBe(302);
    expect((await doc("south", "/logo.png")).status).toBe(302);
    for (const r of [
      await searchRoute.GET(req("/api/search?org=south&q=walrus")),
      await graphRoute.GET(req("/api/graph?org=south")),
      await sharesRoute.GET(req("/api/shares?org=south")),
      await sharesRoute.POST(post("/api/shares", { org: "south", path: "/plan" })),
      await sourcesRoute.GET(req("/api/sources?org=south")),
      await installationsRoute.GET(req("/api/github/installations?org=south")),
      await domainsRoute.GET(req("/api/domains?org=south")),
    ]) expect(r.status).toBe(403);
  });

  test("someone in both workspaces gets each one's own copy of the same path", async () => {
    signInAs(dana);
    for (const [slug, mine, other] of [["north", "NORTHSECRET", "SOUTHSECRET"], ["south", "SOUTHSECRET", "NORTHSECRET"]]) {
      const texts = [
        await (await doc(slug, "/plan")).text(),
        await (await doc(slug, "/logo.png")).text(),
        await (await searchRoute.GET(req(`/api/search?org=${slug}&q=walrus`))).text(),
        await (await graphRoute.GET(req(`/api/graph?org=${slug}`))).text(),
        await mcp(dana.id, "search_documents", { workspace: slug, query: "walrus" }),
        await mcp(dana.id, "read_document", { workspace: slug, path: "/plan" }),
        await mcp(dana.id, "list_documents", { workspace: slug }),
        await mcp(dana.id, "related_documents", { workspace: slug, path: "/plan" }),
      ];
      for (const t of texts) { expect(t).toContain(mine); expect(t).not.toContain(other); }
    }
  });

  test("MCP refuses a workspace the user is not in, for every tool that takes one", async () => {
    for (const name of ["search_documents", "read_document", "list_documents", "related_documents", "share_document", "list_shares", "revoke_share"]) {
      const t = await mcp(uma.id, name, { workspace: "south", path: "/plan", query: "walrus" });
      expect(t).toContain("No workspace `south`");
    }
    expect(await mcp(uma.id, "list_workspaces", {})).not.toContain("south");
  });

  test("a share link serves its own workspace's document and image only", async () => {
    signInAs(uma);
    const { token } = await (await sharesRoute.POST(post("/api/shares", { org: "north", path: "/plan" }))).json() as { token: string };
    const get = (p: string) => shareDocRoute.GET(req(`/s/${token}/d/${p}`), { params: Promise.resolve({ token, path: [p] }) });
    expect(await (await get("plan")).text()).toContain("NORTHSECRET");
    expect(await (await get("logo.png")).text()).toBe("NORTHSECRET");
    expect((await get("only-south")).status).toBe(404);
    expect((await get("budget")).status).toBe(404);
    expect(await mcp(sam.id, "list_shares", {})).not.toContain(token);
  });

  test("another workspace's sync source cannot be synced, edited or deleted", async () => {
    signInAs(uma);
    for (const key of ["syncId", "updateId", "deleteId"]) {
      expect((await sourcesRoute.POST(post("/api/sources", { org: "north", [key]: "src-south" }))).status).toBe(404);
    }
    expect(await db.select().from(schema.syncSource).where(eq(schema.syncSource.id, "src-south"))).toHaveLength(1);
  });
});

describe("mounting a repo", () => {
  const mount = (org: string, repo: string, extra = {}) => sourcesRoute.POST(post("/api/sources", { org, repo, ...extra }));
  const sourcesOf = (org: string, repo: string) => db.select().from(schema.syncSource)
    .where(and(eq(schema.syncSource.organizationId, `org-${org}`), eq(schema.syncSource.repo, repo)));

  test("a repo nobody has mounted yet cannot be taken by whoever asks first", async () => {
    signInAs(uma);
    const r = await mount("north", "fresh/private", { installationId: "33" });
    expect(r.status).toBe(403);
    expect(await sourcesOf("north", "fresh/private")).toHaveLength(0);
  });

  test("a repo that names another workspace is refused with the same answer as a missing one", async () => {
    signInAs(uma);
    claims.set("fresh/private", "workspace: org-south\n");
    const named = await mount("north", "fresh/private");
    const missing = await mount("north", "nobody/nothing");
    expect([named.status, missing.status]).toEqual([403, 403]);
    expect(await named.text()).toBe(await missing.text());
  });

  test("a repo that names this workspace mounts, under the name and installation GitHub reports", async () => {
    signInAs(sam);
    claims.set("fresh/private", "# docs\r\nworkspace: org-south\r\n");
    expect((await mount("south", "Fresh/Private", { installationId: "11" })).status).toBe(200);
    expect((await sourcesOf("south", "fresh/private"))[0].installationId).toBe("33");
  });

  test("proof covers one repo, not its neighbours in the same installation", async () => {
    signInAs(sam);
    claims.set("fresh/private", "workspace: org-south");
    expect((await mount("south", "fresh/payroll")).status).toBe(403);
  });

  test("a repo name that would rewrite the GitHub URL never reaches GitHub", async () => {
    signInAs(uma);
    for (const repo of ["fresh/..", "fresh/private/../x", "fresh", "fresh/a?b", "../fresh"]) {
      expect((await mount("north", repo)).status).toBe(403);
    }
    expect(ghCalls).toHaveLength(0);
  });

  test("the repo picker lists only installations this workspace already syncs through", async () => {
    signInAs(uma);
    const body = await (await installationsRoute.GET(req("/api/github/installations?org=north"))).json() as
      { installations: { account: string }[]; claim: { file: string; line: string } };
    expect(body.installations.map((i) => i.account)).toEqual(["north"]);
    expect(body.claim).toEqual({ file: ".pensieve", line: "workspace: org-north" });
  });
});

describe("domain auto-join", () => {
  const add = (org: string, body: object) => domainsRoute.POST(post(`/api/domains?org=${org}`, body));

  test("a public mail domain is refused, even for an owner who uses it", async () => {
    signInAs(dana);
    expect((await add("south", { domain: "gmail.com" })).status).toBe(403);
  });

  test("another company's domain is refused, so its people are not enrolled", async () => {
    signInAs(sam);
    expect((await add("south", { domain: "north.test" })).status).toBe(403);
    expect(await db.select().from(schema.member)
      .where(and(eq(schema.member.organizationId, "org-south"), eq(schema.member.userId, uma.id)))).toHaveLength(0);
  });

  test("an unverified address proves nothing", async () => {
    signInAs({ ...sam, emailVerified: false });
    expect((await add("south", { domain: "south.test" })).status).toBe(403);
  });

  test("the admin's own domain works, and any admin can switch it off", async () => {
    signInAs(sam);
    expect((await add("south", { domain: "south.test" })).status).toBe(200);
    signInAs(dana);
    expect((await add("south", { domain: "south.test", autoJoin: false })).status).toBe(200);
    expect((await add("south", { domain: "south.test" })).status).toBe(403);
  });
});
