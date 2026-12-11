/** Result of the last admin action, passed back in the URL by the server action's redirect. */
export async function Notice({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const notice = typeof sp.notice === "string" ? sp.notice.slice(0, 500) : null;
  if (!notice) return null;
  return <p className={`notice ${sp.kind === "error" ? "error" : "ok"}`} role="status">{notice}</p>;
}
