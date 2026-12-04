import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { getBrandCatalogueImageCandidates } from "@/lib/productImages";

type Params = { params: Promise<{ id: string }> };
type ItemType = "product" | "catalogue_product" | "inspiration";
type Selection = { type: ItemType; id: string };
type PresentationRow = {
  item_type: ItemType;
  product_id: string | null;
  catalogue_product_id: string | null;
  inspiration_id: string | null;
  name: string;
  brand_name: string | null;
  category_name: string | null;
  source_url: string | null;
  image_url: string | null;
  details: Record<string, unknown>;
  section_order: number;
  sort_order: number;
};

function relatedName(value: unknown): string | null {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== "object") return null;
  const name = (row as Record<string, unknown>).name;
  return typeof name === "string" ? name : null;
}

function parseSelections(value: unknown): Selection[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > 100) return null;
  const items: Selection[] = [];
  for (const candidate of value) {
    if (
      !candidate ||
      typeof candidate !== "object" ||
      !["product", "catalogue_product", "inspiration"].includes((candidate as Selection).type) ||
      typeof (candidate as Selection).id !== "string" ||
      !(candidate as Selection).id
    ) return null;
    items.push({ type: (candidate as Selection).type, id: (candidate as Selection).id });
  }
  return [...new Map(items.map((item) => [`${item.type}:${item.id}`, item])).values()];
}

async function ensureProject(projectId: string) {
  const { data, error } = await getSupabaseAdmin().from("projects").select("id").eq("id", projectId).maybeSingle();
  if (error) throw new Error(error.message);
  return Boolean(data);
}

export async function GET(_req: NextRequest, { params }: Params) {
  const { id } = await params;
  try {
    if (!(await ensureProject(id))) return NextResponse.json({ error: "Project not found." }, { status: 404 });
    const { data, error } = await getSupabaseAdmin()
      .from("project_presentation_items")
      .select("*")
      .eq("project_id", id)
      .order("section_order")
      .order("sort_order")
      .order("created_at");
    if (error) throw new Error(error.message);
    return NextResponse.json({ items: data ?? [] });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

export async function POST(req: NextRequest, { params }: Params) {
  const { id: projectId } = await params;
  const body = await req.json().catch(() => null);
  const selections = parseSelections(body?.items);
  if (!selections) return NextResponse.json({ error: "Select between 1 and 100 valid items." }, { status: 400 });

  try {
    const supabase = getSupabaseAdmin();
    const projectFound = ensureProject(projectId);
    projectFound.catch(() => undefined);
    const productIds = selections.filter((item) => item.type === "product").map((item) => item.id);
    const catalogueIds = selections.filter((item) => item.type === "catalogue_product").map((item) => item.id);
    const inspirationIds = selections.filter((item) => item.type === "inspiration").map((item) => item.id);

    // Everything is read at once; nothing is written until the checks below pass.
    const details = Promise.all([
      productIds.length
        ? supabase.from("products")
            .select("id, name, description, materials, dimensions, price_text, source_url, brand:brands(name), category:categories(name), images:product_images(original_url, public_url, is_primary, status)")
            .in("id", productIds)
        : Promise.resolve({ data: [], error: null }),
      inspirationIds.length
        ? supabase.from("inspirations")
            .select("id, title, description, caption, platform, source_url, image_original_url, image_public_url, image_status, tags")
            .in("id", inspirationIds)
        : Promise.resolve({ data: [], error: null }),
    ]);

    const [productMembership, catalogueProducts, inspirationMembership] = await Promise.all([
      productIds.length
        ? supabase.from("project_products").select("product_id").eq("project_id", projectId).in("product_id", productIds)
        : Promise.resolve({ data: [], error: null }),
      catalogueIds.length
        ? supabase.from("brand_catalogue_products")
            .select("id, name, description, materials, dimensions, price_text, source_url, category_name, brand_name, images, primary_image_url, image_public_url, image_status, brand:brands!inner(name, project_id)")
            .in("id", catalogueIds)
            .eq("brand.project_id", projectId)
        : Promise.resolve({ data: [], error: null }),
      inspirationIds.length
        ? supabase.from("project_inspirations").select("inspiration_id").eq("project_id", projectId).in("inspiration_id", inspirationIds)
        : Promise.resolve({ data: [], error: null }),
    ]);
    if (!(await projectFound)) return NextResponse.json({ error: "Project not found." }, { status: 404 });
    for (const result of [productMembership, catalogueProducts, inspirationMembership]) {
      if (result.error) throw new Error(result.error.message);
    }
    if ((productMembership.data ?? []).length !== productIds.length) {
      return NextResponse.json({ error: "One or more products are not in this project." }, { status: 409 });
    }
    if ((catalogueProducts.data ?? []).length !== catalogueIds.length) {
      return NextResponse.json({ error: "One or more Brand Import products are not in this project." }, { status: 409 });
    }
    if ((inspirationMembership.data ?? []).length !== inspirationIds.length) {
      return NextResponse.json({ error: "One or more references are not in this project." }, { status: 409 });
    }

    const [products, inspirations] = await details;
    if (products.error) throw new Error(products.error.message);
    if (inspirations.error) throw new Error(inspirations.error.message);
    if ((products.data ?? []).length !== productIds.length || (inspirations.data ?? []).length !== inspirationIds.length) {
      return NextResponse.json({ error: "One or more selected items are no longer available." }, { status: 409 });
    }

    const rows: PresentationRow[] = [];
    for (const product of products.data ?? []) {
      const images = Array.isArray(product.images) ? product.images as {
        original_url: string | null; public_url: string | null; is_primary: boolean; status: string;
      }[] : [];
      const ordered = [
        ...images.filter((image) => image.status === "stored" && image.is_primary),
        ...images.filter((image) => image.status === "stored" && !image.is_primary),
        ...images.filter((image) => image.status !== "stored"),
      ];
      const imageUrls = ordered.flatMap((image) => [image.public_url, image.original_url]).filter((url): url is string => Boolean(url));
      rows.push({
        item_type: "product",
        product_id: product.id,
        catalogue_product_id: null,
        inspiration_id: null,
        name: product.name,
        brand_name: relatedName(product.brand),
        category_name: relatedName(product.category),
        source_url: product.source_url,
        image_url: imageUrls[0] ?? null,
        details: {
          description: product.description,
          materials: product.materials,
          dimensions: product.dimensions,
          priceText: product.price_text,
          imageUrls,
        },
        section_order: 0,
        sort_order: 0,
      });
    }
    for (const product of catalogueProducts.data ?? []) {
      const imageUrls = getBrandCatalogueImageCandidates(product);
      const brand = Array.isArray(product.brand) ? product.brand[0] : product.brand;
      rows.push({
        item_type: "catalogue_product",
        product_id: null,
        catalogue_product_id: product.id,
        inspiration_id: null,
        name: product.name,
        brand_name: product.brand_name ?? brand?.name ?? null,
        category_name: product.category_name,
        source_url: product.source_url,
        image_url: imageUrls[0] ?? null,
        details: {
          description: product.description,
          materials: product.materials,
          dimensions: product.dimensions,
          priceText: product.price_text,
          imageStatus: product.image_status,
          imageUrls,
        },
        section_order: 0,
        sort_order: 0,
      });
    }
    for (const inspiration of inspirations.data ?? []) {
      rows.push({
        item_type: "inspiration",
        product_id: null,
        catalogue_product_id: null,
        inspiration_id: inspiration.id,
        name: inspiration.title ?? "Untitled reference",
        brand_name: null,
        category_name: inspiration.platform,
        source_url: inspiration.source_url,
        image_url: inspiration.image_status === "stored"
          ? inspiration.image_public_url ?? inspiration.image_original_url
          : inspiration.image_original_url ?? inspiration.image_public_url,
        details: {
          description: inspiration.description,
          caption: inspiration.caption,
          tags: inspiration.tags,
        },
        section_order: 0,
        sort_order: 0,
      });
    }

    const { data: result, error } = await supabase.rpc("add_project_presentation_items", {
      p_project_id: projectId,
      p_items: rows,
    });
    if (error) throw new Error(error.message);
    const stats = Array.isArray(result) ? result[0] : result;
    return NextResponse.json({ added: Number(stats?.added) || 0, duplicates: Number(stats?.duplicates) || 0 });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest, { params }: Params) {
  const { id: projectId } = await params;
  const body = await req.json().catch(() => null);
  if (typeof body?.itemId === "string") {
    if (typeof body.notes !== "string") return NextResponse.json({ error: "Provide a product note." }, { status: 400 });
    if (body.notes.length > 500) return NextResponse.json({ error: "Product notes must be 500 characters or fewer." }, { status: 400 });
    try {
      const supabase = getSupabaseAdmin();
      if (!(await ensureProject(projectId))) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const notes = body.notes.trim();
      const { data, error } = await supabase.from("project_presentation_items")
        .update({ notes })
        .eq("id", body.itemId)
        .eq("project_id", projectId)
        .select("id")
        .maybeSingle();
      if (error) throw new Error(error.message);
      if (!data) return NextResponse.json({ error: "Presentation item not found." }, { status: 404 });
      return NextResponse.json({ ok: true, notes });
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 500 });
    }
  }
  if (!Array.isArray(body?.items) || body.items.length > 300) {
    return NextResponse.json({ error: "Provide up to 300 ordered presentation items." }, { status: 400 });
  }
  for (const item of body.items) {
    if (
      !item || typeof item.id !== "string" ||
      !Number.isInteger(item.sort_order) || item.sort_order < 0 ||
      !Number.isInteger(item.section_order) || item.section_order < 0
    ) return NextResponse.json({ error: "Presentation order values are invalid." }, { status: 400 });
  }
  try {
    const supabase = getSupabaseAdmin();
    const existing = await supabase.from("project_presentation_items").select("id").eq("project_id", projectId);
    if (existing.error) throw new Error(existing.error.message);
    const allowed = new Set((existing.data ?? []).map((item) => item.id));
    if (body.items.some((item: { id: string }) => !allowed.has(item.id))) {
      return NextResponse.json({ error: "One or more presentation items do not belong to this project." }, { status: 409 });
    }
    const order = body.items as { id: string; sort_order: number; section_order: number }[];
    for (let offset = 0; offset < order.length; offset += 25) {
      const results = await Promise.all(order.slice(offset, offset + 25).map((item) =>
        supabase.from("project_presentation_items")
          .update({ sort_order: item.sort_order, section_order: item.section_order })
          .eq("id", item.id)
          .eq("project_id", projectId),
      ));
      const failed = results.find((result) => result.error);
      if (failed?.error) throw new Error(failed.error.message);
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: Params) {
  const { id: projectId } = await params;
  const body = await req.json().catch(() => null);
  if (body?.clearAll === true) {
    try {
      if (!(await ensureProject(projectId))) return NextResponse.json({ error: "Project not found." }, { status: 404 });
      const { error, count } = await getSupabaseAdmin().from("project_presentation_items")
        .delete({ count: "exact" })
        .eq("project_id", projectId);
      if (error) throw new Error(error.message);
      return NextResponse.json({ ok: true, removed: count ?? 0 });
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 500 });
    }
  }
  if (typeof body?.itemId !== "string") return NextResponse.json({ error: "Missing presentation item ID." }, { status: 400 });
  const { error, count } = await getSupabaseAdmin()
    .from("project_presentation_items")
    .delete({ count: "exact" })
    .eq("id", body.itemId)
    .eq("project_id", projectId);
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!count) return NextResponse.json({ error: "Presentation item not found." }, { status: 404 });
  return NextResponse.json({ ok: true });
}
