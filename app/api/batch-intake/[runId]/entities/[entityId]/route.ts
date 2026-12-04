import { NextRequest, NextResponse } from "next/server";
import {
  setBatchIntakeEntityIgnored,
  updateBatchEntityApproval,
  type BatchIntakeEntityType,
} from "@/lib/bulk/batchIntakeService";

type RouteContext = { params: Promise<{ runId: string; entityId: string }> };

const entityTypes = new Set([
  "designer",
  "artist_artisan",
  "workshop",
  "association",
  "directory",
  "gallery_curator",
  "marketplace",
]);

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { runId, entityId } = await context.params;
  const body = await request.json().catch(() => null);
  if (typeof body?.projectId !== "string" || !body.projectId.trim()) {
    return NextResponse.json({ error: "Missing projectId." }, { status: 400 });
  }
  if (body.action === "ignore" || body.action === "restore") {
    try {
      const entity = await setBatchIntakeEntityIgnored({
        runId,
        entityId,
        projectId: body.projectId,
        ignored: body.action === "ignore",
      });
      if (!entity) return NextResponse.json({ error: "Reviewable entity not found." }, { status: 404 });
      return NextResponse.json({ entity });
    } catch (error) {
      return NextResponse.json({
        error: error instanceof Error ? error.message : String(error),
      }, { status: 400 });
    }
  }
  if (typeof body?.approved !== "boolean") {
    return NextResponse.json({ error: "Approval must be true or false." }, { status: 400 });
  }
  if (body.entityType !== undefined &&
    (typeof body.entityType !== "string" || !entityTypes.has(body.entityType))) {
    return NextResponse.json({ error: "Choose a supported entity type." }, { status: 400 });
  }
  if (body.classificationEvidence !== undefined &&
    (!Array.isArray(body.classificationEvidence) ||
      body.classificationEvidence.length === 0 ||
      body.classificationEvidence.length > 10 ||
      body.classificationEvidence.some((entry: unknown) =>
        typeof entry !== "string" || !entry.trim() || entry.length > 500,
      ))) {
    return NextResponse.json({ error: "Provide up to ten concise classification evidence statements." }, { status: 400 });
  }
  if (body.classificationConfidence !== undefined &&
    (typeof body.classificationConfidence !== "number" ||
      body.classificationConfidence < 0 ||
      body.classificationConfidence > 1)) {
    return NextResponse.json({ error: "Classification confidence must be between 0 and 1." }, { status: 400 });
  }
  if (body.classificationEvidence !== undefined && body.entityType === undefined) {
    return NextResponse.json({ error: "Classification evidence requires an entity type." }, { status: 400 });
  }
  try {
    const entity = await updateBatchEntityApproval({
      runId,
      entityId,
      projectId: body.projectId,
      approved: body.approved,
      ...(typeof body.entityType === "string"
        ? { entityType: body.entityType as Exclude<BatchIntakeEntityType, "unknown"> }
        : {}),
      ...(Array.isArray(body.classificationEvidence)
        ? { classificationEvidence: body.classificationEvidence as string[] }
        : {}),
      ...(typeof body.classificationConfidence === "number"
        ? { classificationConfidence: body.classificationConfidence }
        : {}),
    });
    if (!entity) return NextResponse.json({ error: "Reviewable entity not found." }, { status: 404 });
    return NextResponse.json({ entity });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : String(error),
    }, { status: 400 });
  }
}
