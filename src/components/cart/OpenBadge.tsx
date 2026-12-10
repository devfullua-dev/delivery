"use client";

import { useOpenNow } from "../useOpenNow";

export function OpenBadge({ open, close, timeZone, initial }: { open: number; close: number; timeZone: string; initial: boolean }) {
  const isOpen = useOpenNow({ open, close, timeZone }, initial);
  return isOpen ? (
    <span className="badge badge-ok" data-testid="open-state" data-open="true">Відкрито</span>
  ) : (
    <span className="badge badge-danger" data-testid="open-state" data-open="false">Зачинено</span>
  );
}
