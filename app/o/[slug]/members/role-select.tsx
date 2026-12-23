"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { authClient } from "@/lib/auth-client";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";

type Role = "member" | "admin" | "owner";

/** Owner-only. A workspace may have several owners, so handing one over is: promote them, then demote yourself. */
export function RoleSelect({ orgId, memberId, email, role }: Readonly<{ orgId: string; memberId: string; email: string; role: string }>) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function change(next: Role) {
    if (next === role) return;
    if ((next === "owner" || role === "owner") && !confirm(`把 ${email} 從 ${role} 改成 ${next}？`)) return;
    setBusy(true);
    setError("");
    const r = await authClient.organization.updateMemberRole({ memberId, role: next, organizationId: orgId });
    setBusy(false);
    if (r.error) setError(r.error.message ?? "failed");
    else router.refresh();
  }

  return (
    <span className="flex items-center gap-2">
      <Select value={role} disabled={busy} onValueChange={(v) => change(v as Role)}>
        <SelectTrigger className="w-28 h-7" aria-label={`${email} role`}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="member">member</SelectItem>
          <SelectItem value="admin">admin</SelectItem>
          <SelectItem value="owner">owner</SelectItem>
        </SelectContent>
      </Select>
      {error && <span className="text-xs" style={{ color: "var(--risk)" }}>✗ {error}</span>}
    </span>
  );
}
