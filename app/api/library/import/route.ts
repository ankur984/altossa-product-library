import { NextRequest, NextResponse } from "next/server";
import { start } from "workflow/api";
import {
  claimLibraryRun,
  createLibraryRun,
  failLibraryRun,
  getLibraryRun,
  listLibraryRuns,
  requestLibraryStop,
  type LibraryRun,
} from "@/lib/library";
import { isJobActive, type LibraryJob } from "@/lib/libraryJob";
import { libraryImportWorkflow } from "@/workflows/libraryImport";

function runSummary(run: LibraryRun) {
  const active = isJobActive(run);
  return {
    id: run.id,
    sourceUrl: run.source_url,
    brandName: run.brand_name,
    discovered: run.product_urls.length,
    processed: run.processed_count,
    added: run.added_count,
    duplicates: run.duplicate_count,
    failed: run.failed_count,
    failedUrlCount: run.failed_urls.length,
    discoveryTruncated: run.discovery_truncated,
    hasMore: run.next_index < run.product_urls.length,
    active,
    stopping: active && run.control_state === "stop_requested",
    stopped: run.control_state === "stopped",
    error: typeof run.failure_details.job === "string" ? run.failure_details.job : null,
  };
}

async function startJob(runId: string, job: LibraryJob) {
  try {
    await start(libraryImportWorkflow, [runId, job]);
  } catch (error) {
    await failLibraryRun(runId, "The background import could not be started.");
    throw error;
  }
}

export async function GET(req: NextRequest) {
  const runId = req.nextUrl.searchParams.get("runId");
  try {
    if (runId) return NextResponse.json({ run: runSummary(await getLibraryRun(runId)) });
    return NextResponse.json({ runs: (await listLibraryRuns()).map(runSummary) });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: runId ? 404 : 500 });
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const action = body?.action as string | undefined;
  try {
    if (action === "start") {
      if (typeof body?.url !== "string" || !body.url.trim()) {
        return NextResponse.json({ error: "Enter a brand website or product URL." }, { status: 400 });
      }
      const run = await createLibraryRun(body.url.trim());
      await startJob(run.id, { action: "start" });
      return NextResponse.json({ run: runSummary(run) });
    }

    if (typeof body?.runId !== "string") {
      return NextResponse.json({ error: "Missing import run ID." }, { status: 400 });
    }
    if (action === "stop") {
      await requestLibraryStop(body.runId);
    } else if (action === "process" || action === "retry_failed" || action === "discover_more") {
      if (await claimLibraryRun(body.runId)) await startJob(body.runId, { action });
    } else {
      return NextResponse.json({ error: "Unknown import action." }, { status: 400 });
    }
    return NextResponse.json({ run: runSummary(await getLibraryRun(body.runId)) });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
