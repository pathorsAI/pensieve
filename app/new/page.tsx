import type { Metadata } from "next";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { accessUrl } from "@/lib/access";
import { auth } from "@/lib/auth";
import { NewWorkspaceForm } from "./new-workspace-form";

export const metadata: Metadata = { title: "新增 workspace · Pensieve" };

export default async function NewWorkspace() {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) redirect(accessUrl("/new"));
  return (
    <main className="page">
      <div className="sub"><a href="/" className="no-underline">← 回到 workspace</a></div>
      <h1>新增 workspace</h1>
      <p className="text-sm leading-relaxed max-w-xl mb-5" style={{ color: "var(--ink-3)" }}>
        每個 workspace 的文件、成員與分享連結各自獨立。你會以 {session.user.email} 成為 owner，建好後再到 settings 掛 GitHub repo。
      </p>
      <NewWorkspaceForm />
    </main>
  );
}
