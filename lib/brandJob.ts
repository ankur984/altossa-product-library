// Server side of a Brand Import that keeps running with no page open.
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { extractBrandCatalogue, type ExtractProgressEvent } from "@/lib/bulk/brandCatalogueService";
import { analyzeBrandCatalogueQa } from "@/lib/bulk/brandCatalogueQa";
import { isJobActive, type LibraryJob } from "@/lib/libraryJob";
import { IMAGE_BATCH, storeCatalogueImages } from "@/lib/brandImages";

const QA_BATCH = 50;
// Four at a time with 60 s each stays inside one step's 300 s.
const PAGES_PER_STEP = 12;

type Row = Record<string, unknown>;

async function findRun(projectId: string, runId: string): Promise<Row | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("library_import_runs").select("*").eq("id", runId).eq("project_id", projectId).maybeSingle();
  if (error) throw new Error(error.message);
  return data as Row | null;
}

async function updateRun(runId: string, values: Row): Promise<void> {
  const { error } = await getSupabaseAdmin()
    .from("library_import_runs").update({ ...values, updated_at: new Date().toISOString() }).eq("id", runId);
  if (error) throw new Error(error.message);
}

const isWorking = (run: Row) =>
  run.status === "ready" && isJobActive(run as { control_state: string | null; updated_at: string });

export function brandRunSummary(run: Row) {
  const urls = (run.product_urls as string[] | null) ?? [];
  const failedUrls = (run.failed_urls as string[] | null) ?? [];
  const details = (run.failure_details as Record<string, string> | null) ?? {};
  const control = run.control_state as string;
  const active = isWorking(run);
  const read = Math.min(urls.length, Number(run.next_index ?? 0));
  return {
    id: run.id as string,
    sourceUrl: run.source_url as string,
    brandId: (run.brand_id as string | null) ?? null,
    brandName: (run.brand_name as string | null) ?? null,
    total: urls.length,
    read,
    added: Number(run.added_count ?? 0),
    duplicates: Number(run.duplicate_count ?? 0),
    failed: failedUrls.length,
    hasMore: read < urls.length,
    truncated: Boolean(run.discovery_truncated),
    active,
    state: active
      ? control === "pause_requested" ? "pausing" : control === "stop_requested" ? "stopping" : "running"
      : control === "paused" ? "paused" : control === "stopped" ? "stopped" : "finished",
    error: details.job ?? null,
    failures: Object.fromEntries(failedUrls.slice(0, 5).map((url) => [url, details[url] ?? "Could not read this page."])),
    qaStatus: (run.qa_status as string | null) ?? null,
  };
}

export type BrandRunSummary = ReturnType<typeof brandRunSummary>;

/** The imports still working in a project, plus the latest one from the last day. */
export async function listBrandRuns(projectId: string): Promise<BrandRunSummary[]> {
  const { data, error } = await getSupabaseAdmin()
    .from("library_import_runs").select("*")
    .eq("project_id", projectId).is("batch_intake_id", null)
    .order("updated_at", { ascending: false }).limit(5);
  if (error) throw new Error(error.message);
  const recent = Date.now() - 24 * 60 * 60_000;
  return ((data ?? []) as Row[])
    .filter((run, index) => isWorking(run) || (index === 0 && Date.parse(run.updated_at as string) > recent))
    .sort((left, right) => Number(isWorking(right)) - Number(isWorking(left)))
    .map(brandRunSummary);
}

export async function createBrandRun(projectId: string, url: string): Promise<Row> {
  const { data, error } = await getSupabaseAdmin()
    .from("library_import_runs")
    .insert({ project_id: projectId, source_url: url, status: "ready", control_state: "running" })
    .select("*").single();
  if (error || !data) throw new Error(error?.message ?? "Could not start the brand import.");
  return data as Row;
}

/** Takes an idle run for a new job. Null when a job is already working on it. */
export async function claimBrandRun(projectId: string, runId: string, retryFailed: boolean): Promise<LibraryJob | null> {
  const run = await findRun(projectId, runId);
  if (!run) throw new Error("Brand import run not found for this project.");
  if (isWorking(run)) return null;
  const details = { ...((run.failure_details as Row | null) ?? {}) };
  delete details.job;
  await updateRun(runId, { control_state: "running", status: "ready", failure_details: details });
  if (retryFailed) return { action: "retry_failed", retried: true };
  return { action: ((run.product_urls as string[] | null) ?? []).length ? "process" : "start" };
}

export async function failBrandRun(projectId: string, runId: string, message: string): Promise<void> {
  const run = await findRun(projectId, runId);
  if (!run) return;
  const scanned = ((run.product_urls as string[] | null) ?? []).length > 0;
  await updateRun(runId, {
    control_state: scanned ? "paused" : "stopped",
    status: scanned ? "ready" : "failed",
    failure_details: { ...((run.failure_details as Row | null) ?? {}), job: message.replace(/^[A-Za-z]*Error: /, "") },
  });
}

async function extract(projectId: string, run: Row, options: { retryFailed?: boolean; discoverOnly?: boolean }) {
  const events: ExtractProgressEvent[] = [];
  await extractBrandCatalogue(projectId, run.source_url as string, (event) => events.push(event), {
    runId: run.id as string, batchSize: PAGES_PER_STEP, ...options,
  });
  const problem = events.find((event) => event.type === "error");
  if (problem?.type === "error") throw new Error(problem.message);
  return events;
}

/** Saves images for what this import added, a batch at a time, then moves on to the checks. */
async function storeImages(run: Row): Promise<LibraryJob> {
  const { data, error } = await getSupabaseAdmin()
    .from("brand_catalogue_products").select("id, brand_id, images")
    .eq("brand_id", run.brand_id as string).eq("image_status", "pending")
    .gte("extracted_at", run.created_at as string).limit(IMAGE_BATCH);
  if (error) throw new Error(error.message);
  if (!data?.length) return { action: "qa", offset: 0 };
  await storeCatalogueImages(data);
  return { action: "images" };
}

/** Source-page checks on what this import added, a batch at a time. */
async function checkQuality(projectId: string, run: Row, offset: number): Promise<LibraryJob | null> {
  const { data, error } = await getSupabaseAdmin()
    .from("brand_catalogue_products").select("id")
    .eq("brand_id", run.brand_id as string).gte("extracted_at", run.created_at as string)
    .order("id").range(offset, offset + QA_BATCH - 1);
  if (error) throw new Error(error.message);
  const ids = (data ?? []).map((row) => row.id as string);
  const more = ids.length === QA_BATCH;
  const status = async (value: string) => {
    await getSupabaseAdmin().from("library_import_runs").update({ qa_status: value }).eq("id", run.id as string);
  };
  if (ids.length === 0) return null;
  try {
    await status("running");
    await analyzeBrandCatalogueQa(projectId, run.id as string, ids);
    if (more) return { action: "qa", offset: offset + QA_BATCH };
    return null;
  } catch {
    // The products are saved; a failed check must not fail the import.
    await status("failed");
    return null;
  }
}

/** One step of a background Brand Import. Returns the next step, or null when done. */
export async function runBrandJob(projectId: string, runId: string, job: LibraryJob): Promise<LibraryJob | null> {
  const run = await findRun(projectId, runId);
  if (!run) return null;
  if (job.action === "images") return storeImages(run);
  if (job.action === "qa") return checkQuality(projectId, run, job.offset ?? 0);
  if (run.control_state === "stop_requested" || run.control_state === "pause_requested") {
    await updateRun(runId, { control_state: run.control_state === "stop_requested" ? "stopped" : "paused" });
    return null;
  }
  if (run.control_state !== "running") return null;
  await updateRun(runId, { status: "ready" });

  if (job.action === "start") {
    await extract(projectId, run, { discoverOnly: true });
    return { action: "process" };
  }
  const retryFailed = job.action === "retry_failed";
  const events = await extract(projectId, run, { retryFailed });
  const done = events.find((event) => event.type === "done");
  if (!done || done.type !== "done") return null; // paused or stopped
  if (done.hasMore) return { action: job.action, retried: job.retried };
  const saved = await findRun(projectId, runId);
  if (!saved) return null;
  const urls = (saved.product_urls as string[] | null) ?? [];
  const next: LibraryJob | null = Number(saved.next_index) < urls.length
    ? { action: "process", retried: job.retried }
    : done.failed > 0 && !job.retried && !retryFailed ? { action: "retry_failed", retried: true } : null;
  if (next) await updateRun(runId, { status: "ready" });
  return next ?? { action: "images" };
}
