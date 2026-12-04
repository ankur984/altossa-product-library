// A category page is not a product: saving one puts "Contemporary Sofas" in the catalogue.
export class ListingPageError extends Error {
  links: string[];
  constructor(links: string[]) {
    super("This page lists several products rather than one, so it was not saved as a product.");
    this.name = "ListingPageError";
    this.links = links;
  }
}

const PRODUCT_DATA = /"@type":\s*(?:"Product(?:Group)?"|\[[^\]]*"Product(?:Group)?")/;

export function isListingPage(page: { jsonLd: unknown[]; galleryImages: unknown[] }, productLinks: number): boolean {
  const data = JSON.stringify(page.jsonLd);
  if (PRODUCT_DATA.test(data)) return false;
  // A product page shows a few related items; a listing shows many.
  if (productLinks >= 15) return true;
  // Some sites mark product pages "CollectionPage" too, but those have a photo gallery.
  return data.includes('"CollectionPage"') && page.galleryImages.length === 0;
}
