import { NextResponse } from "next/server";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { generatePresentation, type PresentationProduct } from "@/lib/presentations/generatePresentation";

export const runtime = "nodejs";
export const maxDuration = 120;

type Params = { params: Promise<{ id: string }> };

export async function POST(_req: Request, { params }: Params) {
  const { id: projectId } = await params;
  const supabase = getSupabaseAdmin();
  const { data: project, error: projectError } = await supabase.from("projects").select("id").eq("id", projectId).maybeSingle();
  if (projectError) return NextResponse.json({ error: projectError.message }, { status: 500 });
  if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });

  const { data, error } = await supabase.from("project_presentation_items")
    .select("id, name, source_url, category_name, brand_name, image_url, details, notes, section_order, sort_order")
    .eq("project_id", projectId)
    .order("section_order")
    .order("sort_order");
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  if (!data?.length) return NextResponse.json({ error: "Add items to the presentation before downloading." }, { status: 400 });
  if (data.length > 100) return NextResponse.json({ error: "Presentations are limited to 100 items per download." }, { status: 400 });

  try {
    const products: PresentationProduct[] = data.map((item) => ({
      id: item.id,
      name: item.name,
      source_url: item.source_url,
      category_name: item.category_name,
      brand_name: item.brand_name,
      notes: item.notes,
      imageUrls: [...new Set([
        item.image_url,
        ...(Array.isArray(item.details?.imageUrls) ? item.details.imageUrls : []),
      ].filter((url): url is string => typeof url === "string" && Boolean(url)))],
    }));
    const { bytes, missingImages } = await generatePresentation(products);
    const output = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(output).set(bytes);
    const date = new Date().toISOString().slice(0, 10);
    return new NextResponse(output, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "Content-Disposition": `attachment; filename="altossa-presentation-${date}.pptx"`,
        "X-Missing-Images": String(missingImages),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
