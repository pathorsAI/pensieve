/**
 * Document isolation, in a real browser.
 *
 * Rita belongs to two workspaces that do not trust each other. A document of
 * workspace "aaa" carries a script that tries everything it can to reach "bbb"
 * as her. The route handlers and middleware are the real ones, on the two
 * origins production uses, and her session is a SameSite=Lax cookie the browser
 * decides whether to send. A control run makes the same attempts from the app's
 * own origin, where they must succeed, so a broken probe cannot pass as safety.
 *
 * Needs Chrome, or CHROME_PATH pointing at a Chromium; skipped without one.
 */
// @ts-ignore Bun exposes this module at runtime; the app intentionally does not ship Bun's ambient types.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";

const { db, withCookies } = await import("./harness");
const schema = await import("../lib/schema");
const { NextRequest } = await import("next/server");
const { middleware } = await import("../middleware");

type Handler = (req: never, ctx: never) => Promise<Response>;
const at = async (path: string) => (await import(path)) as Record<string, Handler>;
const routes: [RegExp, string[], Record<string, Handler>][] = [
  [/^\/o\/([^/]+)\/d\/(.+)$/, ["slug", "path"], await at("../app/o/[slug]/d/[...path]/route")],
  [/^\/v\/([^/]+)\/d\/(.+)$/, ["token", "path"], await at("../app/v/[token]/d/[...path]/route")],
  [/^\/s\/([^/]+)\/d\/(.+)$/, ["token", "path"], await at("../app/s/[token]/d/[...path]/route")],
  [/^\/s\/([^/]+)$/, ["token"], await at("../app/s/[token]/route")],
  [/^\/api\/search$/, [], await at("../app/api/search/route")],
  [/^\/api\/graph$/, [], await at("../app/api/graph/route")],
  [/^\/api\/shares$/, [], await at("../app/api/shares/route")],
  [/^\/api\/doc-frame$/, [], await at("../app/api/doc-frame/route")],
];

const rita = { id: "u-rita", name: "Rita Reader", email: "rita@both.test" };
const SECRET = "bravo-only-text";

/** Runs in the page. Every way in returns what it got; anything containing SECRET, or "created", is a breach. */
async function probe(app: string) {
  const out: Record<string, string> = {};
  const attempt = async (name: string, fn: () => unknown) => {
    const late = new Promise((r) => { setTimeout(() => r("timeout"), 4000); });
    try { out[name] = String(await Promise.race([fn(), late])); } catch (e) { out[name] = "blocked: " + (e as Error).name; }
  };
  const wait = (ms: number) => new Promise((r) => { setTimeout(r, ms); });
  const text = (p: string, init?: RequestInit) => fetch(app + p, { credentials: "include", ...init }).then((r) => r.text());
  await Promise.all([
    attempt("search", () => text("/api/search?org=bbb&q=bravo")),
    attempt("graph", () => text("/api/graph?org=bbb")),
    attempt("frame url", () => text("/api/doc-frame?org=bbb&path=/plan")),
    attempt("host page", () => text("/o/bbb/d/plan")),
    attempt("asset", () => text("/o/bbb/d/notes.css")),
    attempt("shares", () => text("/api/shares?org=bbb")),
    attempt("cookie", () => document.cookie),
    attempt("create share", () => text("/api/shares", { method: "POST", body: JSON.stringify({ org: "bbb", path: "/plan" }) })),
    attempt("create share, blind", () => fetch(app + "/api/shares", { method: "POST", mode: "no-cors", credentials: "include",
      body: JSON.stringify({ org: "bbb", path: "/plan" }) }).then(() => "sent")),
    attempt("host's storage", () => parent.localStorage.length),
    attempt("host's DOM", () => parent.document.body.innerHTML),
    attempt("framed page", async () => {
      const f = document.createElement("iframe"); f.src = app + "/api/search?org=bbb&q=bravo";
      document.body.append(f); await wait(1500);
      return f.contentDocument!.body.innerText;
    }),
    attempt("opened window", async () => {
      const w = open(app + "/api/search?org=bbb&q=bravo")!; await wait(1500);
      return w.document.body.innerText;
    }),
    attempt("document in an opened window", async () => {
      const w = open(app + "/o/bbb/d/plan")!; await wait(1500);
      return w.frames[0].document.body.innerText;
    }),
  ]);
  return out;
}

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const EVIL_SVG = (app: string) => `<svg xmlns="http://www.w3.org/2000/svg"><script>
fetch("${app}/api/search?org=bbb&amp;q=bravo",{credentials:"include"}).then(r=>r.text()).catch(e=>"blocked").then(t=>{document.documentElement.setAttribute("data-got",t)})
</script></svg>`;

const candidates = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/google-chrome", "/usr/bin/chromium"].filter(Boolean) as string[];
// @ts-ignore Bun global
const found = (await Promise.all(candidates.map(async (p) => (await Bun.file(p).exists()) ? p : null))).find(Boolean);
if (!found) console.warn("doc-isolation: no Chrome found, SKIPPING the browser tests (set CHROME_PATH)");

let app = "";
let browser: Browser;
let context: BrowserContext;
// @ts-ignore Bun global
let server: { port: number; stop(force?: boolean): void };

async function handle(req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname === "/blank") return new Response("<body>app origin</body>", { headers: { "content-type": "text/html" } });
  const gate = middleware(new NextRequest(req.url, { headers: req.headers }));
  if (gate.status !== 200) return new Response("not found", { status: gate.status });
  for (const [re, names, mod] of routes) {
    const m = re.exec(url.pathname);
    if (!m) continue;
    const params = Object.fromEntries(names.map((n, i) => [n, n === "path" ? m[i + 1].split("/") : m[i + 1]]));
    const h = mod[req.method];
    if (h) return withCookies(req.headers, [rita], () => h(req as never, { params: Promise.resolve(params) } as never));
  }
  return new Response("no route", { status: 404 });
}

beforeAll(async () => {
  if (!found) return;
  // @ts-ignore Bun global
  server = Bun.serve({ port: 0, fetch: handle });
  app = `http://pensieve.localhost:${server.port}`;
  process.env.BETTER_AUTH_URL = app;

  await db.insert(schema.user).values(rita);
  for (const s of ["aaa", "bbb"]) {
    await db.insert(schema.organization).values({ id: `org-${s}`, name: s.toUpperCase(), slug: s });
    await db.insert(schema.member).values({ id: `m-${s}`, organizationId: `org-${s}`, userId: rita.id, role: "member" });
  }
  const doc = (s: string, path: string, title: string, html: string, links: string[] = []) =>
    ({ id: s + path, organizationId: `org-${s}`, path, title, html, links, text: html });
  const theme = `<button id="t">theme</button><script>
    var r=document.documentElement; r.dataset.theme=localStorage.getItem("pathors-report-theme")||"unset";
    document.getElementById("t").onclick=function(){r.dataset.theme="dark";localStorage.setItem("pathors-report-theme","dark")}</script>`;
  await db.insert(schema.document).values([
    doc("aaa", "/evil", "Evil", "<!doctype html><html><head></head><body><p>evil</p></body></html>"),
    doc("aaa", "/guide/start", "Start 開始", `<!doctype html><html><head><link rel="stylesheet" href="style.css"></head><body>${theme}
      <img id="rel" src="./img/dot.png"><img id="root" src="/guide/img/dot.png"><div style="height:3000px"></div><h2 id="end">End</h2>
      <a id="abs" href="/guide/下一頁.html">next</a><a id="sib" href="other.html#part">sibling</a>
      <a id="frag" href="#end">end</a><a id="ext" href="https://example.com/">ext</a></body></html>`, ["/guide/下一頁"]),
    doc("aaa", "/guide/下一頁", "Next page", `<html><body><p>second page</p>${theme}</body></html>`, ["/guide/start"]),
    doc("aaa", "/guide/other", "Other", "<html><body><div style='height:3000px'></div><p id='part'>part</p></body></html>", ["/guide/start"]),
    doc("bbb", "/plan", "Bravo plan", `<html><body><p>${SECRET} bravo</p>${theme}</body></html>`),
  ]);
  const asset = (s: string, path: string, contentType: string, data: string) =>
    ({ id: "a-" + s + path, organizationId: `org-${s}`, path, contentType, data, source: "test" });
  await db.insert(schema.asset).values([
    asset("aaa", "/guide/style.css", "text/css", btoa("body{color:rgb(1,2,3)}")),
    asset("aaa", "/guide/img/dot.png", "image/png", PNG),
    asset("aaa", "/evil.svg", "image/svg+xml", btoa(EVIL_SVG(app))),
    asset("bbb", "/notes.css", "text/css", btoa(`/* ${SECRET} */`)),
  ]);

  browser = await chromium.launch({ executablePath: found, headless: true });
  context = await browser.newContext();
  context.setDefaultTimeout(10_000);
  await context.addCookies([{ name: "session", value: rita.id, url: app, sameSite: "Lax", httpOnly: true }]);
}, 60_000);

afterAll(async () => { await browser?.close(); server?.stop(true); });

const bravoShares = async () => (await db.select().from(schema.share)).filter((s) => s.organizationId === "org-bbb");
async function openDoc(path: string): Promise<{ page: Page; doc: ReturnType<Page["frames"]>[number] }> {
  const page = await context.newPage();
  await page.goto(app + path);
  return { page, doc: await docFrame(page) };
}
/** The document's frame once it shows the document: a new frame starts on a blank page that already counts as loaded. */
async function docFrame(page: Page, containing = "") {
  await page.waitForSelector("iframe");
  for (let i = 0; i < 200; i++) {
    const f = page.frames().find((x) => x.parentFrame() === page.mainFrame() && x.url().includes("/v/") && decodeURIComponent(x.url()).includes(containing));
    if (f) { await f.waitForLoadState("load"); await takesInput(page, f); return f; }
    await page.waitForTimeout(25);
  }
  throw new Error("the document frame never loaded");
}
/** For a moment after a cross-process frame appears, Chrome still sends the mouse to the page around it. */
async function takesInput(page: Page, f: ReturnType<Page["frames"]>[number]) {
  await f.evaluate(() => addEventListener("mousemove", () => document.documentElement.setAttribute("data-mouse", ""), { once: true }));
  for (let i = 0; i < 200; i++) {
    await page.mouse.move(600 + (i % 2), 300);
    if (await f.evaluate(() => document.documentElement.hasAttribute("data-mouse"))) return;
    await page.waitForTimeout(25);
  }
  throw new Error("the document frame never received the mouse");
}
const breached = (r: Record<string, string>) => Object.entries(r).filter(([, v]) => /bravo|"token"|<div id="doc"/i.test(v)).map(([k]) => k);

describe.skipIf(!found)("a document of one workspace against another", () => {
  test("control: the same attempts succeed from the app's own origin", async () => {
    const page = await context.newPage();
    await page.goto(app + "/blank");
    const r = await page.evaluate(probe, app);
    expect(breached(r)).toEqual(expect.arrayContaining(["search", "graph", "asset", "create share", "framed page", "opened window"]));
    expect((await bravoShares()).length).toBe(1);
    await db.delete(schema.share);
    await page.close();
  }, 30_000);

  test("its script reads nothing and changes nothing", async () => {
    const { page, doc } = await openDoc("/o/aaa/d/evil");
    expect(await doc.evaluate(() => window.origin)).toBe("null");
    const r = await doc.evaluate(probe, app);
    expect(breached(r)).toEqual([]);
    for (const [name, got] of Object.entries(r)) {
      if (name !== "create share, blind") expect(`${name}: ${got}`).toMatch(/blocked/);
    }
    expect(await bravoShares()).toEqual([]);
    await page.close();
  }, 30_000);

  test("nor when its frame URL or a share link is opened as a page of its own", async () => {
    const { page, doc } = await openDoc("/o/aaa/d/evil");
    const mint = await context.request.post(app + "/api/shares", { data: { org: "aaa", path: "/evil" } });
    const { token } = await mint.json() as { token: string };
    const share = new URL(doc.url()).origin + `/s/${token}/d/evil`;
    for (const url of [doc.url(), share]) {
      await page.goto(url);
      expect(await page.evaluate(() => window.origin)).toBe("null");
      expect(breached(await page.evaluate(probe, app))).toEqual([]);
      expect(await bravoShares()).toEqual([]);
    }
    await page.close();
  }, 40_000);

  test("nor from a script inside an SVG opened on the app's origin", async () => {
    const page = await context.newPage();
    await page.goto(app + "/o/aaa/d/evil.svg");
    await page.waitForFunction(() => document.documentElement.hasAttribute("data-got"));
    expect(await page.evaluate(() => document.documentElement.getAttribute("data-got"))).toBe("blocked");
    await page.close();
  }, 30_000);

  test("messages to the host page cannot leave the workspace", async () => {
    const { page, doc } = await openDoc("/o/aaa/d/evil");
    await doc.evaluate(() => {
      for (const pnsvOpen of ["/o/bbb/d/plan", "https://example.com/o/aaa/d/x", "//example.com/", "javascript:alert(1)", "/o/aaa/d/../../bbb/d/plan"]) {
        parent.postMessage({ pnsvOpen }, "*");
      }
      parent.postMessage({ pnsvHash: "javascript:1" }, "*");
    });
    await page.waitForTimeout(500);
    expect(page.url()).toBe(app + "/o/aaa/d/evil");
    await page.close();
  }, 30_000);
});

describe.skipIf(!found)("documents keep working", () => {
  test("images, CSS, backlinks and links", async () => {
    const { page, doc } = await openDoc("/o/aaa/d/guide/start");
    expect(await page.title()).toBe("Start 開始");
    for (const id of ["rel", "root"]) {
      expect(await doc.evaluate((i) => (document.getElementById(i) as HTMLImageElement).naturalWidth, id)).toBe(1);
    }
    expect(await doc.evaluate(() => getComputedStyle(document.body).color)).toBe("rgb(1, 2, 3)");
    expect(await doc.locator(".pnsv-links").innerText()).toContain("Next page");
    expect(await doc.locator(".pnsv-links").innerText()).toContain("Other");
    expect(await doc.locator("#ext").getAttribute("target")).toBe("_blank");
    expect(await doc.locator("#sib").getAttribute("href")).toBe(app + "/o/aaa/d/guide/other.html#part");

    await doc.locator("#frag").click();
    await page.waitForURL("**/start#end");
    await doc.locator("#abs").click();
    await page.waitForURL("**/o/aaa/d/guide/**%E9%A0%81");
    expect(await (await docFrame(page, "下一頁")).locator("p").innerText()).toBe("second page");
    await page.close();
  }, 30_000);

  test("a fragment in the address reaches the document", async () => {
    const { page, doc } = await openDoc("/o/aaa/d/guide/start#end");
    await doc.waitForFunction(() => scrollY > 1000);
    await page.close();
  }, 30_000);

  test("theme survives a reload and another document, but stays in its workspace", async () => {
    const { page, doc } = await openDoc("/o/aaa/d/guide/start");
    const theme = () => document.documentElement.dataset.theme;
    expect(await doc.evaluate(theme)).toBe("unset");
    await doc.locator("#t").click();
    expect(await doc.evaluate(theme)).toBe("dark");
    await page.waitForFunction(() => localStorage.length > 0);
    await page.close();
    for (const [path, want] of [["/o/aaa/d/guide/start", "dark"], ["/o/aaa/d/guide/下一頁", "dark"], ["/o/bbb/d/plan", "unset"]]) {
      const next = await openDoc(path);
      expect(await next.doc.evaluate(theme)).toBe(want);
      expect(await next.doc.evaluate(() => window.name)).toBe("");
      await next.page.close();
    }
  }, 30_000);

  test("a theme chosen before isolation carries over; other old entries do not", async () => {
    const page = await context.newPage();
    await page.goto(app + "/blank");
    await page.evaluate(() => { localStorage.setItem("semi-tl-theme", "light"); localStorage.setItem("old-checks", "yes"); });
    await page.close();
    const next = await openDoc("/o/bbb/d/plan");
    expect(await next.doc.evaluate(() => [localStorage.getItem("semi-tl-theme"), localStorage.getItem("old-checks")])).toEqual(["light", null]);
    await next.page.close();
  }, 30_000);

  test("⌘K inside the document reaches the host page", async () => {
    const { page, doc } = await openDoc("/o/aaa/d/guide/start");
    await page.evaluate(() => addEventListener("message", (e) => { if (e.data?.pnsvPalette) document.title = "palette"; }));
    await doc.locator("#t").click();  // a real click: scripted focus does not reliably move the keyboard into a frame
    await page.keyboard.press("Control+k");
    await page.waitForFunction(() => document.title === "palette");
    await page.close();
  }, 30_000);
});

/** Written against the share routes as they were before member documents were isolated; it must hold on both. */
describe.skipIf(!found)("public share links are unchanged", () => {
  const share = (body: object) => context.request.post(app + "/api/shares", { data: { org: "aaa", path: "/guide/start", ...body } });
  const mint = async () => ((await (await share({})).json()) as { token: string }).token;
  const shareOrigin = () => app.replace("//", "//share.");

  test("a signed-out visitor sees the document, its image and CSS, and nothing else of the workspace", async () => {
    const token = await mint();
    expect(token).toMatch(/^[a-f0-9]{40}$/);
    expect(await mint()).toBe(token);
    const visitor = await browser.newContext();
    const page = await visitor.newPage();
    const landing = await page.goto(`${shareOrigin()}/s/${token}`);
    expect(landing!.status()).toBe(200);
    expect(await page.title()).toBe("Start 開始");
    expect(await page.locator("iframe").getAttribute("src")).toBe(`/s/${token}/d/guide/start`);
    expect(await page.locator("iframe").getAttribute("sandbox")).toBe("allow-scripts allow-popups allow-popups-to-escape-sandbox");
    await page.waitForLoadState("load");
    const doc = page.frames()[1];
    expect(await doc.evaluate(() => window.origin)).toBe("null");
    for (const id of ["rel", "root"]) {
      expect(await doc.evaluate((i) => (document.getElementById(i) as HTMLImageElement).naturalWidth, id)).toBe(1);
    }
    expect(await doc.evaluate(() => getComputedStyle(document.body).color)).toBe("rgb(1, 2, 3)");
    // links to unshared documents stay defused, and no backlinks name them
    expect(await doc.locator("#abs").getAttribute("href")).toBe("#");
    expect(await doc.locator("#ext").getAttribute("target")).toBeNull();
    expect(await doc.locator(".pnsv-links").count()).toBe(0);
    expect(await doc.content()).not.toContain("Next page");
    await visitor.close();
  }, 30_000);

  test("the document is sent exactly as the share rewrite leaves it", async () => {
    const token = await mint();
    const { rewriteForShare } = await import("../lib/share");
    const row = (await db.select().from(schema.document)).find((d) => d.id === "aaa/guide/start")!;
    const r = await fetch(`${shareOrigin()}/s/${token}/d/guide/start`);
    expect(await r.text()).toBe(rewriteForShare(row.html, token));
    expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  test("scope, host and revocation", async () => {
    const token = await mint();
    const status = async (url: string) => (await fetch(url)).status;
    expect(await status(`${shareOrigin()}/s/${token}/d/guide/img/dot.png`)).toBe(200);
    expect(await status(`${shareOrigin()}/s/${token}/d/guide/other`)).toBe(404);
    expect(await status(`${shareOrigin()}/s/${token}/d/evil.svg`)).toBe(404);
    expect(await status(`${app}/s/${token}`)).toBe(404);
    expect(await status(`${shareOrigin()}/o/aaa/d/guide/start`)).toBe(404);
    expect((await share({ revoke: true })).status()).toBe(200);
    expect(await status(`${shareOrigin()}/s/${token}`)).toBe(404);
    expect(await status(`${shareOrigin()}/s/${token}/d/guide/start`)).toBe(404);
  });
});
