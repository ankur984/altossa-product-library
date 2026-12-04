import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { recordBrandImportDiagnostic } from "@/lib/bulk/brandImportDiagnostics";
import { resolveCategoryDetails } from "@/lib/catalog";

export async function POST(req: NextRequest) {
  const requestStartedAt = Date.now();
  const body = await req.json().catch(() => null);
  const projectId = typeof body?.projectId === "string" ? body.projectId : "";
  const brandId = typeof body?.brandId === "string" ? body.brandId : "";
  const requestedCategoryId = typeof body?.categoryId === "string" && body.categoryId
    ? body.categoryId
    : null;
  const productIds = Array.isArray(body?.productIds)
    ? [...new Set(body.productIds.filter((id: unknown): id is string => typeof id === "string"))]
    : [];
  const categoryName = typeof body?.categoryName === "string" ? body.categoryName.trim() : "";
  const runId = typeof body?.runId === "string" ? body.runId : "";
  const brandName = typeof body?.brandName === "string" ? body.brandName : undefined;

  if (!projectId) return NextResponse.json({ error: "Missing projectId." }, { status: 400 });
  if (productIds.length === 0 || productIds.length > 500) {
    return NextResponse.json({ error: "Select between 1 and 500 products." }, { status: 400 });
  }
  if (!categoryName || categoryName.length > 80) {
    return NextResponse.json({ error: "Enter a category name between 1 and 80 characters." }, { status: 400 });
  }

  const supabase = getSupabaseAdmin();
  const lookupStartedAt = Date.now();
  const brandsQuery = supabase
    .from("brands")
    .select("id")
    .eq("project_id", projectId);
  const categoryLookupStartedAt = Date.now();
  const categoryQuery = requestedCategoryId
    ? supabase.from("categories").select("id, name").eq("id", requestedCategoryId).maybeSingle()
    : Promise.resolve(null);
  const [brandsResult, categoryResult] = await Promise.all([
    brandsQuery,
    categoryQuery,
  ]);
  const lookupMs = Date.now() - lookupStartedAt;
  let categoryMs = requestedCategoryId ? Date.now() - categoryLookupStartedAt : 0;
  if (brandsResult.error) return NextResponse.json({ error: brandsResult.error.message }, { status: 500 });
  const projectBrandIds = (brandsResult.data ?? []).map((brand) => brand.id as string);
  if (projectBrandIds.length === 0) return NextResponse.json({ error: "No brands belong to this project." }, { status: 404 });
  if (brandId && !projectBrandIds.includes(brandId)) {
    return NextResponse.json({ error: "Brand does not belong to this project." }, { status: 404 });
  }

  const validationStartedAt = Date.now();
  const { data: selectedProducts, error: productsError } = await supabase
    .from("brand_catalogue_products")
    .select("id")
    .in("id", productIds)
    .in("brand_id", brandId ? [brandId] : projectBrandIds);
  const validationMs = Date.now() - validationStartedAt;
  if (productsError) return NextResponse.json({ error: productsError.message }, { status: 500 });
  if ((selectedProducts ?? []).length !== productIds.length) {
    return NextResponse.json({ error: "Some selected products do not belong to this project." }, { status: 404 });
  }

  let categoryId: string;
  let canonicalCategoryName: string;
  if (requestedCategoryId) {
    if (categoryResult?.error) return NextResponse.json({ error: categoryResult.error.message }, { status: 500 });
    if (!categoryResult?.data) return NextResponse.json({ error: "Category not found." }, { status: 404 });
    categoryId = categoryResult.data.id as string;
    canonicalCategoryName = categoryResult.data.name as string;
  } else {
    const categoryResolveStartedAt = Date.now();
    let resolvedCategory: { id: string; name: string } | null;
    try {
      resolvedCategory = await resolveCategoryDetails(categoryName);
    } catch (error) {
      return NextResponse.json({
        error: error instanceof Error ? error.message : String(error),
      }, { status: 500 });
    }
    if (!resolvedCategory) return NextResponse.json({ error: "Could not create or find the category." }, { status: 500 });
    categoryId = resolvedCategory.id;
    canonicalCategoryName = resolvedCategory.name;
    categoryMs = Date.now() - categoryResolveStartedAt;
  }

  const updateStartedAt = Date.now();
  const { data: updated, error: updateError } = await supabase
    .from("brand_catalogue_products")
    .update({ category_name: canonicalCategoryName, category_id: categoryId })
    .in("id", productIds)
    .select("id");
  const updateMs = Date.now() - updateStartedAt;
  if (updateError) return NextResponse.json({ error: updateError.message }, { status: 500 });

  const totalMs = Date.now() - requestStartedAt;
  void recordBrandImportDiagnostic(runId, {
    stage: "category_update",
    outcome: "updated",
    brandName,
    counts: { selected: productIds.length, updated: updated?.length ?? 0, lookupMs, validationMs, categoryMs, updateMs, totalMs },
  });

  return NextResponse.json({
    updated: updated?.length ?? 0,
    categoryName: canonicalCategoryName,
    categoryId,
    durationMs: totalMs,
  }, {
    headers: {
      "Server-Timing": `lookup;dur=${lookupMs}, validation;dur=${validationMs}, category;dur=${categoryMs}, update;dur=${updateMs}, total;dur=${totalMs}`,
      "Cache-Control": "no-store",
    },
  });
}
