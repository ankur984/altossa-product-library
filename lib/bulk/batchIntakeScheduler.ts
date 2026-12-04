import { isServerlessBatchIntakeRuntime } from "@/lib/bulk/batchIntakeDiagnosticsFile";
import { recoverNextBatchIntakeWork } from "@/lib/bulk/batchIntakeService";

const LOCAL_POLL_MS = 15_000;

type SchedulerState = {
  timer?: ReturnType<typeof setInterval>;
  busy: boolean;
};

declare global {
  var __altossaBatchIntakeScheduler: SchedulerState | undefined;
}

export function startLocalBatchIntakeScheduler(): void {
  if (global.__altossaBatchIntakeScheduler || isServerlessBatchIntakeRuntime()) return;
  const state: SchedulerState = { busy: false };
  global.__altossaBatchIntakeScheduler = state;
  const tick = async () => {
    if (state.busy) return;
    state.busy = true;
    try {
      await recoverNextBatchIntakeWork();
    } catch (error) {
      console.error("Local Batch Intake recovery tick failed", {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      state.busy = false;
    }
  };
  state.timer = setInterval(() => { void tick(); }, LOCAL_POLL_MS);
  state.timer.unref?.();
  void tick();
}

