"use client";

import { useSyncExternalStore } from "react";
import { isOffline, pendingCount, subscribeSyncState } from "@/lib/offline";

/** Shows when there's no signal, or while check-offs are waiting to be sent. */
export default function SyncBadge() {
  const label = useSyncExternalStore(
    subscribeSyncState,
    () => (isOffline() ? "Offline" : pendingCount() > 0 ? "Saving…" : ""),
    () => ""
  );
  if (!label) return null;
  return (
    <span role="status" title="Your check-offs are saved on this device" className="text-xs font-semibold text-[#E5B122]">
      {label}
    </span>
  );
}
