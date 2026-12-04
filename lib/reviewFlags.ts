// Plain rules (no model) that tell the reviewer what is missing or unsure.
import type { ExtractedProductData } from "@/lib/types";

export function reviewFlags(data: ExtractedProductData): string[] {
  const flags: string[] = [];
  if (!data.brandName) flags.push("Brand not found");
  if (!data.description) flags.push("Description missing");
  if (!data.materials) flags.push("Materials missing");
  if (!data.dimensions) flags.push("Dimensions missing");
  if (!data.priceText) flags.push("Price not published");
  if (data.imageUrls.length === 0) flags.push("No image found");
  else if (data.imagesLowConfidence) flags.push("Image match is unsure - check it");
  if (!data.categoryHint || data.categoryHint === "other" || data.categoryHintSource === "inferred") {
    flags.push("Category is a guess - check it");
  }
  return flags;
}
