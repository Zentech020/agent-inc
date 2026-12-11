import { NextResponse, type NextRequest } from "next/server";
import { ADMIN_COOKIE, adminPassword, verifySession } from "./src/web/auth";

/** Gate /admin. Pages and server actions check the session again themselves (requireAdmin). */
export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  if (pathname === "/admin/login") return NextResponse.next();
  const ok = await verifySession(request.cookies.get(ADMIN_COOKIE)?.value, adminPassword());
  if (ok) return NextResponse.next();
  const url = request.nextUrl.clone();
  url.pathname = "/admin/login";
  url.search = "";
  return NextResponse.redirect(url);
}

export const config = {
  matcher: ["/admin", "/admin/:path*"],
};
