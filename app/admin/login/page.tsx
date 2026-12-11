import type { Metadata } from "next";
import { connection } from "next/server";
import { adminPassword } from "@/web/auth";
import { LoginForm } from "./LoginForm";

export const metadata: Metadata = { title: "Admin · Agent Arena", robots: { index: false } };

export default async function LoginPage() {
  await connection(); // ADMIN_PASSWORD is read at request time, not baked in at build
  const enabled = adminPassword() !== null;
  return (
    <main className="admin login">
      <h1>Agent Arena admin</h1>
      {enabled ? <LoginForm /> : <p className="notice error">Admin is disabled. Set ADMIN_PASSWORD (12+ characters) and restart.</p>}
    </main>
  );
}
