import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { resolveCategory } from "@/lib/catalog";
import { logActivity } from "@/lib/products";
import { missingProjectIdResponse } from "@/lib/http";

/** Moves one or many products to a category. Only products this project owns are changed. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body?.projectId) return missingProjectIdResponse();
  const ids: string[] = Array.isArray(body.productIds) ? body.productIds.filter((id: unknown) => typeof id === "string") : [];
  const category = typeof body.categorySlug === "string" ? body.categorySlug.trim() : "";
  if (ids.length === 0 || ids.length > 200 || !category) {
    return NextResponse.json({ error: "Choose a category and 1 to 200 products." }, { status: 400 });
  }
  try {
    const categoryId = await resolveCategory(category);
    if (!categoryId) return NextResponse.json({ error: "Unknown category." }, { status: 400 });
    const { data, error } = await getSupabaseAdmin()
      .from("products")
      .update({ category_id: categoryId })
      .in("id", ids)
      .eq("project_id", body.projectId)
      .select("id");
    if (error) throw new Error(error.message);
    const updated = data?.length ?? 0;
    await logActivity("product_category_changed", "product", undefined, { project_id: body.projectId, category, updated });
    return NextResponse.json({ updated, skipped: ids.length - updated });
  } catch (error) {
    console.error("category change failed", error);
    return NextResponse.json({ error: "Could not change the category." }, { status: 500 });
  }
}
