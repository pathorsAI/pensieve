"use client";
import { useEffect, useRef, useState } from "react";
import { mountDocFrame } from "@/lib/doc-client";

/** A document inside the workspace shell, in its isolated frame (lib/doc-frame.ts). Key it by path. */
export function DocFrame({ slug, path, title, hash, onOpen, onPalette }: Readonly<{
  slug: string; path: string; title: string; hash?: string;
  onOpen: (path: string, hash: string) => void; onPalette: () => void;
}>) {
  const host = useRef<HTMLDivElement>(null);
  const [error, setError] = useState<string | null>(null);
  // the frame outlives renders; it must call the current handlers
  const live = useRef({ onOpen, onPalette, title, hash });
  live.current = { onOpen, onPalette, title, hash };

  useEffect(() => {
    let cleanup: (() => void) | undefined;
    let alive = true;
    fetch(`/api/doc-frame?${new URLSearchParams({ org: slug, path })}`).then(async (r) => {
      if (!alive || !host.current) return;
      if (!r.ok) { setError(r.status === 404 ? "找不到這份文件。" : "無法開啟文件，請重新整理或重新登入。"); return; }
      const { src, sandbox } = await r.json() as { src: string; sandbox: string };
      if (!alive || !host.current) return;
      cleanup = mountDocFrame(host.current, { slug, src, sandbox, title: live.current.title, hash: live.current.hash,
        onOpen: (p, h) => live.current.onOpen(p, h), onPalette: () => live.current.onPalette() });
    }).catch(() => { if (alive) setError("無法開啟文件，請檢查網路後重新整理。"); });
    return () => { alive = false; cleanup?.(); };
  }, [slug, path]);

  return (
    <div ref={host} style={{ flex: 1, minWidth: 0 }}>
      {error && <div style={{ padding: 24, fontSize: 13.5, color: "var(--ink-3)" }}>{error}</div>}
    </div>
  );
}
