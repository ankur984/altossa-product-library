import { NextRequest, NextResponse } from "next/server";
import {
  analyzeBrandCatalogueQa,
  approveBrandCatalogueQaIssues,
  getBrandCatalogueQaReport,
} from "@/lib/bulk/brandCatalogueQa";
import { getSupabaseAdmin } from "@/lib/supabase/server";

export const runtime = "nodejs";
export const maxDuration = 300;

function errorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : "Catalogue QA request failed.";
  if (/column library_import_runs\.(?:qa_status|qa_report) does not exist/i.test(message)) {
    return "Catalogue QA requires migration 0017. Apply supabase/migrations/0017_brand_catalogue_qa.sql to the configured Supabase database.";
  }
  return message;
}

export async function GET(request: NextRequest) {
  const projectId = request.nextUrl.searchParams.get("projectId");
  const runId = request.nextUrl.searchParams.get("runId");
  if (!projectId || !runId) {
    return NextResponse.json({ error: "Missing project or import run ID." }, { status: 400 });
  }
  try {
    return NextResponse.json(await getBrandCatalogueQaReport(projectId, runId));
  } catch (error) {
    return NextResponse.json(
      { error: errorMessage(error) },
      { status: 500 },
    );
  }
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const projectId = typeof body?.projectId === "string" ? body.projectId : "";
  const runId = typeof body?.runId === "string" ? body.runId : "";
  const action = body?.action;
  if (!projectId || !runId) {
    return NextResponse.json({ error: "Missing project or import run ID." }, { status: 400 });
  }

  if (action === "analyze") {
    const rawIds = body.productIds;
    if (!Array.isArray(rawIds) || rawIds.length < 1 || rawIds.length > 50 ||
      !rawIds.every((id: unknown) => typeof id === "string" && id.length <= 64)) {
      return NextResponse.json({ error: "Catalogue QA requires 1 to 50 valid product IDs." }, { status: 400 });
    }
    try {
      const { error } = await getSupabaseAdmin()
        .from("library_import_runs")
        .update({ qa_status: "running" })
        .eq("id", runId)
        .eq("project_id", projectId);
      if (error) throw new Error(error.message);
      const report = await analyzeBrandCatalogueQa(projectId, runId, [...new Set(rawIds)] as string[]);
      return NextResponse.json({ status: "complete", report });
    } catch (error) {
      await getSupabaseAdmin()
        .from("library_import_runs")
        .update({ qa_status: "failed" })
        .eq("id", runId)
        .eq("project_id", projectId);
      return NextResponse.json(
        { error: errorMessage(error) },
        { status: 500 },
      );
    }
  }

  if (action === "approve") {
    const issueIds = body.issueIds;
    if (!Array.isArray(issueIds) || issueIds.length < 1 || issueIds.length > 50 ||
      !issueIds.every((id: unknown) => typeof id === "string" && id.length <= 200)) {
      return NextResponse.json({ error: "Select 1 to 50 valid QA suggestions to approve." }, { status: 400 });
    }
    const canonicalIds = body.duplicateCanonicalIds;
    if (canonicalIds !== undefined &&
      (!canonicalIds || typeof canonicalIds !== "object" || Array.isArray(canonicalIds) ||
        !Object.values(canonicalIds).every((id) => typeof id === "string" && id.length <= 64))) {
      return NextResponse.json({ error: "Invalid duplicate keeper selection." }, { status: 400 });
    }
    try {
      const result = await approveBrandCatalogueQaIssues(
        projectId,
        runId,
        issueIds as string[],
        (canonicalIds ?? {}) as Record<string, string>,
      );
      return NextResponse.json(result);
    } catch (error) {
      return NextResponse.json(
        { error: errorMessage(error) },
        { status: 500 },
      );
    }
  }

  return NextResponse.json({ error: "Choose analyze or approve." }, { status: 400 });
}
