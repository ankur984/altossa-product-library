// Decides what a pasted link is before anything is read into the catalogue.
// Product pages go to the usual review card; everything else asks the person
// where it belongs. Nothing here writes data.
import { generateObject } from "ai";
import { z } from "zod";
import { withGroqRetry } from "@/lib/groq/client";
import { fetchPageSignals, type PageSignals } from "@/lib/pageSignals";
import { classifyFromPath, classifyFromSignals, type ContentKind } from "@/lib/bulk/classify";
import { isProductListingPage } from "@/lib/bulk/discoverLinks";
import { productLinksIn } from "@/lib/listingProducts";
import { assertPublicUrl } from "@/lib/netGuard";
import { createToken, readToken } from "@/lib/approvalToken";
import { DESTINATION_LABEL, destinationsFor, lostItsPath, PAGE_LABEL, type PageType } from "@/lib/linkKinds";
import type { LinkChoice } from "@/lib/types";

export interface LinkChoicePayload {
  projectId: string;
  url: string;
  pageType: PageType;
  name: string;
  summary: string | null;
  location: string | null;
  craft: string | null;
}

export type Triage = { kind: "product"; url: string } | { kind: "choice"; choice: LinkChoice; pageType: PageType };

function secret(): string {
  const value = process.env.APPROVAL_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!value) throw new Error("APPROVAL_SECRET is not configured.");
  return value;
}

export function readLinkChoice(token: string): LinkChoicePayload | null {
  const payload = readToken<LinkChoicePayload & { type?: string }>(token, secret());
  return payload?.type === "link" ? payload : null;
}

const schema = z.object({
  pageType: z.enum(["product", "brand_site", "product_listing", "maker", "maker_directory", "object_gallery", "inspiration"]),
  name: z.string().describe("Name of the brand, maker, directory, collection or article this page is about"),
  summary: z.string().nullable().describe("One sentence saying what the page contains, else null"),
  location: z.string().nullable().describe("City or country if stated, else null"),
  craft: z.string().nullable().describe("Craft or specialisation if stated, else null"),
});

async function describePage(url: string, signals: PageSignals) {
  // Content links say more than menus: item cards often name each maker.
  const content = signals.links.filter((link) => !link.isNavigation && link.text.trim().length > 3);
  const links = [...new Map(content.map((link) => [link.href, link])).values()]
    .slice(0, 60)
    .map((link) => `${link.text.replace(/\s+/g, " ").trim().slice(0, 80)} -> ${link.href}`);
  const prompt = `Classify this web page for an interior-design product library.

pageType meanings:
- product: ONE specific item with its own name (furniture, lamp, artwork or object)
- brand_site: the home or about page of one brand that sells its own products
- product_listing: a category or collection page listing products of one brand or shop
- maker: the profile of one artisan, designer, studio, workshop or gallery
- maker_directory: a list of many artisans, studios, galleries or members
- object_gallery: a browsable collection of objects or works made by MANY different makers (guide, museum, curated platform)
- inspiration: an article, project, editorial or anything else

Rules:
- If the listed items are credited to different people or studios (for example "... by <name>"), it is object_gallery, not product_listing.
- A guide, museum, foundation, cultural movement, award or association is never a brand_site, even on its home page: use object_gallery, maker_directory or inspiration.
- brand_site and product_listing require that one company makes or sells the products shown.

For brand_site and product_listing, name is the brand or shop name (not the page title).

Never invent details. URL: ${url}
Title: ${signals.title ?? ""}
Meta description: ${signals.metaDescription ?? ""}
Page text: ${(signals.mainTextSnippet || signals.textSnippet).slice(0, 2500)}
Links on the page:
${links.join("\n")}`;
  try {
    const { object } = await withGroqRetry((model) => generateObject({ model, schema, prompt }));
    return object;
  } catch {
    return null;
  }
}

function fallbackType(kind: ContentKind | null): PageType {
  if (kind === "product") return "product";
  if (kind === "brand") return "brand_site";
  if (kind === "collection") return "product_listing";
  if (kind === "artisan_profile") return "maker";
  if (kind === "artisan_directory") return "maker_directory";
  if (kind === "gallery") return "object_gallery";
  return "inspiration";
}

function isProductDetail(url: string, signals: PageSignals): boolean {
  if (isProductListingPage(signals)) return false;
  return signals.jsonLdTypes.includes("Product") || classifyFromPath(url) === "product";
}

function hostOf(url: string): string {
  return new URL(url).hostname.replace(/^www\./, "");
}

/** Only one company's own site or listing can be bulk-imported as a catalogue. */
export function isImportable(pageType: PageType): boolean {
  return pageType === "brand_site" || pageType === "product_listing";
}

export async function triageLink(projectId: string, requested: string): Promise<Triage> {
  await assertPublicUrl(requested);
  const signals = await fetchPageSignals(requested, AbortSignal.timeout(15_000)).catch(() => null);
  const redirectedHome = signals ? lostItsPath(requested, signals.finalUrl) : false;
  const url = signals && !redirectedHome ? signals.finalUrl : requested;
  const pathKind = classifyFromPath(url);
  const isHomePage = new URL(url).pathname.replace(/\/+$/, "") === "";

  if (signals && !redirectedHome && !isHomePage && isProductDetail(url, signals)) return { kind: "product", url };
  // An unreadable page that looks like a product still gets the product reader, which has its own fallbacks.
  if (!signals && !isHomePage && (pathKind === "product" || pathKind === null)) return { kind: "product", url };

  const info = signals && !redirectedHome ? await describePage(url, signals) : null;
  let pageType: PageType = info?.pageType
    ?? (redirectedHome ? "inspiration" : fallbackType(signals ? classifyFromSignals(url, signals) : pathKind));
  if (pageType === "product") {
    if (!isHomePage) return { kind: "product", url };
    pageType = "brand_site";
  }

  const name = (info?.name || signals?.title || hostOf(url)).trim().slice(0, 200);
  const payload: LinkChoicePayload & { type: "link" } = {
    type: "link",
    projectId,
    url,
    pageType,
    name,
    summary: info?.summary ?? signals?.metaDescription?.slice(0, 500) ?? null,
    location: info?.location ?? null,
    craft: info?.craft ?? null,
  };
  const note = redirectedHome
    ? "This address redirects to the site's home page, so the page itself could not be read."
    : !signals
      ? "The page could not be read, so check the details before saving."
      : null;
  // Brand-wide import writes many records without review, so the public demo does not offer it.
  const destinations = destinationsFor(pageType, process.env.DEMO_MODE !== "true" && Boolean(signals) && !redirectedHome);
  // Products linked from the page can be reviewed one by one, wherever the page itself is saved.
  const found = signals && !redirectedHome && pageType !== "maker_directory" ? productLinksIn(signals).length : 0;
  const options: LinkChoice["options"] = destinations.map((id) => ({ id, label: DESTINATION_LABEL[id], recommended: false }));
  if (found > 0) options.unshift({ id: "products", label: `Review its products (${found}${found >= 40 ? "+" : ""})`, recommended: false });
  if (options[0]) options[0].recommended = true;

  return {
    kind: "choice",
    pageType,
    choice: {
      token: createToken(payload, secret()),
      url,
      name,
      summary: payload.summary,
      pageLabel: redirectedHome || !signals ? "a page I could not read" : PAGE_LABEL[pageType],
      imageUrl: signals?.ogImages[0] ?? null,
      note,
      options,
    },
  };
}
