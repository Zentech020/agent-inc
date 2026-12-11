"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

/** Re-render the server page every `seconds` (paused while the tab is hidden). */
export function AutoRefresh({ seconds, renderedAt }: { seconds: number; renderedAt: string }) {
  const router = useRouter();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    const refresh = setInterval(() => {
      if (document.visibilityState === "visible") router.refresh();
    }, seconds * 1000);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const onVisible = () => document.visibilityState === "visible" && router.refresh();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(refresh);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [router, seconds]);

  const age = Math.max(0, Math.round((now - new Date(renderedAt).getTime()) / 1000));
  return (
    <span className="refresh" title={`Refreshes every ${seconds}s`} suppressHydrationWarning>
      <span className="pulse" aria-hidden /> Live · updated {age}s ago
    </span>
  );
}
