/**
 * Admin sessions: a cookie holding `<expiresAtMs>.<hmac>` signed with ADMIN_PASSWORD (changing the
 * password logs everyone out). Web Crypto only, so it runs in proxy.ts and in server code alike.
 * With ADMIN_PASSWORD unset, /admin is closed.
 */

export const ADMIN_COOKIE = "arena_admin";
export const SESSION_TTL_MS = 7 * 24 * 3_600_000;
const MIN_PASSWORD_LENGTH = 12;

const enc = new TextEncoder();

export function adminPassword(env: Record<string, string | undefined> = process.env): string | null {
  const p = env.ADMIN_PASSWORD;
  return p && p.length >= MIN_PASSWORD_LENGTH ? p : null;
}

async function hmac(key: string, data: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
  return Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Constant-time comparison (both sides are hashed first, so lengths never leak). */
async function safeEqual(a: string, b: string): Promise<boolean> {
  const [ha, hb] = await Promise.all([hmac("cmp", a), hmac("cmp", b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

export async function checkPassword(given: string, password: string | null): Promise<boolean> {
  if (!password) return false;
  return safeEqual(given, password);
}

export async function createSession(password: string, now = Date.now()): Promise<string> {
  const exp = String(now + SESSION_TTL_MS);
  return `${exp}.${await hmac(password, `admin:${exp}`)}`;
}

export async function verifySession(token: string | undefined, password: string | null, now = Date.now()): Promise<boolean> {
  if (!token || !password) return false;
  const [exp, sig] = token.split(".");
  if (!exp || !sig || !/^\d+$/.test(exp) || Number(exp) < now) return false;
  return safeEqual(sig, await hmac(password, `admin:${exp}`));
}
