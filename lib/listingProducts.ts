// Finds the individual product pages linked from a listing, using the plain page.
import { fetchPageSignals, type PageSignals } from "@/lib/pageSignals";
import { discoverProductLinks } from "@/lib/bulk/discoverLinks";
import { assertPublicUrl } from "@/lib/netGuard";

export const LISTING_LIMIT = 40;

export function productLinksIn(signals: PageSignals): string[] {
  const own = new URL(signals.finalUrl).pathname.replace(/\/+$/, "");
  const links = discoverProductLinks(signals, LISTING_LIMIT).filter((href) => new URL(href).pathname.replace(/\/+$/, "") !== own);
  return [...new Map(links.map((href) => [href.split("#")[0].replace(/\/+$/, ""), href])).values()];
}

export async function findListingProducts(url: string): Promise<string[]> {
  await assertPublicUrl(url);
  return productLinksIn(await fetchPageSignals(url, AbortSignal.timeout(15_000)));
}
