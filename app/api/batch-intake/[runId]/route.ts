import { after, NextRequest, NextResponse } from "next/server";
import {
  beginBatchIntakeCommit,
  controlBatchIntake,
  deleteBatchIntakeTask,
  getBatchIntakeDiagnostics,
  getBatchIntakeSnapshot,
  getBatchIntakeTransferPreview,
  processBatchIntakeCommit,
  processBatchIntakeRun,
  resumeBatchIntake,
  retryBatchIntake,
  waitForBatchIntakeDeletion,
} from "@/lib/bulk/batchIntakeService";

export const maxDuration = 300;

type RouteContext = { params: Promise<{ runId: string }> };

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/batch_intake_|schema cache|relation .* does not exist|column .* does not exist/i.test(message)) {
    return "Batch Intake database schema is not current. Apply migrations 0020 through 0025 in order, then retry.";
  }
  return message;
}

export async function GET(request: NextRequest, context: RouteContext) {
  const { runId } = await context.params;
  const projectId = request.nextUrl.searchParams.get("projectId")?.trim();
  if (!projectId) return NextResponse.json({ error: "Missing projectId." }, { status: 400 });
  if (request.nextUrl.searchParams.get("diagnostics") === "1") {
    const offsetParam = Number(request.nextUrl.searchParams.get("offset") ?? 0);
    const exportAll = request.nextUrl.searchParams.get("export") === "1";
    try {
      const diagnostics = await getBatchIntakeDiagnostics({
        projectId,
        runId,
        offset: Number.isSafeInteger(offsetParam) ? Math.max(0, offsetParam) : 0,
        limit: exportAll ? 1_000 : Number(request.nextUrl.searchParams.get("limit") ?? 50),
        brandJobId: request.nextUrl.searchParams.get("brandJobId") || undefined,
        stage: request.nextUrl.searchParams.get("stage") || undefined,
        status: request.nextUrl.searchParams.get("status") || undefined,
      });
      if (!diagnostics) return NextResponse.json({ error: "Batch Intake task not found in this project." }, { status: 404 });
      if (exportAll) {
        return new NextResponse(JSON.stringify(diagnostics, null, 2), {
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "Content-Disposition": `attachment; filename="batch-intake-${runId}-diagnostics.json"`,
            "Cache-Control": "no-store",
            "X-Diagnostics-Truncated": diagnostics.hasMore ? "true" : "false",
          },
        });
      }
      return NextResponse.json(diagnostics);
    } catch (error) {
      return NextResponse.json({ error: messageOf(error) }, { status: 500 });
    }
  }
  const offsetParam = Number(request.nextUrl.searchParams.get("offset") ?? 0);
  const entityOffsetParam = Number(request.nextUrl.searchParams.get("entityOffset") ?? 0);
  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? 24);
  try {
    const snapshot = await getBatchIntakeSnapshot({
      projectId,
      runId,
      offset: Number.isSafeInteger(offsetParam) ? Math.max(0, offsetParam) : 0,
      entityOffset: Number.isSafeInteger(entityOffsetParam) ? Math.max(0, entityOffsetParam) : 0,
      limit: Number.isSafeInteger(limitParam) ? limitParam : 24,
      status: request.nextUrl.searchParams.get("status") || undefined,
      entityReview: request.nextUrl.searchParams.get("entityReview") as
        | "approved"
        | "unapproved"
        | "uncertain"
        | "ignored"
        | undefined,
      brandJobId: request.nextUrl.searchParams.get("brandJobId") || undefined,
      search: request.nextUrl.searchParams.get("search") || undefined,
    });
    if (!snapshot) return NextResponse.json({ error: "Batch Intake task not found in this project." }, { status: 404 });
    return NextResponse.json(snapshot);
  } catch (error) {
    return NextResponse.json({ error: messageOf(error) }, { status: 500 });
  }
}

export async function POST(request: NextRequest, context: RouteContext) {
  const { runId } = await context.params;
  const body = await request.json().catch(() => null);
  if (typeof body?.projectId !== "string" || !body.projectId.trim()) {
    return NextResponse.json({ error: "Missing projectId." }, { status: 400 });
  }
  try {
    if (body.action === "preview") {
      const preview = await getBatchIntakeTransferPreview(runId, body.projectId);
      if (!preview) return NextResponse.json({ error: "Batch Intake task not found." }, { status: 404 });
      return NextResponse.json({ preview });
    }
    if (body.action === "resume") {
      const result = await resumeBatchIntake(runId, body.projectId);
      if (!result) return NextResponse.json({ error: "Batch Intake task not found." }, { status: 404 });
      if (result.scheduled) {
        if (result.action === "move") after(async () => processBatchIntakeCommit(runId));
        else after(async () => processBatchIntakeRun(runId));
      }
      return NextResponse.json(result, { status: result.scheduled ? 202 : 200 });
    }
    if (body.action === "pause" || body.action === "stop") {
      const result = await controlBatchIntake(runId, body.projectId, body.action);
      if (!result) return NextResponse.json({ error: "Batch Intake task not found." }, { status: 404 });
      return NextResponse.json(result, { status: result.pending ? 202 : 200 });
    }
    if (body.action === "retry") {
      const result = await retryBatchIntake(runId, body.projectId);
      if (!result) return NextResponse.json({ error: "Batch Intake task not found." }, { status: 404 });
      after(async () => processBatchIntakeRun(runId));
      return NextResponse.json(result, { status: 202 });
    }
    if (body.action === "move") {
      const result = await beginBatchIntakeCommit(runId, body.projectId);
      if (!result) return NextResponse.json({ error: "Batch Intake task not found." }, { status: 404 });
      after(async () => processBatchIntakeCommit(runId));
      return NextResponse.json(result, { status: 202 });
    }
    return NextResponse.json({ error: "Choose pause, stop, resume, retry, or move." }, { status: 400 });
  } catch (error) {
    return NextResponse.json({ error: messageOf(error) }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest, context: RouteContext) {
  const { runId } = await context.params;
  const body = await request.json().catch(() => null);
  if (typeof body?.projectId !== "string" || !body.projectId.trim()) {
    return NextResponse.json({ error: "Missing projectId." }, { status: 400 });
  }
  try {
    const result = await deleteBatchIntakeTask(runId, body.projectId);
    if (!result) return NextResponse.json({ error: "Batch Intake task not found." }, { status: 404 });
    if (result.pending) {
      after(async () => waitForBatchIntakeDeletion(runId, body.projectId));
    }
    return NextResponse.json(result, { status: result.pending ? 202 : 200 });
  } catch (error) {
    return NextResponse.json({ error: messageOf(error) }, { status: 400 });
  }
}
