// What kind of page a pasted link is, and where it can be saved. No imports with
// side effects, so these rules can be tested on their own.

export type PageType =
  | "product"
  | "brand_site"
  | "product_listing"
  | "maker"
  | "maker_directory"
  | "object_gallery"
  | "inspiration";

export type Destination = "catalogue" | "brands" | "manufacturers" | "inspiration";

export const PAGE_LABEL: Record<PageType, string> = {
  product: "a single product page",
  brand_site: "a brand website",
  product_listing: "a product listing from one brand or shop",
  maker: "a maker, studio or gallery profile",
  maker_directory: "a directory of makers",
  object_gallery: "a collection of works by many makers",
  inspiration: "an article or reference page",
};

export const DESTINATION_LABEL: Record<Destination, string> = {
  catalogue: "Import its products",
  brands: "Save to Brands",
  manufacturers: "Save to Manufacturers",
  inspiration: "Save to Inspiration",
};

/** First entry is the recommended one. */
const DESTINATIONS: Record<PageType, Destination[]> = {
  product: [],
  brand_site: ["catalogue", "brands", "manufacturers", "inspiration"],
  product_listing: ["catalogue", "brands", "inspiration"],
  maker: ["manufacturers", "brands", "inspiration"],
  maker_directory: ["manufacturers", "inspiration"],
  object_gallery: ["inspiration", "manufacturers"],
  inspiration: ["inspiration", "manufacturers"],
};

export function destinationsFor(pageType: PageType, allowImport = true): Destination[] {
  return DESTINATIONS[pageType].filter((destination) => allowImport || destination !== "catalogue");
}

export function directoryTag(pageType: PageType): string {
  if (pageType === "maker") return "artisan";
  if (pageType === "maker_directory") return "artisan-directory";
  if (pageType === "object_gallery") return "gallery";
  if (pageType === "brand_site") return "brand";
  if (pageType === "product_listing") return "collection";
  return "reference";
}

const LANGUAGE = /^[a-z]{2}(-[a-z]{2})?$/i;

function pageSegments(url: string): string[] {
  return new URL(url).pathname.split("/").filter((part) => part && !LANGUAGE.test(part));
}

/** True when a link to a specific page was redirected to the site's home page. */
export function lostItsPath(requested: string, final: string): boolean {
  try {
    return pageSegments(requested).length > 0 && pageSegments(final).length === 0;
  } catch {
    return false;
  }
}

/** The same address with "www." added or removed. */
export function alternateHost(url: string): string | null {
  try {
    const parsed = new URL(url);
    parsed.hostname = parsed.hostname.startsWith("www.") ? parsed.hostname.slice(4) : `www.${parsed.hostname}`;
    return parsed.toString();
  } catch {
    return null;
  }
}
