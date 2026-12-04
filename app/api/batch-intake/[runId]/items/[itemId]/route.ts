import { NextRequest, NextResponse } from "next/server";
import {
  updateBatchItemApproval,
  updateBatchItemCategoryMapping,
  updateBatchItemEvidence,
} from "@/lib/bulk/batchIntakeService";
import { CATEGORY_SLUGS, type CategorySlug } from "@/lib/productCategoryOptions";
import type { BatchIntakeEvidenceUpdate } from "@/lib/bulk/batchIntakeReliabilityCore";

type RouteContext = { params: Promise<{ runId: string; itemId: string }> };

export async function PATCH(request: NextRequest, context: RouteContext) {
  const { runId, itemId } = await context.params;
  const body = await request.json().catch(() => null);
  if (typeof body?.projectId !== "string" || !body.projectId.trim()) {
    return NextResponse.json({ error: "Missing projectId." }, { status: 400 });
  }
  if (body.action === "enrich") {
    if (!body.updates || typeof body.updates !== "object" || Array.isArray(body.updates)) {
      return NextResponse.json({ error: "Evidence updates must be an object." }, { status: 400 });
    }
    if (body.action === "map-category") {
      if (typeof body.categoryHint !== "string" ||
          !CATEGORY_SLUGS.includes(body.categoryHint as CategorySlug)) {
        return NextResponse.json({ error: "Choose a supported product category." }, { status: 400 });
      }
      try {
        const item = await updateBatchItemCategoryMapping({
          runId,
          itemId,
          projectId: body.projectId,
          categoryHint: body.categoryHint as CategorySlug,
        });
        if (!item) return NextResponse.json({ error: "Reviewable product/work not found." }, { status: 404 });
        return NextResponse.json({ item });
      } catch (error) {
        return NextResponse.json({
          error: error instanceof Error ? error.message : String(error),
        }, { status: 400 });
      }
    }
    const allowedFields = new Set([
      "brandName",
      "name",
      "designerName",
      "categoryHintSource",
      "sourceCategoryHint",
      "categoryEvidence",
      "description",
      "materials",
      "dimensions",
      "imagesLowConfidence",
    ]);
    const updates = body.updates as Record<string, unknown>;
    if (Object.keys(updates).some((field) => !allowedFields.has(field))) {
      return NextResponse.json({ error: "Evidence updates contain unsupported fields." }, { status: 400 });
    }
    const stringLimits: Record<string, number> = {
      brandName: 200,
      name: 200,
      designerName: 200,
      sourceCategoryHint: 100,
      categoryEvidence: 500,
      description: 2_000,
      materials: 1_000,
      dimensions: 100,
    };
    for (const [field, value] of Object.entries(updates)) {
      if (field === "imagesLowConfidence") {
        if (typeof value !== "boolean") {
          return NextResponse.json({ error: "Image confidence must be true or false." }, { status: 400 });
        }
      } else if (field === "categoryHintSource") {
        if (value !== "source") {
          return NextResponse.json({ error: "Category hint source must be source evidence." }, { status: 400 });
        }
      } else if (field === "brandName" || field === "dimensions" || field === "description") {
        if (value !== null && (typeof value !== "string" || value.length > stringLimits[field])) {
          return NextResponse.json({ error: `${field} is invalid or too long.` }, { status: 400 });
        }
      } else if (typeof value !== "string" || !value.trim() || value.length > stringLimits[field]) {
        return NextResponse.json({ error: `${field} is invalid or too long.` }, { status: 400 });
      }
    }
    if (Object.keys(updates).length === 0) {
      return NextResponse.json({ error: "Provide at least one evidence-backed field." }, { status: 400 });
    }
    if (!Array.isArray(body.evidenceUrls) ||
      body.evidenceUrls.length === 0 ||
      body.evidenceUrls.length > 4 ||
      body.evidenceUrls.some((url: unknown) => typeof url !== "string")) {
      return NextResponse.json({ error: "Provide one to four evidence URLs." }, { status: 400 });
    }
    try {
      const item = await updateBatchItemEvidence({
        runId,
        itemId,
        projectId: body.projectId,
        updates: updates as BatchIntakeEvidenceUpdate,
        evidenceUrls: body.evidenceUrls as string[],
      });
      if (!item) return NextResponse.json({ error: "Reviewable product/work not found." }, { status: 404 });
      return NextResponse.json({ item });
    } catch (error) {
      return NextResponse.json({
        error: error instanceof Error ? error.message : String(error),
      }, { status: 400 });
    }
  }
  if (typeof body?.approved !== "boolean") {
    return NextResponse.json({ error: "Approval must be true or false." }, { status: 400 });
  }
  try {
    const item = await updateBatchItemApproval({
      runId,
      itemId,
      projectId: body.projectId,
      approved: body.approved,
    });
    if (!item) return NextResponse.json({ error: "Reviewable product not found." }, { status: 404 });
    return NextResponse.json({ item });
  } catch (error) {
    return NextResponse.json({
      error: error instanceof Error ? error.message : String(error),
    }, { status: 400 });
  }
}
