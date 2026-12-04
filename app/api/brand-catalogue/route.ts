import { NextRequest, NextResponse } from "next/server";
import { start } from "workflow/api";
import { claimBrandRun, createBrandRun, failBrandRun, listBrandRuns } from "@/lib/brandJob";
import { brandImportWorkflow } from "@/workflows/brandImport";
import { isJobActive, type LibraryJob } from "@/lib/libraryJob";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { deleteCatalogueProducts } from "@/lib/library";
import { canonicalProductCategoryLabel } from "@/lib/categoryLabel";
import { recordBrandImportDiagnostic } from "@/lib/bulk/brandImportDiagnostics";

export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const projectId = req.nextUrl.searchParams.get("projectId");
  if (!projectId) return NextResponse.json({ error: "Missing projectId" }, { status: 400 });
  if (req.nextUrl.searchParams.get("jobs") === "true") {
    try {
      return NextResponse.json({ runs: await listBrandRuns(projectId) });
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 500 });
    }
  }

  const supabase = getSupabaseAdmin();
  const brandId = req.nextUrl.searchParams.get("brandId");
  if (brandId) {
    const { data: brand, error: brandError } = await supabase
      .from("brands")
      .select("id, name, brand_import_archived_at")
      .eq("id", brandId)
      .eq("project_id", projectId)
      .maybeSingle();
    if (brandError) return NextResponse.json({ error: brandError.message }, { status: 500 });
    if (!brand) return NextResponse.json({ error: "Brand not found in this project." }, { status: 404 });

    if (req.nextUrl.searchParams.get("facetsOnly") === "true") {
      const categories = new Map<string, { name: string; count: number; categoryId: string | null; sourceNames: Set<string> }>();
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await supabase
          .from("brand_catalogue_products")
          .select("category_name, category_id, duplicate_of_id")
          .eq("brand_id", brandId)
          .is("duplicate_of_id", null)
          .order("id")
          .range(offset, offset + 999);
        if (error) return NextResponse.json({ error: error.message }, { status: 500 });
        for (const product of data ?? []) {
          const sourceName = typeof product.category_name === "string" ? product.category_name.trim() : "";
          const name = canonicalProductCategoryLabel(sourceName);
          if (!name || !sourceName) continue;
          const key = name.toLocaleLowerCase();
          const current = categories.get(key);
          if (current) {
            current.count++;
            current.sourceNames.add(sourceName);
          } else {
            categories.set(key, {
              name,
              count: 1,
              categoryId: product.category_id as string | null,
              sourceNames: new Set([sourceName]),
            });
          }
        }
        if (!data || data.length < 1000) break;
      }
      return NextResponse.json({
        categories: [...categories.values()]
          .map(({ sourceNames, ...category }) => ({ ...category, sourceNames: [...sourceNames] }))
          .sort((left, right) => left.name.localeCompare(right.name)),
      });
    }

    if (req.nextUrl.searchParams.get("idsOnly") === "true") {
      const ids: string[] = [];
      for (let offset = 0; ; offset += 1000) {
        const { data, error } = await supabase
          .from("brand_catalogue_products")
          .select("id")
          .eq("brand_id", brandId)
          .is("duplicate_of_id", null)
          .order("id")
          .range(offset, offset + 999);
        if (error) return NextResponse.json({ error: error.message }, { status: 500 });
        ids.push(...(data ?? []).map((row) => row.id as string));
        if (!data || data.length < 1000) break;
      }
      return NextResponse.json({ ids });
    }

    if (req.nextUrl.searchParams.get("archivedOnly") === "true") {
      const requestedOffset = Number(req.nextUrl.searchParams.get("offset") ?? 0);
      const requestedLimit = Number(req.nextUrl.searchParams.get("limit") ?? 36);
      const offset = Number.isSafeInteger(requestedOffset) ? Math.max(0, requestedOffset) : 0;
      const limit = Number.isSafeInteger(requestedLimit) ? Math.min(48, Math.max(1, requestedLimit)) : 36;
      const { data: products, error, count } = await supabase
        .from("brand_catalogue_products")
        .select("id, brand_id, name, slug, source_url, canonical_url, description, images, primary_image_url, image_storage_path, image_public_url, image_status, category_id, category_name, duplicate_of_id, extracted_at, batch_intake_name", { count: "exact" })
        .eq("brand_id", brandId)
        .not("duplicate_of_id", "is", null)
        .order("name")
        .order("id")
        .range(offset, offset + limit - 1);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
      return NextResponse.json({ products: products ?? [], total: count ?? 0, offset });
    }

    const requestedOffset = Number(req.nextUrl.searchParams.get("offset") ?? 0);
    const requestedLimit = Number(req.nextUrl.searchParams.get("limit") ?? 36);
    const offset = Number.isSafeInteger(requestedOffset) ? Math.max(0, requestedOffset) : 0;
    const limit = Number.isSafeInteger(requestedLimit) ? Math.min(48, Math.max(1, requestedLimit)) : 36;
    const search = (req.nextUrl.searchParams.get("search") ?? "").trim().slice(0, 100);
    let categoryNames: string[] = [];
    const rawCategoryNames = req.nextUrl.searchParams.get("categoryNames");
    if (rawCategoryNames) {
      try {
        const parsed: unknown = JSON.parse(rawCategoryNames);
        if (Array.isArray(parsed)) {
          categoryNames = [...new Set(parsed.filter((value): value is string =>
            typeof value === "string" && value.trim().length > 0 && value.length <= 100,
          ))].slice(0, 20);
        }
      } catch {
        return NextResponse.json({ error: "Invalid category filter." }, { status: 400 });
      }
    }
    let productQuery = supabase
      .from("brand_catalogue_products")
      .select("id, brand_id, name, slug, source_url, canonical_url, description, images, primary_image_url, image_storage_path, image_public_url, image_status, category_id, category_name, duplicate_of_id, extracted_at, batch_intake_name", { count: "exact" })
      .eq("brand_id", brandId)
      .is("duplicate_of_id", null)
      .order("name")
      .order("id");
    if (search) {
      const escapedSearch = search.replace(/[\\%_]/g, "\\$&");
      productQuery = productQuery.ilike("name", `%${escapedSearch}%`);
    }
    if (categoryNames.length === 1) {
      productQuery = productQuery.eq("category_name", categoryNames[0]);
    } else if (categoryNames.length > 1) {
      productQuery = productQuery.in("category_name", categoryNames);
    }
    const { data: products, error, count } = await productQuery
      .range(offset, offset + limit - 1);
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    return NextResponse.json({
      brand: {
        id: brand.id,
        name: brand.name,
        archivedAt: brand.brand_import_archived_at as string | null,
      },
      products: products ?? [],
      total: count ?? 0,
      offset,
      hasMore: offset + (products?.length ?? 0) < (count ?? 0),
    });
  }

  const { data: brands, error: brandsError } = await supabase
    .from("brands")
    .select("id, name, brand_import_archived_at")
    .eq("project_id", projectId)
    .order("name");
  if (brandsError) return NextResponse.json({ error: brandsError.message }, { status: 500 });

  try {
  const summaries = await Promise.all((brands ?? []).map(async (brand) => {
    const [all, active] = await Promise.all([
      supabase.from("brand_catalogue_products").select("id", { count: "exact", head: true }).eq("brand_id", brand.id),
      supabase.from("brand_catalogue_products").select("id", { count: "exact", head: true }).eq("brand_id", brand.id).is("duplicate_of_id", null),
    ]);
    if (all.error || active.error) {
      throw new Error(all.error?.message ?? active.error?.message);
    }
    return {
      id: brand.id as string,
      name: brand.name as string,
      archivedAt: brand.brand_import_archived_at as string | null,
      productCount: all.count ?? 0,
      activeProductCount: active.count ?? 0,
      archivedDuplicateCount: Math.max(0, (all.count ?? 0) - (active.count ?? 0)),
      categories: [],
      products: [],
    };
  }));
  const importedBrands = summaries
    .filter((brand) => brand.productCount > 0)
    .map((brand) => ({
      id: brand.id,
      name: brand.name,
      archivedAt: brand.archivedAt,
      productCount: brand.productCount,
      activeProductCount: brand.activeProductCount,
      archivedDuplicateCount: brand.archivedDuplicateCount,
      categories: brand.categories,
      products: brand.products,
    }));
  importedBrands.sort((left, right) =>
    Number(Boolean(left.archivedAt)) - Number(Boolean(right.archivedAt))
    || left.name.localeCompare(right.name),
  );
  return NextResponse.json({ brands: importedBrands });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Could not load brand catalogue summaries." },
      { status: 500 },
    );
  }
}

/** Starts an import, or continues one, as a background job. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const brandUrl = typeof body?.brandUrl === "string" ? body.brandUrl.trim() : "";
  const projectId = typeof body?.projectId === "string" ? body.projectId : "";
  let runId = typeof body?.runId === "string" ? body.runId : "";
  if (!projectId) return NextResponse.json({ error: "Missing projectId" }, { status: 400 });
  if (!runId) {
    if (!brandUrl) return NextResponse.json({ error: "Missing brandUrl" }, { status: 400 });
    try {
      if (!["http:", "https:"].includes(new URL(brandUrl).protocol)) throw new Error();
    } catch {
      return NextResponse.json({ error: "Enter a full website address, such as https://example.com" }, { status: 400 });
    }
  }
  try {
    let job: LibraryJob | null = { action: "start" };
    if (runId) job = await claimBrandRun(projectId, runId, body.retryFailed === true);
    else runId = (await createBrandRun(projectId, brandUrl)).id as string;
    if (job) {
      try {
        await start(brandImportWorkflow, [projectId, runId, job]);
      } catch (error) {
        await failBrandRun(projectId, runId, "The background import could not be started.");
        throw error;
      }
    }
    const run = (await listBrandRuns(projectId)).find((item) => item.id === runId);
    return NextResponse.json({ run: run ?? null, runId });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const projectId = typeof body?.projectId === "string" ? body.projectId : "";
  const brandId = typeof body?.brandId === "string" ? body.brandId : "";
  if (!projectId) return NextResponse.json({ error: "Missing project ID." }, { status: 400 });
  if (body.action !== "brand" && body.action !== "products") {
    return NextResponse.json({ error: "Choose a brand or products to delete." }, { status: 400 });
  }

  const supabase = getSupabaseAdmin();
  try {
    if (body.action === "brand") {
      if (!brandId) return NextResponse.json({ error: "Missing brand ID." }, { status: 400 });
      const { data: brand, error: brandError } = await supabase
        .from("brands")
        .select("id")
        .eq("id", brandId)
        .eq("project_id", projectId)
        .maybeSingle();
      if (brandError) return NextResponse.json({ error: brandError.message }, { status: 500 });
      if (!brand) return NextResponse.json({ error: "Brand not found in this project." }, { status: 404 });
      const result = await deleteCatalogueProducts({ brandId });
      const runs = await supabase.from("library_import_runs").delete().eq("brand_id", brandId).eq("project_id", projectId);
      if (runs.error) throw new Error(runs.error.message);
      // The brand itself goes too, unless products or another project still use it.
      const [owned, shared] = await Promise.all([
        supabase.from("products").select("id", { count: "exact", head: true }).eq("brand_id", brandId),
        supabase.from("project_brands").select("brand_id", { count: "exact", head: true }).eq("brand_id", brandId).neq("project_id", projectId),
      ]);
      if (owned.error || shared.error) throw new Error(owned.error?.message ?? shared.error?.message);
      let brandRemoved = false;
      if (!owned.count && !shared.count) {
        const removed = await supabase.from("brands").delete().eq("id", brandId).eq("project_id", projectId);
        if (removed.error) throw new Error(removed.error.message);
        brandRemoved = true;
      }
      return NextResponse.json({ ...result, brandRemoved });
    }

    const rawIds = body.productIds;
    if (!Array.isArray(rawIds) || rawIds.length === 0 || rawIds.length > 500 ||
      !rawIds.every((id: unknown) => typeof id === "string" && id.length <= 64)) {
      return NextResponse.json({ error: "Select between 1 and 500 valid products to delete." }, { status: 400 });
    }
    const productIds = [...new Set(rawIds)] as string[];
    let allowedBrandIds: string[];
    if (brandId) {
      const { data: brand, error: brandError } = await supabase
        .from("brands")
        .select("id")
        .eq("id", brandId)
        .eq("project_id", projectId)
        .maybeSingle();
      if (brandError) throw new Error(brandError.message);
      if (!brand) return NextResponse.json({ error: "Brand not found in this project." }, { status: 404 });
      allowedBrandIds = [brandId];
    } else {
      const { data: brands, error: brandsError } = await supabase
        .from("brands")
        .select("id")
        .eq("project_id", projectId);
      if (brandsError) throw new Error(brandsError.message);
      allowedBrandIds = (brands ?? []).map((brand) => brand.id as string);
      if (allowedBrandIds.length === 0) {
        return NextResponse.json({ error: "No brands found in this project." }, { status: 404 });
      }
    }
    const { data: selectedProducts, error: productsError } = await supabase
      .from("brand_catalogue_products")
      .select("id")
      .in("brand_id", allowedBrandIds)
      .in("id", productIds);
    if (productsError) throw new Error(productsError.message);
    if ((selectedProducts ?? []).length !== productIds.length) {
      return NextResponse.json({ error: "One or more selected products are no longer in this project catalogue." }, { status: 409 });
    }
    return NextResponse.json(await deleteCatalogueProducts({ productIds }));
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const projectId = typeof body?.projectId === "string" ? body.projectId : "";
  const brandId = typeof body?.brandId === "string" ? body.brandId : "";
  const action = body?.action;

  if (["pause_import", "resume_import", "stop_import"].includes(action)) {
    const runId = typeof body?.runId === "string" ? body.runId : "";
    if (!projectId || !runId) {
      return NextResponse.json({ error: "Missing project or import run ID." }, { status: 400 });
    }

    const supabase = getSupabaseAdmin();
    const { data: run, error: runError } = await supabase
      .from("library_import_runs")
      .select("id, source_url, brand_name, status, control_state, updated_at, next_index, product_urls, retry_urls, retry_cursor")
      .eq("id", runId)
      .eq("project_id", projectId)
      .maybeSingle();
    if (runError) return NextResponse.json({ error: runError.message }, { status: 500 });
    if (!run) return NextResponse.json({ error: "Brand import run not found." }, { status: 404 });
    if (run.status !== "ready" && run.status !== "partial") {
      return NextResponse.json({ error: "This brand import is no longer active." }, { status: 409 });
    }

    const currentState = typeof run.control_state === "string" ? run.control_state : "running";
    let nextState: string;
    if (action === "pause_import") {
      if (currentState === "paused" || currentState === "pause_requested") {
        return NextResponse.json({ controlState: currentState });
      }
      if (currentState !== "running") {
        return NextResponse.json({ error: "This brand import cannot be paused in its current state." }, { status: 409 });
      }
      nextState = "pause_requested";
    } else if (action === "resume_import") {
      if (currentState === "running") return NextResponse.json({ controlState: currentState });
      if (currentState !== "paused") {
        return NextResponse.json({ error: "Only a paused brand import can be resumed." }, { status: 409 });
      }
      nextState = "running";
    } else {
      if (currentState === "stopped" || currentState === "stop_requested") {
        return NextResponse.json({ controlState: currentState });
      }
      if (!["running", "pause_requested", "paused"].includes(currentState)) {
        return NextResponse.json({ error: "This brand import cannot be stopped in its current state." }, { status: 409 });
      }
      nextState = currentState === "paused" ? "stopped" : "stop_requested";
    }

    // With no job working there is nobody to act on a request, so apply it now.
    if (!isJobActive(run as { control_state: string | null; updated_at: string })) {
      if (nextState === "pause_requested") nextState = "paused";
      if (nextState === "stop_requested") nextState = "stopped";
    }

    const { data: updated, error: updateError } = await supabase
      .from("library_import_runs")
      .update({ control_state: nextState, updated_at: new Date().toISOString() })
      .eq("id", runId)
      .eq("project_id", projectId)
      .eq("control_state", currentState)
      .select("control_state")
      .maybeSingle();
    if (updateError) return NextResponse.json({ error: updateError.message }, { status: 500 });
    if (!updated) {
      return NextResponse.json({ error: "The import state changed. Refresh and try again." }, { status: 409 });
    }

    await recordBrandImportDiagnostic(runId, {
      stage: `run_${action.replace("_import", "")}`,
      outcome: nextState,
      brandName: run.brand_name as string | undefined,
      url: run.source_url as string | undefined,
    });
    return NextResponse.json({ controlState: nextState });
  }

  if (!projectId || !brandId) {
    return NextResponse.json({ error: "Missing project or brand ID." }, { status: 400 });
  }
  if (action !== "archive" && action !== "restore") {
    return NextResponse.json({ error: "Choose archive or restore." }, { status: 400 });
  }

  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("brands")
    .update({ brand_import_archived_at: action === "archive" ? new Date().toISOString() : null })
    .eq("id", brandId)
    .eq("project_id", projectId)
    .select("id, brand_import_archived_at")
    .maybeSingle();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data) return NextResponse.json({ error: "Brand not found in this project." }, { status: 404 });

  return NextResponse.json({
    brandId: data.id,
    archivedAt: data.brand_import_archived_at as string | null,
    archived: action === "archive",
  });
}
