"use client";

import { ReactNode, useEffect } from "react";
import { usePathname } from "next/navigation";
import TopHeader from "./TopHeader";
import BottomNav from "./BottomNav";
import ProtectedRoute from "./ProtectedRoute";
import PWAOnboarding from "./PWAOnboarding";

interface AppShellProps {
  children: ReactNode;
}

export default function AppShell({ children }: AppShellProps) {
  const pathname = usePathname();
  const isLoginPage = pathname === "/login";

  // Initialize cache DB on mount (hook must run unconditionally before any early return)
  useEffect(() => {
    import("@/lib/db").then(({ initDB }) => {
      initDB().catch(console.error);
    });
  }, []);

  // Send check-offs saved without signal: on open, on return, and when back online.
  useEffect(() => {
    const sync = () => {
      if (document.visibilityState !== "visible") return;
      import("@/lib/db").then(({ syncPendingCompletions }) => syncPendingCompletions()).catch(console.error);
    };
    sync();
    window.addEventListener("online", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("online", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, []);

  // Service worker: lets the app open without signal.
  useEffect(() => {
    if (process.env.NODE_ENV !== "production" || !("serviceWorker" in navigator)) return;
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch(console.error);
  }, []);

  // The break reminders belong to the ADHD plan, so only schedule them for it.
  useEffect(() => {
    if (isLoginPage) return;
    Promise.all([import("@/lib/db"), import("@/lib/reminders")])
      .then(async ([{ getActiveProgram }, { loadReminders, scheduleTodayReminders, notificationPermission }]) => {
        if (notificationPermission() !== "granted") return;
        if ((await getActiveProgram()) === "adhd") scheduleTodayReminders(loadReminders());
      })
      .catch(console.error);
  }, [isLoginPage]);

  // Hydrate the synced completion-sound preference into the local cache so it
  // carries across devices (triggerCompletion reads the cache synchronously).
  useEffect(() => {
    Promise.all([import("@/lib/db"), import("@/utils/haptics")]).then(
      ([{ getCompletionSoundSetting }, { setSoundEnabled }]) => {
        getCompletionSoundSetting().then((remote) => {
          if (remote !== undefined) setSoundEnabled(remote);
        });
      }
    );
  }, []);

  // Don't show navigation on login page
  if (isLoginPage) {
    return <>{children}</>;
  }

  return (
    <ProtectedRoute>
      <div className="min-h-screen bg-white dark:bg-black">
        <TopHeader />
        <PWAOnboarding />

        {/* Main content with padding for fixed header and nav */}
        <main className="pt-[calc(60px+env(safe-area-inset-top))] pb-[calc(70px+env(safe-area-inset-bottom))]">
          {children}
        </main>

        <BottomNav />
      </div>
    </ProtectedRoute>
  );
}
