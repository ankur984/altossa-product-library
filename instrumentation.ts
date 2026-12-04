export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { isServerlessBatchIntakeRuntime } = await import("@/lib/bulk/batchIntakeDiagnosticsFile");
  if (isServerlessBatchIntakeRuntime() ||
    !process.env.NEXT_PUBLIC_SUPABASE_URL ||
    !process.env.SUPABASE_SERVICE_ROLE_KEY) return;

  const { startLocalBatchIntakeScheduler } = await import("@/lib/bulk/batchIntakeScheduler");
  startLocalBatchIntakeScheduler();
}

