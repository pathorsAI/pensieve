"use client";
import { useState, type FormEvent } from "react";
import { Loader2 } from "lucide-react";
import { authClient } from "@/lib/auth-client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

const SLUG = "[a-z0-9]+(-[a-z0-9]+)*";

export function NewWorkspaceForm() {
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function create(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError("");
    const r = await authClient.organization.create({ name: name.trim(), slug });
    if (r.error) {
      setError(r.error.message ?? "failed");
      setBusy(false);
      return;
    }
    globalThis.location.href = `/o/${slug}/settings`;
  }

  return (
    <form onSubmit={create} className="flex flex-col gap-3 max-w-md">
      <label className="text-sm">名稱
        <Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="Acme" />
      </label>
      <label className="text-sm">網址代號（小寫英數與連字號）
        <Input required pattern={SLUG} maxLength={48} className="mono" value={slug}
          onChange={(e) => setSlug(e.target.value.toLowerCase())} placeholder="acme" />
      </label>
      <Button type="submit" className="self-start" disabled={busy || !name.trim() || !slug}>
        {busy && <Loader2 className="size-3.5 animate-spin" />}建立</Button>
      {error && <p className="text-sm" style={{ color: "var(--risk)" }}>✗ {error}</p>}
    </form>
  );
}
