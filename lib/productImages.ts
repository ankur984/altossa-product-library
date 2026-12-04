import type { ProductImage } from "@/lib/types";

export interface BrandCatalogueImageSource {
  images?: unknown;
  primary_image_url?: string | null;
  image_storage_path?: string | null;
  image_public_url?: string | null;
  image_status?: string | null;
}

export function getBrandCatalogueImageCandidates(source: BrandCatalogueImageSource): string[] {
  const candidates: string[] = [];
  const add = (value: unknown) => {
    if (typeof value !== "string") return;
    const url = value.trim();
    if (url && !candidates.includes(url)) candidates.push(url);
  };

  add(source.primary_image_url);
  if (Array.isArray(source.images)) {
    for (const image of source.images) {
      if (typeof image === "string") {
        add(image);
      } else if (image && typeof image === "object") {
        const record = image as Record<string, unknown>;
        add(record.original_url);
        add(record.url);
        add(record.src);
        add(record.public_url);
      }
    }
  }
  add(source.image_public_url);
  return candidates;
}

export function getStoredBrandCatalogueImage(source: BrandCatalogueImageSource): {
  storage_path: string;
  public_url: string;
} | null {
  if (
    source.image_status !== "stored" ||
    typeof source.image_storage_path !== "string" ||
    !source.image_storage_path ||
    typeof source.image_public_url !== "string" ||
    !source.image_public_url
  ) {
    return null;
  }
  return { storage_path: source.image_storage_path, public_url: source.image_public_url };
}

export function getProductImageUrl(images: ProductImage[] | null | undefined): string | null {
  if (!images?.length) return null;
  const storedPrimary = images.find((image) => image.is_primary && image.status === "stored" && image.public_url);
  const storedAny = images.find((image) => image.status === "stored" && image.public_url);
  const primary = images.find((image) => image.is_primary);
  const anyOriginal = images.find((image) => image.original_url);
  return storedPrimary?.public_url ?? storedAny?.public_url ?? primary?.original_url ?? anyOriginal?.original_url ?? null;
}
