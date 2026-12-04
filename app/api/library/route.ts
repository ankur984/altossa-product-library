import { NextRequest, NextResponse } from "next/server";
import { deleteCatalogueProducts, getLibraryProducts } from "@/lib/library";

export async function GET(req: NextRequest) {
  const search = req.nextUrl.searchParams;
  try {
    const result = await getLibraryProducts({
      q: search.get("q") ?? undefined,
      brand: search.get("brand") ?? undefined,
      category: search.get("category") ?? undefined,
      limit: search.has("limit") ? Number(search.get("limit")) : undefined,
      offset: search.has("offset") ? Number(search.get("offset")) : undefined,
    });
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") {
    return NextResponse.json({ error: "Invalid delete request." }, { status: 400 });
  }

  if (body.action === "brand") {
    const brandName = typeof body.brandName === "string" ? body.brandName.trim() : "";
    if (!brandName || brandName.length > 100) {
      return NextResponse.json({ error: "Choose a valid brand to delete." }, { status: 400 });
    }
    try {
      return NextResponse.json(await deleteCatalogueProducts({ brandName }));
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 500 });
    }
  }

  if (body.action === "products") {
    const productIds = body.productIds;
    if (!Array.isArray(productIds) || productIds.length === 0 || productIds.length > 500 ||
      !productIds.every((id: unknown) => typeof id === "string" && id.length <= 64)) {
      return NextResponse.json({ error: "Select between 1 and 500 valid products to delete." }, { status: 400 });
    }
    try {
      return NextResponse.json(await deleteCatalogueProducts({ productIds: [...new Set(productIds)] }));
    } catch (error) {
      return NextResponse.json({ error: (error as Error).message }, { status: 500 });
    }
  }

  return NextResponse.json({ error: "Choose products or a brand to delete." }, { status: 400 });
}
