"use client";

import { useEffect, useState } from "react";
import { isOpenAt, msToNextMinute } from "@/lib/hours";

/**
 * "Open now", re-evaluated in the browser at every minute boundary: the page never shows a stale
 * open/closed state, even if it was rendered long ago. Starts from the server's value (no hydration mismatch).
 */
export function useOpenNow(hours: { open: number; close: number; timeZone: string }, initial: boolean): boolean {
  const [open, setOpen] = useState(initial);
  useEffect(() => {
    let t: ReturnType<typeof setTimeout>;
    const tick = () => {
      const now = new Date();
      setOpen(isOpenAt(hours.open, hours.close, now, hours.timeZone));
      t = setTimeout(tick, msToNextMinute(now));
    };
    tick();
    const onVisible = () => {
      if (document.visibilityState === "visible") {
        clearTimeout(t);
        tick();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearTimeout(t);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [hours.open, hours.close, hours.timeZone]);
  return open;
}
