// Keeps our own copy of catalogue images, so a source site cannot break them later.
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { findAndUploadImage } from "@/lib/images";

export const IMAGE_BATCH = 12;

export async function storeCatalogueImages(rows: Array<{ id: string; brand_id: string | null; images: unknown }>) {
  const supabase = getSupabaseAdmin();
  let stored = 0;
  const queue = [...rows];
  const worker = async () => {
    for (let row = queue.shift(); row; row = queue.shift()) {
      const urls = Array.isArray(row.images) ? row.images.filter((url): url is string => typeof url === "string") : [];
      const image = await findAndUploadImage(`brand-catalogue/${row.brand_id}/${row.id}`, urls, { validateWithVision: false })
        .catch(() => null);
      if (image) stored++;
      const { error } = await supabase.from("brand_catalogue_products")
        .update(image
          ? { image_storage_path: image.storagePath, image_public_url: image.publicUrl, image_status: "stored" }
          : { image_status: "failed" })
        .eq("id", row.id);
      if (error) throw new Error(error.message);
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return stored;
}
