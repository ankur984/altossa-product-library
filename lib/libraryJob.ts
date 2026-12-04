// What a background Library import does next. No server imports: the page uses this too.
export const MAX_DISCOVERED_PRODUCTS = 5000;
/** One step is limited to five minutes, so a job silent for longer than this has died. */
export const JOB_STALE_MS = 12 * 60_000;

export type LibraryAction = "start" | "process" | "retry_failed" | "discover_more" | "images" | "qa";
export interface LibraryJob {
  action: LibraryAction;
  retryBatches?: number;
  /** Failed pages have already had their second try. */
  retried?: boolean;
  offset?: number;
}

export function isJobActive(run: { control_state: string | null; updated_at: string }, now = Date.now()): boolean {
  return ["running", "pause_requested", "stop_requested"].includes(run.control_state ?? "") &&
    now - Date.parse(run.updated_at) < JOB_STALE_MS;
}

/** The step after a batch, or null when the import is done. */
export function afterBatch(
  job: LibraryJob,
  run: { nextIndex: number; discovered: number; discoveryTruncated: boolean; failed: number },
): LibraryJob | null {
  const retried = job.retried || job.action === "retry_failed" || undefined;
  const next = (action: LibraryAction): LibraryJob => (retried ? { action, retried } : { action });
  if (job.action === "retry_failed") {
    const left = (job.retryBatches ?? 1) - 1;
    if (left > 0) return { action: "retry_failed", retryBatches: left, retried };
  }
  if (run.nextIndex < run.discovered) return next("process");
  if (job.action === "retry_failed") return null;
  if (run.discoveryTruncated && run.discovered < MAX_DISCOVERED_PRODUCTS) return next("discover_more");
  // Timeouts and busy moments often pass on a second try.
  return run.failed > 0 && !retried ? { action: "retry_failed", retried: true } : null;
}
