"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

function subscribeToLocation(callback: () => void) {
  window.addEventListener("popstate", callback);
  return () => window.removeEventListener("popstate", callback);
}

function getRenderLockStatus() {
  return new URLSearchParams(window.location.search).get("render-lock") === "1";
}

function getServerRenderLockStatus() {
  return false;
}

export function SimulatedIncidentOverlay() {
  const [dismissed, setDismissed] = useState(false);
  const enabled = useSyncExternalStore(
    subscribeToLocation,
    getRenderLockStatus,
    getServerRenderLockStatus,
  );
  const visible = enabled && !dismissed;

  useEffect(() => {
    if (!visible) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDismissed(true);
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [visible]);

  if (!visible) return null;

  return (
    <div className="fixed inset-0 z-[10000] flex items-center justify-center bg-[#020504]/75 p-4 backdrop-blur-md">
      <section
        aria-labelledby="incident-title"
        aria-modal="true"
        className="w-full max-w-2xl overflow-hidden rounded-xl border border-emerald-500/40 bg-[#050908] font-mono text-emerald-100 shadow-[0_0_80px_rgba(16,185,129,0.2)]"
        role="alertdialog"
      >
        <header className="flex items-center justify-between border-b border-emerald-500/20 bg-[#09110e] px-5 py-3">
          <div className="flex items-center gap-3 text-xs tracking-[0.18em] text-emerald-300">
            <span className="h-2.5 w-2.5 rounded-full bg-red-500 shadow-[0_0_12px_rgba(239,68,68,0.8)]" />
            ALTOSSA // RUNTIME SUPERVISOR
          </div>
          <button
            aria-label="Close diagnostic overlay"
            className="rounded px-2 py-1 text-lg leading-none text-emerald-500 hover:bg-emerald-950 hover:text-emerald-200"
            onClick={() => setDismissed(true)}
            type="button"
          >
            ×
          </button>
        </header>

        <div className="space-y-6 p-6 sm:p-8">
          <div className="flex gap-4">
            <div className="mt-1 h-fit rounded border border-red-500/40 bg-red-950/40 px-2 py-1 text-[10px] font-bold tracking-widest text-red-300">
              FATAL
            </div>
            <div>
              <h1 className="text-xl font-semibold tracking-wide text-white sm:text-2xl" id="incident-title">
                Render worker stopped responding
              </h1>
              <p className="mt-2 text-sm leading-6 text-emerald-100/60">
                A recursive lock was detected while rebuilding the interface state.
              </p>
            </div>
          </div>

          <div className="space-y-2 rounded-lg border border-emerald-500/15 bg-black/50 p-4 text-xs leading-5 sm:text-sm">
            <p><span className="text-emerald-500">[16:47:03.421]</span> ERROR 0xA17F: render lock not released</p>
            <p><span className="text-emerald-500">[16:47:03.422]</span> wait chain: catalogHydrator → retryQueue → catalogHydrator</p>
            <p><span className="text-emerald-500">[16:47:03.423]</span> recovery probe 3/3: worker is still waiting</p>
            <p className="text-red-300"><span className="text-emerald-500">[16:47:03.424]</span> manual intervention required</p>
          </div>

          <div className="flex flex-col gap-4 border-t border-emerald-500/20 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <p className="text-[11px] tracking-wide text-emerald-100/45">
              TRACE: 7F-2A-LOCK • SESSION: UNRESPONSIVE
            </p>
            <button
              className="rounded-md border border-emerald-500/50 bg-emerald-950/60 px-4 py-2 text-xs font-semibold tracking-wider text-emerald-200 transition hover:bg-emerald-900"
              onClick={() => setDismissed(true)}
              type="button"
            >
              ACKNOWLEDGE
            </button>
          </div>
        </div>
      </section>
    </div>
  );
}
