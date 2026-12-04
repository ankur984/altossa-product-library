import { isProductPageUrl } from "@/lib/bulk/urlClassification";

export interface BatchEntityLinkSignal {
  href: string;
  text: string;
  isNavigation?: boolean;
}

function listingPageNumber(url: string): number | null {
  try {
    const parsed = new URL(url);
    const pathMatch = parsed.pathname.match(/\/page\/(\d+)(?:\/|$)/i);
    const queryValue = parsed.searchParams.get("page") ?? parsed.searchParams.get("paged");
    const value = Number(pathMatch?.[1] ?? queryValue);
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  } catch {
    return null;
  }
}

export function nextBatchListingPageUrl(
  links: BatchEntityLinkSignal[],
  currentUrl: string,
): string | null {
  const currentPage = listingPageNumber(currentUrl) ?? 1;
  let current: URL;
  try {
    current = new URL(currentUrl);
  } catch {
    return null;
  }
  const candidates = links.flatMap((link) => {
    try {
      const target = new URL(link.href, currentUrl);
      if (target.hostname.toLowerCase() !== current.hostname.toLowerCase()) return [];
      const page = listingPageNumber(target.toString());
      const isNext = /\b(next|suivant|weiter|older|more)\b|[»›→]/i.test(link.text);
      const hasPagePattern = /\/page\/\d+(?:\/|$)/i.test(target.pathname) ||
        target.searchParams.has("page") || target.searchParams.has("paged");
      if (!hasPagePattern || (!isNext && (page === null || page <= currentPage))) return [];
      return [{ url: target.toString(), page: page ?? currentPage + 1, isNext }];
    } catch {
      return [];
    }
  });
  return candidates.sort((left, right) =>
    Number(right.isNext) - Number(left.isNext) || left.page - right.page,
  )[0]?.url ?? null;
}

const NON_PROFILE_PATH_SEGMENTS =
  /^(?:news|blog|events?|articles?|search|recherche|tags?|categories|collections|page(?:[-_]?\d+)?|pages|contact|about|a-propos|join|rejoindre|adherer)$/i;
const ENTITY_DIRECTORY_ROUTE =
  /^(?:members?|membres?|artists?|artistes?|artisans?|artisanes?|ateliers?|workshops?|designers?|makers?|profiles?|profils?|creators?|créateurs?|künstler(?:innen)?|mitglieder|werkstätten?|repertoire(?:[-_].*)?|annuaire(?:[-_].*)?|directory(?:[-_].*)?)$/i;
const ASSOCIATION_LISTING_ROUTE =
  /^(?:unsere[-_]mitglieder|our[-_]members|mitglied(?:er)?verzeichnis|verzeichnis|repertoire(?:[-_].*)?|annuaire(?:[-_].*)?|directory(?:[-_].*)?|members?|membres?|mitglieder|artists?|artistes?|artisans?|ateliers?|workshops?|designers?|makers?|profiles?|profils?|creators?)$/i;
const GALLERY_LISTING_ROUTE =
  /^(?:artworks|works|oeuvres|pieces|creations|artists?|artistes?|artisans?|designers?|creators?|galleries?|galeries?)$/i;
const GALLERY_CATEGORY_ROUTE =
  /^(?:furniture|seating|tables?|chairs?|lighting|lamps?|mirrors?|consoles?|shelvings?|bookcases?|wardrobes?|sideboards?|desks?|beds?|sofas?|armchairs?|stools?|objects?|decorative-objects|sculptures?|paintings?|drawings?|photography|ceramics?|jewellery|jewelry|vases?|rugs?|textiles?)$/i;
const PAGINATION_PARAMETERS = new Set(["page", "paged", "p", "cursor", "offset", "limit"]);

function pathSegments(url: URL): string[] {
  try {
    return decodeURIComponent(url.pathname).split("/").filter(Boolean);
  } catch {
    return url.pathname.split("/").filter(Boolean);
  }
}

export function isBatchEntityListingPageUrl(
  url: string,
  sourceType: "directory" | "association" | "gallery_curator",
): boolean {
  try {
    const segments = pathSegments(new URL(url));
    const leaf = segments.at(-1) ?? "";
    if (sourceType !== "gallery_curator") return ASSOCIATION_LISTING_ROUTE.test(leaf);
    const hasGalleryListingParent = segments.slice(0, -1).some((segment) => GALLERY_LISTING_ROUTE.test(segment));
    return GALLERY_LISTING_ROUTE.test(leaf) ||
      ASSOCIATION_LISTING_ROUTE.test(leaf) ||
      (hasGalleryListingParent && GALLERY_CATEGORY_ROUTE.test(leaf));
  } catch {
    return false;
  }
}

export function extractBatchEntityListingLinks(
  links: BatchEntityLinkSignal[],
  sourceUrl: string,
  sourceType: "directory" | "association" | "gallery_curator",
  limit = 5,
): Array<{ url: string; text: string }> {
  let source: URL;
  try {
    source = new URL(sourceUrl);
  } catch {
    return [];
  }
  if (isBatchEntityListingPageUrl(sourceUrl, sourceType)) return [];
  const seen = new Set<string>();
  const results: Array<{ url: string; text: string }> = [];
  for (const link of links) {
    try {
      const target = new URL(link.href, sourceUrl);
      if (!/^https?:$/.test(target.protocol) || target.hostname.toLowerCase() !== source.hostname.toLowerCase()) continue;
      const listingRoute = isBatchEntityListingPageUrl(target.toString(), sourceType);
      if (!listingRoute) continue;
      target.hash = "";
      const pageParams = [...target.searchParams.entries()]
        .filter(([name]) => PAGINATION_PARAMETERS.has(name.toLowerCase()));
      target.search = "";
      for (const [name, value] of pageParams) target.searchParams.append(name, value);
      const key = `${target.origin.toLowerCase()}${target.pathname.replace(/\/+$/, "").toLowerCase()}${target.search}`;
      const sourceKey = `${source.origin.toLowerCase()}${source.pathname.replace(/\/+$/, "").toLowerCase()}`;
      if (key === sourceKey || seen.has(key)) continue;
      seen.add(key);
      results.push({ url: target.toString(), text: link.text });
      if (results.length >= limit) break;
    } catch {
      continue;
    }
  }
  return results;
}

export function extractBatchEntityProfileLinks(
  pages: BatchEntityLinkSignal[][],
  sourceUrl: string,
  limit = 60,
  options: { allowExternal?: boolean } = {},
): Array<{ url: string; text: string }> {
  let sourceHost: string;
  try {
    sourceHost = new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    return [];
  }

  const seen = new Set<string>();
  const results: Array<{ url: string; text: string }> = [];
  for (const link of pages.flat()) {
    try {
      const target = new URL(link.href, sourceUrl);
      if (!/^https?:$/.test(target.protocol)) continue;
      const external = target.hostname.toLowerCase() !== sourceHost;
      if (external) {
        const label = link.text.trim();
        if (!options.allowExternal || link.isNavigation || label.length < 3 || label.length > 120) continue;
        if (/\b(?:instagram|facebook|pinterest|youtube|tiktok|linkedin|twitter|x\.com)\b/i.test(target.hostname)) continue;
      }
      const pathSegments = decodeURIComponent(target.pathname).split("/").filter(Boolean);
      if (pathSegments.some((segment) => NON_PROFILE_PATH_SEGMENTS.test(segment))) continue;
      if (!external) {
        const directoryIndex = pathSegments.findIndex((segment) => ENTITY_DIRECTORY_ROUTE.test(segment));
        if (directoryIndex < 0 || pathSegments.length - directoryIndex !== 2) continue;
      }
      target.hash = "";
      const url = target.toString();
      if (url === sourceUrl || seen.has(url)) continue;
      seen.add(url);
      results.push({ url, text: link.text });
      if (results.length >= limit) break;
    } catch {
      continue;
    }
  }
  return results;
}

export function extractBatchGalleryWorkLinks(
  pages: BatchEntityLinkSignal[][],
  sourceUrl: string,
  limit = 500,
): Array<{ url: string; text: string }> {
  let sourceHost: string;
  try {
    sourceHost = new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    return [];
  }
  const seen = new Set<string>();
  const results: Array<{ url: string; text: string }> = [];
  for (const link of pages.flat()) {
    try {
      const target = new URL(link.href, sourceUrl);
      if (!/^https?:$/.test(target.protocol) || target.hostname.toLowerCase() !== sourceHost) continue;
      target.hash = "";
      const url = target.toString();
      if (isBatchEntityListingPageUrl(url, "gallery_curator") || !isProductPageUrl(url)) continue;
      const key = `${target.origin.toLowerCase()}${target.pathname.replace(/\/+$/, "").toLowerCase()}${target.search}`;
      if (seen.has(key)) continue;
      seen.add(key);
      results.push({ url, text: link.text });
      if (results.length >= limit) break;
    } catch {
      continue;
    }
  }
  return results;
}
