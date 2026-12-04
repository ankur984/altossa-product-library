import { NextRequest, NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { generatePresentation, type PresentationProduct } from "@/lib/presentations/generatePresentation";

export const runtime = "nodejs";
export const maxDuration = 120;

function relatedName(value: unknown): string | null {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== "object") return null;
  const name = (row as Record<string, unknown>).name;
  return typeof name === "string" ? name : null;
}

async function selectedProducts(body: Record<string, unknown>): Promise<PresentationProduct[]> {
  const ids = [...new Set(body.productIds as string[])];
  if (body.source === "library") {
    const { data, error } = await getSupabaseAdmin()
      .from("brand_catalogue_products")
      .select("id, name, source_url, category_name, brand_name, images, primary_image_url, image_public_url")
      .in("id", ids);
    if (error) throw new Error(error.message);
    if (!data || data.length !== ids.length) throw new Error("Some selected Library products are no longer available.");
    return data.map((row) => ({
      id: row.id as string,
      name: row.name as string,
      source_url: row.source_url as string | null,
      category_name: row.category_name as string | null,
      brand_name: row.brand_name as string | null,
      imageUrls: [
        row.image_public_url as string | null,
        row.primary_image_url as string | null,
        ...(Array.isArray(row.images) ? row.images as string[] : []),
      ].filter((url): url is string => Boolean(url)),
    }));
  }

  if (typeof body.projectId !== "string") throw new Error("Select a project catalogue.");
  const supabase = getSupabaseAdmin();
  const { data: refs, error: refsError } = await supabase
    .from("project_products")
    .select("product_id")
    .eq("project_id", body.projectId)
    .in("product_id", ids);
  if (refsError) throw new Error(refsError.message);
  if (!refs || refs.length !== ids.length) throw new Error("Some selected products are not in this project's catalogue.");
  const { data, error } = await supabase
    .from("products")
    .select("id, name, source_url, brand:brands(name), category:categories(name), images:product_images(original_url, public_url, is_primary, status)")
    .in("id", ids);
  if (error) throw new Error(error.message);
  if (!data || data.length !== ids.length) throw new Error("Some selected products are no longer available.");
  return data.map((row) => {
    const brand = relatedName(row.brand);
    const category = relatedName(row.category);
    const images = Array.isArray(row.images) ? row.images as {
      original_url: string | null;
      public_url: string | null;
      is_primary: boolean;
      status: string;
    }[] : [];
    const orderedImages = [
      ...images.filter((image) => image.is_primary && image.status === "stored"),
      ...images.filter((image) => image.status === "stored" && !image.is_primary),
      ...images.filter((image) => image.status !== "stored"),
    ];
    return {
      id: row.id as string,
      name: row.name as string,
      source_url: row.source_url as string | null,
      category_name: category,
      brand_name: brand,
      imageUrls: orderedImages.flatMap((image) => [image.public_url, image.original_url]).filter((url): url is string => Boolean(url)),
    };
  });
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (
    !body ||
    !Array.isArray(body.productIds) ||
    body.productIds.length === 0 ||
    body.productIds.length > 60 ||
    !body.productIds.every((id: unknown) => typeof id === "string") ||
    !["library", "project"].includes(body.source)
  ) {
    return NextResponse.json({ error: "Select between 1 and 60 products to create a presentation." }, { status: 400 });
  }

  try {
    const products = await selectedProducts(body);
    const { bytes, missingImages } = await generatePresentation(products);
    const bodyBytes = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(bodyBytes).set(bytes);
    const date = new Date().toISOString().slice(0, 10);
    return new NextResponse(bodyBytes, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "Content-Disposition": `attachment; filename="altossa-product-library-${date}.pptx"`,
        "X-Missing-Images": String(missingImages),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
