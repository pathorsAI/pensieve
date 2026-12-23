/**
 * The browser half of document isolation. Three functions, two sides:
 *
 *   storageShim, docScript — run INSIDE the sandboxed document frame
 *   mountDocFrame          — runs in the app page that hosts the frame
 *
 * The frame has an opaque origin, so the only channel between the two is
 * postMessage. Everything arriving from the frame is untrusted: any author's
 * script can send it. A message may at most ask the host to open a document of
 * the same workspace, open the palette, mirror a #fragment, or save a string in
 * that workspace's own store. Do not add a message that returns app data.
 *
 * All three are serialised with toString() into HTML (see inline()), so each
 * must stay self-contained: no imports, no module-level references.
 */
export type RelatedDoc = { path: string; title: string };
export type DocScriptOptions = {
  slug: string; appOrigin: string;
  /** Path prefix the frame serves this workspace under: /v/<token>/d */
  base: string;
  outs: RelatedDoc[]; ins: RelatedDoc[];
};

/** JSON for an inline <script>: a workspace or path containing "</script>" must not end it early. */
export const arg = (v: unknown) => JSON.stringify(v).replaceAll("<", String.raw`\u003c`);

/**
 * `<script>` calling a self-contained function. Bundlers that keep function
 * names (wrangler does) wrap nested functions in a __name() helper that does
 * not exist in the page, hence the local stand-in.
 */
export function inline(fn: (...args: never[]) => unknown, ...args: unknown[]) {
  return `<script>(()=>{const __name=(f)=>f;(${fn.toString()})(${args.map(arg).join(",")})})()</script>`;
}

/**
 * An opaque origin has no storage: touching localStorage throws. Documents keep
 * their light/dark choice and checklists there, so give them a stand-in, seeded
 * synchronously through window.name and written back through the host.
 */
export function storageShim(appOrigin: string) {
  let seed: [string, string][] = [];
  try { seed = JSON.parse(window.name).pnsvStore ?? []; } catch { /* opened without a host */ }
  window.name = "";  // must not travel to whatever the frame shows next
  const make = (entries: [string, string][], save: (k: string | null, v: string | null) => void) => {
    const m = new Map(entries);
    const api: Record<string, unknown> = {
      getItem: (k: unknown) => m.get(String(k)) ?? null,
      setItem: (k: unknown, v: unknown) => { m.set(String(k), String(v)); save(String(k), String(v)); },
      removeItem: (k: unknown) => { m.delete(String(k)); save(String(k), null); },
      clear: () => { m.clear(); save(null, null); },
      key: (i: number) => [...m.keys()][i] ?? null,
    };
    return new Proxy(api, {
      get: (t, k) => (k === "length" ? m.size : typeof k === "string" && !(k in t) ? m.get(k) : t[k as string]),
      set: (_t, k, v) => { (api.setItem as (k: unknown, v: unknown) => void)(k, v); return true; },
      has: (t, k) => k in t || m.has(String(k)),
      deleteProperty: (_t, k) => { (api.removeItem as (k: unknown) => void)(k); return true; },
      ownKeys: () => [...m.keys()],
      getOwnPropertyDescriptor: (_t, k) =>
        (m.has(String(k)) ? { value: m.get(String(k)), writable: true, enumerable: true, configurable: true } : undefined),
    });
  };
  const local = make(seed, (k, v) => {
    if (parent !== window) parent.postMessage({ pnsvStore: { k, v } }, appOrigin);
  });
  Object.defineProperty(window, "localStorage", { configurable: true, value: local });
  Object.defineProperty(window, "sessionStorage", { configurable: true, value: make([], () => {}) });
}

/** Links, ⌘K, fragments, printing and the backlinks box, from inside the frame. */
export function docScript(o: DocScriptOptions) {
  const send = (m: unknown) => { if (parent !== window) parent.postMessage(m, o.appOrigin); };

  const st = document.createElement("style");
  st.textContent = ":root{scrollbar-width:thin} ::-webkit-scrollbar{width:8px;height:8px} ::-webkit-scrollbar-track{background:transparent} ::-webkit-scrollbar-thumb{background:rgba(127,138,148,.5);border-radius:8px} .pnsv-links{max-width:900px;margin:48px auto 0;padding:20px 24px 8px;border-top:1px solid rgba(127,138,137,.35);font-family:-apple-system,'PingFang TC',sans-serif}.pnsv-links h4{font:10.5px/1 ui-monospace,Menlo,monospace;letter-spacing:.14em;text-transform:uppercase;opacity:.55;margin:14px 0 8px}.pnsv-links a,.pnsv-out{display:inline-block;margin:0 10px 8px 0;font-size:13.5px;text-decoration:none;color:inherit;opacity:.8;border-bottom:1px solid rgba(127,138,137,.5)}.pnsv-links a:hover,.pnsv-out:hover{opacity:1}";
  document.head.appendChild(st);

  /** Where a link really goes. Links into the workspace resolve to their canonical app URL, never the signed one. */
  const resolve = (a: Element): { url: string; internal: boolean } | null => {
    const raw = a.getAttribute("href") ?? a.getAttribute("xlink:href");
    if (!raw || raw.startsWith("#")) return null;
    let u: URL;
    try { u = new URL(raw, document.baseURI); } catch { return null; }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.href.split("#")[0] === location.href.split("#")[0]) return null;
    if (u.origin === location.origin && u.pathname.startsWith(o.base + "/")) {
      return { url: `${o.appOrigin}/o/${o.slug}/d${u.pathname.slice(o.base.length)}${u.search}${u.hash}`, internal: true };
    }
    return { url: u.href, internal: u.origin === o.appOrigin && u.pathname.startsWith(`/o/${o.slug}/d/`) };
  };
  const fix = (a: Element | null | undefined) => {
    const to = a && resolve(a);
    if (!a || !to) return null;
    if (a.getAttribute("href") !== to.url) a.setAttribute("href", to.url);
    const target = a.getAttribute("target");
    // The frame cannot navigate the tab, and most sites refuse to be framed.
    if (!to.internal && (!target || /^_(self|top|parent)$/i.test(target))) {
      a.setAttribute("target", "_blank"); a.setAttribute("rel", "noopener");
    }
    return to;
  };
  const linkAt = (ev: Event) => (ev.target as Element | null)?.closest?.("a");
  document.querySelectorAll("a").forEach((a) => fix(a));
  // links added later are fixed just before they can be used
  for (const type of ["pointerdown", "focusin", "contextmenu"]) addEventListener(type, (ev) => fix(linkAt(ev)), true);

  document.addEventListener("click", (ev) => {
    if (ev.defaultPrevented || ev.button !== 0) return;
    const a = linkAt(ev);
    const to = fix(a);
    if (!a || !to?.internal) return;
    if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;
    const target = a.getAttribute("target");
    if (target && !/^_(self|top|parent)$/i.test(target)) return;
    ev.preventDefault();
    send({ pnsvOpen: to.url.slice(o.appOrigin.length) });
  });
  addEventListener("hashchange", () => send({ pnsvHash: location.hash }));
  // Now and then Chrome leaves a new cross-origin frame at the top although its URL has a fragment.
  addEventListener("load", () => requestAnimationFrame(() => {
    if (!location.hash || scrollY > 0) return;
    let id = location.hash.slice(1);
    try { id = decodeURIComponent(id); } catch { /* keep as is */ }
    document.getElementById(id)?.scrollIntoView();
  }));
  addEventListener("message", (ev) => {
    if (ev.source === parent && (ev.data as { pnsvPrint?: boolean })?.pnsvPrint) print();
  });
  // keystrokes inside the frame never reach the app page
  document.addEventListener("keydown", (ev) => {
    if (!(ev.metaKey || ev.ctrlKey)) return;
    const k = ev.key.toLowerCase();
    if (k === "k") { ev.preventDefault(); send({ pnsvPalette: true }); }
    if (k === "p") { ev.preventDefault(); print(); }
  });

  // Players nested in the sandbox inherit it and may refuse to run.
  document.querySelectorAll<HTMLIFrameElement>("iframe[src^='http']").forEach((f) => {
    const a = document.createElement("a");
    a.className = "pnsv-out"; a.href = f.src; a.target = "_blank"; a.rel = "noopener";
    a.textContent = "開新分頁 ↗";
    f.after(a);
  });

  if (o.outs.length || o.ins.length) {
    const box = document.createElement("div");
    box.className = "pnsv-links";
    for (const [label, docs] of [["links to", o.outs], ["linked from", o.ins]] as const) {
      if (!docs.length) continue;
      const h = document.createElement("h4"); h.textContent = label; box.append(h);
      for (const d of docs) {
        const a = document.createElement("a");
        a.href = `${o.appOrigin}/o/${o.slug}/d${d.path.split("/").map(encodeURIComponent).join("/")}`;
        a.textContent = d.title;
        box.append(a);
      }
    }
    document.body.appendChild(box);
  }
}

export type FrameHostOptions = {
  slug: string; src: string; title: string; sandbox: string; hash?: string;
  /** Inline host page: mirror fragments to the address bar and follow links by navigating. */
  standalone?: boolean;
  onOpen?: (path: string, hash: string) => void;
  onPalette?: () => void;
};

/** Creates the document frame inside `host` and answers its messages. Returns cleanup. */
export function mountDocFrame(host: HTMLElement, o: FrameHostOptions) {
  const storeKey = `pnsv-doc-store:${o.slug}`;
  const MAX = 262144;
  const read = (): Map<string, string> => {
    try { return new Map(JSON.parse(localStorage.getItem(storeKey) ?? "[]")); } catch { return new Map(); }
  };
  const seed = read();
  // Light/dark choices made before documents were isolated lived directly on
  // this origin. Nothing else is carried over: which workspace wrote it is unknown.
  try {
    for (const k of Object.keys(localStorage)) {
      const v = localStorage.getItem(k) ?? "";
      if (/(^|-)theme(-|$)/i.test(k) && /^[a-z]{1,12}$/.test(v) && !seed.has(k)) seed.set(k, v);
    }
  } catch { /* storage blocked */ }

  const frame = document.createElement("iframe");
  frame.title = o.title;
  // NEVER add allow-same-origin: it hands the document this page's session.
  frame.setAttribute("sandbox", o.sandbox);
  frame.setAttribute("allow", "clipboard-write *; fullscreen *");
  frame.referrerPolicy = "no-referrer";
  frame.name = JSON.stringify({ pnsvStore: [...seed] });
  frame.src = o.src + (o.hash ?? "");
  frame.style.cssText = "display:block;width:100%;height:100%;border:0";
  frame.addEventListener("load", () => { if (o.standalone) frame.focus(); });

  const onMessage = (ev: MessageEvent) => {
    // The frame's origin is "null", like any other sandbox; only its window identifies it.
    if (ev.source !== frame.contentWindow || !ev.data || typeof ev.data !== "object") return;
    const d = ev.data as { pnsvOpen?: unknown; pnsvPalette?: unknown; pnsvHash?: unknown; pnsvStore?: { k?: unknown; v?: unknown } };
    if (d.pnsvPalette === true) { o.onPalette?.(); return; }
    if (typeof d.pnsvHash === "string") {
      if (o.standalone && (d.pnsvHash === "" || d.pnsvHash.startsWith("#"))) {
        history.replaceState(null, "", location.pathname + location.search + d.pnsvHash);
      }
      return;
    }
    if (typeof d.pnsvOpen === "string") {
      const u = new URL(d.pnsvOpen, location.origin);
      const prefix = `/o/${o.slug}/d/`;
      if (u.origin !== location.origin || !u.pathname.startsWith(prefix)) return;
      if (o.standalone) { location.href = u.href; return; }
      let path = u.pathname.slice(prefix.length - 1);
      try { path = decodeURIComponent(path); } catch { /* keep as sent */ }
      if (/\.(css|js|png|jpe?g|gif|svg|webp|ico|woff2?|ttf|pdf)$/i.test(path)) { open(u.href, "_blank", "noopener"); return; }
      o.onOpen?.(path.replace(/\.(html|md)$/, ""), u.hash);
      return;
    }
    if (d.pnsvStore && typeof d.pnsvStore === "object") {
      const { k, v } = d.pnsvStore;
      const all = read();
      if (k === null) all.clear();
      else if (typeof k !== "string") return;
      else if (typeof v === "string") all.set(k, v);
      else all.delete(k);
      const json = JSON.stringify([...all]);
      try { if (json.length <= MAX) localStorage.setItem(storeKey, json); } catch { /* quota or blocked */ }
    }
  };
  const onHash = () => { if (o.standalone) frame.src = o.src + location.hash; };
  const onKey = (ev: KeyboardEvent) => {
    if (o.standalone && (ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "p") {
      ev.preventDefault(); frame.contentWindow?.postMessage({ pnsvPrint: true }, "*");
    }
  };
  addEventListener("message", onMessage);
  addEventListener("hashchange", onHash);
  addEventListener("keydown", onKey);
  host.append(frame);
  return () => {
    removeEventListener("message", onMessage); removeEventListener("hashchange", onHash); removeEventListener("keydown", onKey);
    frame.remove();
  };
}
