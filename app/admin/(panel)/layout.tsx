import type { Metadata } from "next";
import Link from "next/link";
import type { ReactNode } from "react";
import { requireAdmin } from "@/web/session";
import { logout } from "../actions";

export const metadata: Metadata = { title: "Admin · Agent Arena", robots: { index: false } };

export default async function AdminLayout({ children }: { children: ReactNode }) {
  await requireAdmin();
  return (
    <div className="admin">
      <nav className="admin-nav">
        <strong>Arena admin</strong>
        <Link href="/admin">Overview</Link>
        <Link href="/admin/approvals">Approvals</Link>
        <Link href="/admin/posts">Post drafts</Link>
        <Link href="/admin/runs">Runs</Link>
        <Link href="/live" target="_blank">Live page ↗</Link>
        <form action={logout} className="nav-right"><button type="submit" className="link">Sign out</button></form>
      </nav>
      {children}
    </div>
  );
}
