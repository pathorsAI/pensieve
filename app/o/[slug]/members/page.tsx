import { redirect } from "next/navigation";
import { eq } from "drizzle-orm";
import { accessUrl, requireMember } from "@/lib/access";
import { db } from "@/lib/db";
import * as schema from "@/lib/schema";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { InviteForm } from "./invite-form";
import { RoleSelect } from "./role-select";

export default async function Members({ params }: Readonly<{ params: Promise<{ slug: string }> }>) {
  const { slug } = await params;
  const access = await requireMember(slug);
  if (!access) redirect(accessUrl(`/o/${slug}/members`));
  const members = await db.select({ id: schema.member.id, name: schema.user.name, email: schema.user.email, role: schema.member.role })
    .from(schema.member).innerJoin(schema.user, eq(schema.member.userId, schema.user.id))
    .where(eq(schema.member.organizationId, access.org.id));
  const invites = (await db.select().from(schema.invitation)
    .where(eq(schema.invitation.organizationId, access.org.id))).filter((i) => i.status === "pending");
  // better-auth enforces the same rules on the server; this only decides what to show.
  const isOwner = access.role === "owner";
  const canInvite = isOwner || access.role === "admin";
  return (
    <main className="page">
      <div className="sub"><a href={`/o/${slug}`} className="no-underline">← {access.org.name}</a></div>
      <h1>Members</h1>
      <Table>
        <TableHeader><TableRow><TableHead>name</TableHead><TableHead>email</TableHead><TableHead>role</TableHead></TableRow></TableHeader>
        <TableBody>
          {members.map((m) => (
            <TableRow key={m.email}><TableCell>{m.name}</TableCell><TableCell>{m.email}</TableCell>
              <TableCell>{isOwner
                ? <RoleSelect orgId={access.org.id} memberId={m.id} email={m.email} role={m.role} />
                : <Badge variant={m.role === "owner" ? "default" : "secondary"}>{m.role}</Badge>}</TableCell></TableRow>
          ))}
        </TableBody>
      </Table>
      {canInvite && <><h2>Invite</h2><InviteForm orgId={access.org.id} canInviteOwner={isOwner} /></>}
      {invites.length > 0 && (
        <>
          <h2>Pending invitations</h2>
          <Table>
            <TableHeader><TableRow><TableHead>email</TableHead><TableHead>role</TableHead><TableHead>accept link</TableHead></TableRow></TableHeader>
            <TableBody>
              {invites.map((i) => (
                <TableRow key={i.id}><TableCell>{i.email}</TableCell><TableCell>{i.role}</TableCell>
                  <TableCell className="mono text-xs">/accept/{i.id}</TableCell></TableRow>
              ))}
            </TableBody>
          </Table>
          <p className="text-sm mt-2" style={{ color: "var(--ink-3)" }}>把 accept link（完整網址）貼給對方，登入後開啟即可加入。</p>
        </>
      )}
    </main>
  );
}
