import { createHash, randomUUID } from "node:crypto";
import type { ExtractedProductData } from "@/lib/types";

export type BatchControlAction = "pause" | "stop" | "resume";

export interface BatchTransferItemState {
  id: string;
  brand_job_id: string;
  status: string;
  approved: boolean;
  transfer_status?: string | null;
  brand_import_run_id?: string | null;
}

export interface BatchDiagnosticInput {
  batch_intake_id: string;
  brand_job_id?: string | null;
  item_id?: string | null;
  source_url?: string | null;
  stage: string;
  status: string;
  started_at?: string;
  finished_at?: string | null;
  duration_ms?: number | null;
  retry_count?: number;
  progress?: Record<string, unknown>;
  error?: string | null;
  details?: unknown;
}

export type BatchIntakeEvidenceUpdate = Partial<Pick<
  ExtractedProductData,
  | "brandName"
  | "name"
  | "designerName"
  | "categoryHintSource"
  | "sourceCategoryHint"
  | "categoryEvidence"
  | "description"
  | "materials"
  | "dimensions"
  | "imagesLowConfidence"
>>;

const SENSITIVE_QUERY_KEY = /^(?:access[_-]?token|api[_-]?key|auth|authorization|key|password|session|signature|token)$/i;
const MAX_DIAGNOSTIC_DETAILS_LENGTH = 4_000;

export function shouldRunRequestedBatchDiscoveryRetry(
  status: string,
  retryCount: number,
  maxAttempts = 2,
): boolean {
  const attempt = Math.max(0, Math.floor(retryCount));
  const limit = Math.max(1, Math.floor(maxAttempts));
  return ["partial", "failed"].includes(status) && attempt < limit;
}

export function mergeBatchIntakeEvidenceData(
  current: ExtractedProductData,
  updates: BatchIntakeEvidenceUpdate,
): ExtractedProductData {
  return {
    ...current,
    ...updates,
    identityAttributes: {
      ...current.identityAttributes,
      brandName: updates.brandName !== undefined
        ? updates.brandName
        : current.identityAttributes.brandName,
      modelName: updates.name ?? current.identityAttributes.modelName,
      designerName: updates.designerName ?? current.identityAttributes.designerName,
      materials: updates.materials ?? current.identityAttributes.materials,
    },
  };
}

export function transitionBatchControl(
  status: string,
  action: BatchControlAction,
  hasActiveWorker: boolean,
) {
  if (action === "resume") {
    if (status !== "paused") return null;
    return { status: "queued", controlRequest: null, settled: false };
  }
  if (status === "paused" && action === "stop") {
    return { status: "stopped", controlRequest: "stop", settled: true };
  }
  if (!["queued", "processing", "committing"].includes(status)) return null;
  const settlesImmediately = !hasActiveWorker && ["queued", "processing", "committing"].includes(status);
  return {
    status: settlesImmediately ? action === "pause" ? "paused" : "stopped" : status,
    controlRequest: action,
    settled: settlesImmediately,
  };
}

export function isBatchRunStalled(
  lastProgressAt: string | null | undefined,
  now: number,
  thresholdSeconds: number,
): boolean {
  if (!lastProgressAt) return true;
  const progressTime = Date.parse(lastProgressAt);
  return Number.isFinite(progressTime) && now - progressTime > Math.max(30, thresholdSeconds) * 1_000;
}

export function shouldRetryBatchFailure(
  reason: string,
  attempt: number,
  maxAttempts = 2,
): boolean {
  if (attempt >= maxAttempts) return false;
  return /timed?\s*out|timeout|abort|network|fetch failed|econn|enotfound|dns|rate.?limit|\b429\b|\b5\d\d\b|temporar/i.test(reason);
}

export function canRetryBatchDiscovery(
  attemptCount: number,
  maxAttempts = 2,
  reason?: string,
): boolean {
  const attempt = Math.max(0, Math.floor(attemptCount));
  const limit = Math.max(1, Math.floor(maxAttempts));
  if (attempt >= limit) return false;
  return reason === undefined || shouldRetryBatchFailure(reason, Math.max(1, attempt), limit);
}

export function shouldAutomaticallyRetryBatchDiscovery(input: {
  status: string;
  retryCount: number;
  error?: string;
  hasContinuation: boolean;
}, maxAttempts = 2): boolean {
  if (input.status === "complete" || input.hasContinuation) return false;
  return canRetryBatchDiscovery(input.retryCount, maxAttempts, input.error);
}

export async function runBoundedBatchPool<T>(
  values: T[],
  concurrency: number,
  worker: (value: T) => Promise<void>,
  canSchedule: () => Promise<boolean> = async () => true,
): Promise<void> {
  let next = 0;
  let firstError: unknown = null;
  const runner = async () => {
    while (!firstError && next < values.length) {
      let allowed: boolean;
      try {
        allowed = await canSchedule();
      } catch (error) {
        firstError = error;
        return;
      }
      if (!allowed) return;
      const value = values[next++];
      try {
        await worker(value);
      } catch (error) {
        firstError = error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), values.length) }, runner));
  if (firstError) throw firstError;
}

export function getTransferWork<T extends BatchTransferItemState>(items: T[]): T[] {
  return items.filter((item) =>
    item.approved &&
    ["extracted", "duplicate"].includes(item.status) &&
    item.transfer_status !== "completed" &&
    item.status !== "committed",
  );
}

export function groupTransferWorkByImportRun<T extends BatchTransferItemState>(
  items: T[],
): Array<{ key: string; items: T[] }> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = item.brand_import_run_id ?? `new:${item.brand_job_id}`;
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
  }
  return [...groups.entries()].map(([key, group]) => ({ key, items: group }));
}

export function buildBatchImportRunId(runId: string, itemIds: string[]): string {
  const hex = createHash("sha256")
    .update(`${runId}\u0000${[...itemIds].sort().join("\u0000")}`)
    .digest("hex")
    .slice(0, 32)
    .split("");
  hex[12] = "5";
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const value = hex.join("");
  return `${value.slice(0, 8)}-${value.slice(8, 12)}-${value.slice(12, 16)}-${value.slice(16, 20)}-${value.slice(20)}`;
}

export function transferFinalStatus(input: {
  committed: number;
  pending: number;
  failures: number;
}): "complete" | "partial" | "failed" {
  if (input.failures > 0) return input.committed > 0 ? "partial" : "failed";
  return input.pending > 0 ? "partial" : "complete";
}

export function sanitizeDiagnosticUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY.test(key)) url.searchParams.set(key, "[redacted]");
    }
    url.hash = "";
    return url.toString().slice(0, 1_000);
  } catch {
    return value.slice(0, 1_000);
  }
}

export function sanitizeDiagnosticDetails(value: unknown): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  const serialized = JSON.stringify(value);
  if (serialized.length <= MAX_DIAGNOSTIC_DETAILS_LENGTH) {
    const parsed: unknown = JSON.parse(serialized);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : { value: parsed };
  }
  return {
    truncated: true,
    originalCharacters: serialized.length,
    preview: serialized.slice(0, MAX_DIAGNOSTIC_DETAILS_LENGTH),
  };
}

export function buildBatchDiagnosticRecord(input: BatchDiagnosticInput) {
  return {
    event_key: randomUUID(),
    batch_intake_id: input.batch_intake_id,
    brand_job_id: input.brand_job_id ?? null,
    item_id: input.item_id ?? null,
    source_url: sanitizeDiagnosticUrl(input.source_url),
    stage: input.stage.slice(0, 80),
    status: input.status.slice(0, 32),
    started_at: input.started_at ?? new Date().toISOString(),
    finished_at: input.finished_at ?? null,
    duration_ms: input.duration_ms == null ? null : Math.max(0, Math.round(input.duration_ms)),
    retry_count: Math.max(0, Math.floor(input.retry_count ?? 0)),
    progress: input.progress ?? {},
    error: input.error ? sanitizeDiagnosticText(input.error) : null,
    details: sanitizeDiagnosticDetails(input.details),
  };
}

export function sanitizeDiagnosticText(value: string): string {
  return value
    .replace(/\bauthorization\b(\s*[:=]\s*)(?:bearer\s+)?[^\s"'&,;]+/gi, "authorization$1[redacted]")
    .replace(/\b(api[_-]?key|access[_-]?token|password|secret|token)\b(\s*[:=]\s*)(["']?)[^\s"'&,;]+/gi, "$1$2[redacted]")
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => sanitizeDiagnosticUrl(url) ?? "[redacted URL]")
    .slice(0, 2_000);
}

export async function persistBatchDiagnostic(
  input: BatchDiagnosticInput,
  insert: (record: ReturnType<typeof buildBatchDiagnosticRecord>) => Promise<{ error?: { message: string } | null }>,
) {
  const record = buildBatchDiagnosticRecord(input);
  const result = await insert(record);
  if (result.error) throw new Error(`Could not persist Batch Intake diagnostics: ${result.error.message}`);
  return record;
}
