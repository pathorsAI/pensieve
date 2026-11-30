"use client";
import { useEffect, useState } from "react";
import { Check, ChevronsUpDown, Lock } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";

type Member = { id: string; name: string; email: string };
type Rule = { id: string; prefix: string; userIds: string[] };

const label = (m: Member | undefined, id: string) => m?.name || m?.email || id;

function MemberPicker({ members, value, onChange }: Readonly<{
  members: Member[]; value: string[]; onChange: (ids: string[]) => void;
}>) {
  const [open, setOpen] = useState(false);
  const byId = new Map(members.map((m) => [m.id, m]));
  const toggle = (id: string) => onChange(value.includes(id) ? value.filter((v) => v !== id) : [...value, id]);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" role="combobox" className="w-[300px] justify-between font-normal">
          <span className="truncate">
            {value.length ? value.map((id) => label(byId.get(id), id)).join(", ") : "選成員…"}
          </span>
          <ChevronsUpDown className="size-3.5 opacity-50" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[300px] p-0">
        <Command>
          <CommandInput placeholder="搜尋成員…" />
          <CommandList>
            <CommandEmpty>找不到。</CommandEmpty>
            <CommandGroup>
              {members.map((m) => (
                <CommandItem key={m.id} value={`${m.name} ${m.email}`} onSelect={() => toggle(m.id)}>
                  <Check className={cn("size-3.5", value.includes(m.id) ? "opacity-100" : "opacity-0")} />
                  <span>{m.name}</span>
                  <span className="mono text-[11px]" style={{ color: "var(--ink-3)" }}>{m.email}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

function RuleRow({ rule, members, slug, setMsg, reload }: Readonly<{
  rule: Rule; members: Member[]; slug: string; setMsg: (m: string) => void; reload: () => void;
}>) {
  const [prefix, setPrefix] = useState(rule.prefix);
  const [userIds, setUserIds] = useState(rule.userIds);
  const dirty = prefix !== rule.prefix
    || userIds.length !== rule.userIds.length || userIds.some((id) => !rule.userIds.includes(id));
  return (
    <TableRow>
      <TableCell>
        <span className="flex items-center gap-1.5">
          <Lock className="size-3.5 shrink-0" style={{ color: "var(--ink-3)" }} aria-hidden />
          <Input className="w-40 h-7 mono text-xs" value={prefix} onChange={(e) => setPrefix(e.target.value)} />
        </span>
      </TableCell>
      <TableCell><MemberPicker members={members} value={userIds} onChange={setUserIds} /></TableCell>
      <TableCell className="whitespace-nowrap text-right">
        <Button size="sm" disabled={!dirty} onClick={async () => {
          const r = await fetch(`/api/path-access?org=${encodeURIComponent(slug)}`, {
            method: "PATCH", headers: { "content-type": "application/json" },
            body: JSON.stringify({ id: rule.id, prefix, userIds }),
          });
          const d = await r.json();
          setMsg(r.ok ? `✓ 已更新 ${d.prefix}` : `✗ ${d.error}`);
          reload();
        }}>Save</Button>
        <Button variant="ghost" size="sm" className="ml-1" style={{ color: "var(--risk)" }} onClick={async () => {
          if (!confirm(`取消 ${rule.prefix} 的私人設定？底下的文件會回到全 workspace 可見。`)) return;
          await fetch(`/api/path-access?org=${encodeURIComponent(slug)}`, {
            method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: rule.id }),
          });
          setMsg("✓ 已移除");
          reload();
        }}>移除</Button>
      </TableCell>
    </TableRow>
  );
}

export function PrivateFolders({ slug }: Readonly<{ slug: string }>) {
  const [rules, setRules] = useState<Rule[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [prefix, setPrefix] = useState("");
  const [userIds, setUserIds] = useState<string[]>([]);
  const [msg, setMsg] = useState("");

  const load = () => {
    fetch(`/api/path-access?org=${encodeURIComponent(slug)}`).then((r) => r.json()).then((d) => {
      setRules(d.rules ?? []); setMembers(d.members ?? []); setCanManage(!!d.canManage);
      // Whoever creates a folder starts on its list, so nobody locks themselves out by accident.
      if (d.me) setUserIds((cur) => (cur.length ? cur : [d.me]));
    });
  };
  useEffect(load, [slug]);

  if (!canManage) return null;
  return (
    <>
      <h2 className="mt-10">Private folders</h2>
      <Table>
        <TableHeader><TableRow>
          <TableHead>folder</TableHead><TableHead>members</TableHead><TableHead />
        </TableRow></TableHeader>
        <TableBody>
          {rules.map((r) => (
            <RuleRow key={`${r.id}:${r.prefix}:${r.userIds.join(",")}`} rule={r} members={members}
              slug={slug} setMsg={setMsg} reload={load} />
          ))}
        </TableBody>
      </Table>
      <div className="flex flex-wrap gap-2 mt-3">
        <Input className="w-44 mono" value={prefix} onChange={(e) => setPrefix(e.target.value)} placeholder="/core" />
        <MemberPicker members={members} value={userIds} onChange={setUserIds} />
        <Button disabled={!prefix.trim()} onClick={async () => {
          const r = await fetch(`/api/path-access?org=${encodeURIComponent(slug)}`, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ prefix, userIds }),
          });
          const d = await r.json();
          if (r.ok) { setPrefix(""); setMsg(`✓ ${d.prefix} 已設為私人`); load(); }
          else setMsg(`✗ ${d.error}`);
        }}>Add folder</Button>
      </div>
      <p className="text-sm mt-2" style={{ color: "var(--ink-3)" }}>{msg}</p>
    </>
  );
}
