import { fetchPageSignals } from "@/lib/pageSignals";
import type { PageSignals } from "@/lib/pageSignals";
import {
  discoverProductLinks,
  discoverCollectionLinks,
  discoverPotentialCollectionLinks,
  discoverPaginationLinks,
  hasUnlinkedLoadMoreControl,
  discoverFromSitemap,
  isProductPageUrl,
  isProductListingPage,
  getLocalePrefix,
  collectionAncestorsFromProductUrl,
} from "@/lib/bulk/discoverLinks";
import {
  categoryFilterIdentity,
  isProductCatalogueIndexUrl,
} from "@/lib/bulk/urlClassification";
import { tavilySearch } from "@/lib/tavily";
import type { BrandImportDiagnostic } from "@/lib/bulk/brandImportDiagnostics";
import type {
  RenderedListingPage,
  RenderedListingProvider,
} from "@/lib/bulk/renderedListing";
import {
  categoryHintFromExplicitLabel,
  categoryHintsFromEvidence,
  categoryFromCollectionPage,
  isGenericCollectionNavigationLabel,
  mergeProductCategoryHints,
  type ProductCategoryHint,
  type ProductCategoryHintsByProduct,
} from "@/lib/productCategory";

export interface BrandCrawlCategoryCoverage {
  name: string;
  slug: string;
  url: string;
  sourceCategoryName?: string;
  sourceSubtypeName?: string;
  sourceFilters?: Array<{
    label: string;
    attribute: string;
    value: string;
    sourceUrls: string[];
    productUrlCount: number;
    displayedProductCount: number | null;
    verified: boolean;
  }>;
  discoveryStatus: "verified" | "partial" | "unverified";
  verificationMethod?: "rendered_listing" | "parent_filter_taxonomy" | "html_listing" | "search_fallback";
  reason?: string;
  productUrls: string[];
  directProductLinks: number;
  sitemapFilterMatches: number;
  fallbackResults: number;
  verifiedByPage: boolean;
  truncated: boolean;
  displayedProductCount?: number | null;
  renderedProductCount?: number;
  renderedByBrowser?: boolean;
}

export interface BrandCrawlResult {
  productUrls: string[];
  categoryHintsByProduct: ProductCategoryHintsByProduct;
  categoryCoverage: BrandCrawlCategoryCoverage[];
  stats: {
    sitemapUsed: boolean;
    collectionsCrawled: number;
    tavilyFallback: boolean;
    totalDiscovered: number;
    truncated: boolean;
    duplicateProductUrls: number;
    categoriesDiscovered: number;
    categoryFallbackSearches: number;
    renderedPagesCrawled: number;
    renderedProductsDiscovered: number;
    browserRenderFailures: number;
    truncationReasons: string[];
  };
}

const COLLECTION_CONCURRENCY = 8;
const COLLECTION_TIMEOUT_MS = 12_000;
// Once plain page reads have found a usable catalogue, the slower steps are cut
// short: browser rendering costs tens of seconds per page.
const ENOUGH_STATIC_PRODUCTS = 40;
const COLLECTION_BUDGET_MS = 40_000;
const CATEGORY_SEARCH_LIMIT = 20;

function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return ""; }
}

function belongsToBrand(url: string, host: string): boolean {
  const candidateHost = hostOf(url);
  return candidateHost === host || candidateHost.endsWith(`.${host}`);
}

function normalizeCatalogueUrl(url: string): string | null {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    for (const key of [...parsed.searchParams.keys()]) {
      if (/^(utm_.+|fbclid|gclid|_ga)$/i.test(key)) parsed.searchParams.delete(key);
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function productIdentityUrl(url: string): string {
  const normalized = normalizeCatalogueUrl(url);
  if (!normalized || !isProductPageUrl(normalized)) return normalized ?? url;
  const parsed = new URL(normalized);
  for (const key of [...parsed.searchParams.keys()]) {
    if (/^(?:c|cat|category|category_id|collection|collection_id|product_category|product-category)$/i.test(key)) {
      parsed.searchParams.delete(key);
    }
  }
  return parsed.toString();
}

function categoryFilterValues(url: string): Set<string> {
  const identity = categoryFilterIdentity(url);
  if (!identity) return new Set();
  try {
    const filters = JSON.parse(identity) as [string, string][];
    return new Set(filters.flatMap(([, value]) => value.split(/[,;|]/).map((part) => part.trim()).filter(Boolean)));
  } catch {
    return new Set();
  }
}

function samePagePath(left: string, right: string): boolean {
  try {
    const a = new URL(left);
    const b = new URL(right);
    const normalizePath = (path: string) => path.replace(/\/+$/, "").toLowerCase();
    return a.hostname === b.hostname && normalizePath(a.pathname) === normalizePath(b.pathname);
  } catch {
    return false;
  }
}

function isBrandRootPage(url: string): boolean {
  try {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    const localePrefix = getLocalePrefix(url);
    const localeSegmentCount = localePrefix ? localePrefix.split("/").length : 0;
    return segments.length === localeSegmentCount;
  } catch {
    return false;
  }
}

async function fetchSignalsSafe(
  url: string,
  signal?: AbortSignal,
): Promise<{ signals: PageSignals | null; reason: string | null }> {
  const controller = new AbortController();
  const abortParent = () => controller.abort();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    if (signal?.aborted) throw new Error("Brand discovery was cancelled.");
    signal?.addEventListener("abort", abortParent, { once: true });
    const signals = await Promise.race([
      fetchPageSignals(url, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`Timed out after ${COLLECTION_TIMEOUT_MS}ms.`));
        }, COLLECTION_TIMEOUT_MS);
      }),
    ]);
    return { signals, reason: null };
  } catch (error) {
    if (signal?.aborted) throw new Error("Brand discovery was cancelled.");
    return { signals: null, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener("abort", abortParent);
  }
}

async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let next = 0;
  async function runner() {
    for (;;) {
      if (signal?.aborted) return;
      const i = next++;
      if (i >= items.length) return;
      await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runner()));
  if (signal?.aborted) throw new Error("Brand discovery was cancelled.");
}

/**
 * Multi-level brand catalogue crawler.
 *
 * Strategy (in order):
 *   1. Sitemap.xml - most comprehensive when available; skips JS-rendering issues entirely
 *   2. Homepage HTML → navigation/category links → bounded listing/pagination crawl
 *      Supports custom taxonomies and multilingual product URL structures
 *   3. Tavily site-search fallback for JS-heavy single-page-app catalogues
 *
 * Returns deduplicated product URLs ready for ingestion, plus crawl stats for
 * accurate reporting ("via sitemap", "crawled N collection pages", etc.).
 */
export async function crawlBrandCatalogue(
  baseUrl: string,
  homepageSignals: PageSignals | null,
  onProgress?: (msg: string) => void,
  opts?: {
    maxProducts?: number;
    maxCollections?: number;
    onDiagnostic?: (diagnostic: BrandImportDiagnostic) => void;
    renderedListingFetcher?: RenderedListingProvider;
    signal?: AbortSignal;
  },
): Promise<BrandCrawlResult> {
  const maxProducts = opts?.maxProducts ?? 60;
  const maxCollections = opts?.maxCollections ?? 15;
  const host = hostOf(baseUrl);
  let preferredLocale = getLocalePrefix(baseUrl);
  let enforceLocale = preferredLocale !== null;

  const seen = new Set<string>();
  const productUrls: string[] = [];
  const primaryUrlByIdentity = new Map<string, string>();
  const urlVariantsByIdentity = new Map<string, Set<string>>();
  let categoryHintsByProduct: ProductCategoryHintsByProduct = {};
  const listingPageUrls = new Set<string>();
  const collectionLabels = new Map<string, string>();
  const navigationCategoryLabels = new Map<string, { label: string; hint: ProductCategoryHint }>();
  const categoryContexts = new Map<string, { categoryUrl: string; hint: ProductCategoryHint }>();
  const categoryPageRecords = new Map<string, {
    hints: ProductCategoryHint[];
    productUrls: string[];
    pagination: number;
    unlinkedLoadMore: boolean;
  }>();
  // URLs confirmed live by appearing in an actual category page listing.
  // These are always reachable, unlike some sitemap entries that point to
  // discontinued/renamed product pages that now 404. Confirmed URLs are
  // moved to the front of productUrls so ingestion tries them first.
  const confirmedByNav = new Set<string>();
  let sitemapUsed = false;
  let collectionsCrawled = 0;
  let tavilyFallback = false;
  let truncated = false;
  const truncationReasons = new Set<string>();
  const markTruncated = (reason: string): void => {
    truncated = true;
    truncationReasons.add(reason);
  };
  let duplicateProductUrls = 0;
  let categoryFallbackSearches = 0;
  const categoryPages = new Map<string, {
    hint: ProductCategoryHint;
    directProductUrls: Set<string>;
    sitemapProductUrls: Set<string>;
    fallbackProductUrls: Set<string>;
    fallbackResults: number;
    pagination: number;
    unlinkedLoadMore: boolean;
    displayedProductCount?: number | null;
    renderedProductCount?: number;
    renderedByBrowser?: boolean;
    verificationMethod?: BrandCrawlCategoryCoverage["verificationMethod"];
    truncated?: boolean;
    renderFailure?: string;
  }>();
  const subtypeCoverage = new Map<string, {
    hint: ProductCategoryHint;
    sourceCategoryNames: Set<string>;
    sourceUrls: Set<string>;
    productUrls: Set<string>;
    fallbackResults: number;
  }>();
  const renderedSubtypeCoverage = new Map<string, {
    hint: ProductCategoryHint;
    sourceCategoryNames: Set<string>;
    sourceSubtypeNames: Set<string>;
    sourceUrls: Set<string>;
    productUrls: Set<string>;
    displayedProductCount: number | null;
    verifiedByPage: boolean;
  }>();
  const renderedFilterCoverage = new Map<string, {
    hint: ProductCategoryHint;
    label: string;
    attribute: string;
    value: string;
    sourceUrls: Set<string>;
    productUrls: Map<string, string>;
    verified: boolean;
    displayedProductCount: number | null;
  }>();
  let renderedPagesCrawled = 0;
  let renderedProductsDiscovered = 0;
  let browserRenderFailures = 0;
  const onDiagnostic = opts?.onDiagnostic;
  onDiagnostic?.({ stage: "crawl_started", outcome: "started", url: baseUrl });

  function matchesPreferredLocale(url: string): boolean {
    if (!enforceLocale) return true;
    const locale = getLocalePrefix(url);
    return locale === preferredLocale || (preferredLocale !== null && locale === null);
  }

  function addUrl(url: string): boolean {
    const normalized = normalizeCatalogueUrl(url);
    if (!normalized) return false;
    if (!matchesPreferredLocale(normalized)) return false;
    const identity = productIdentityUrl(normalized);
    const variants = urlVariantsByIdentity.get(identity) ?? new Set<string>();
    if (variants.has(normalized)) return false;
    if (seen.has(identity)) {
      variants.add(normalized);
      urlVariantsByIdentity.set(identity, variants);
      duplicateProductUrls++;
      return false;
    }
    if (productUrls.length >= maxProducts) {
      markTruncated(`Product URL cap reached (${maxProducts}).`);
      return false;
    }
    variants.add(normalized);
    urlVariantsByIdentity.set(identity, variants);
    seen.add(identity);
    primaryUrlByIdentity.set(identity, normalized);
    productUrls.push(normalized);
    return true;
  }

  function recordCategoryHint(url: string, hint: ReturnType<typeof categoryFromCollectionPage>) {
    if (!hint) return;
    const normalized = normalizeCatalogueUrl(url);
    if (!normalized) return;
    const primaryUrl = primaryUrlByIdentity.get(productIdentityUrl(normalized));
    if (!primaryUrl) return;
    categoryHintsByProduct = mergeProductCategoryHints(categoryHintsByProduct, {
      [primaryUrl]: [hint],
    });
  }

  function replaceCategoryHint(
    url: string,
    replacedSlug: string,
    hint: ProductCategoryHint,
  ): void {
    const normalized = normalizeCatalogueUrl(url);
    if (!normalized) return;
    const primaryUrl = primaryUrlByIdentity.get(productIdentityUrl(normalized));
    if (!primaryUrl) return;
    const remaining = (categoryHintsByProduct[primaryUrl] ?? [])
      .filter((existing) => existing.slug !== replacedSlug);
    const next = { ...categoryHintsByProduct };
    if (remaining.length > 0) next[primaryUrl] = remaining;
    else delete next[primaryUrl];
    categoryHintsByProduct = mergeProductCategoryHints(next, {
      [primaryUrl]: [hint],
    });
  }

  function productsMatchedToCollection(collectionUrl: string): number {
    const filter = categoryFilterIdentity(collectionUrl);
    let matched = 0;
    for (const variants of urlVariantsByIdentity.values()) {
      const hasMatch = [...variants].some((variant) => {
        if (filter) return categoryFilterIdentity(variant) === filter;
        return collectionAncestorsFromProductUrl(variant).some((ancestor) =>
          samePagePath(ancestor, collectionUrl),
        );
      });
      if (hasMatch) matched++;
    }
    return matched;
  }

  function registerNavigationCategoryLinks(signals: PageSignals): void {
    const normalizeLabel = (value: string) => value.toLowerCase().replace(/[^a-z0-9]+/g, "");
    const siteName = normalizeLabel(signals.title?.split(/[|–—]/)[0]?.trim() ?? "");
    const hostName = normalizeLabel(hostOf(signals.finalUrl).split(".")[0] ?? "");
    const collectionLinks = new Set([
      ...discoverCollectionLinks(signals, maxCollections),
      ...discoverPotentialCollectionLinks(signals, maxCollections),
    ]);
    for (const link of signals.links) {
      const linkName = normalizeLabel(link.text);
      if (
        !link.isNavigation ||
        !collectionLinks.has(link.href) ||
        isProductPageUrl(link.href) ||
        !linkName ||
        isGenericCollectionNavigationLabel(link.text) ||
        linkName === siteName ||
        linkName === hostName
      ) continue;
      const normalized = normalizeCatalogueUrl(link.href);
      if (!normalized || !link.text.trim()) continue;
      const hint = categoryFromCollectionPage({
        finalUrl: normalized,
        html: "",
        title: null,
        metaDescription: null,
        jsonLd: [],
      }, link.text);
      if (
        !hint ||
        isGenericCollectionNavigationLabel(hint.name) ||
        normalizeLabel(hint.name) === siteName ||
        normalizeLabel(hint.name) === hostName
      ) continue;
      navigationCategoryLabels.set(normalized, { label: link.text, hint });
      collectionLabels.set(normalized, link.text);
    }
  }

  // ── 1. Sitemap ─────────────────────────────────────────────────────────────
  onProgress?.(`Checking ${host} sitemap…`);
  let sitemapFailure: string | null = null;
  const sitemapResult = await discoverFromSitemap(
    baseUrl,
    maxProducts,
    maxCollections,
    homepageSignals?.finalUrl ?? baseUrl,
    (url, outcome, reason) => {
      if (outcome !== "readable") {
        onDiagnostic?.({ stage: "sitemap_fetch", outcome, url, reason });
      }
    },
  ).catch((error: unknown) => {
    sitemapFailure = error instanceof Error ? error.message : String(error);
    return {
      productUrls: [] as string[],
      collectionUrls: [] as string[],
      truncated: false,
    };
  });
  onDiagnostic?.({
    stage: "sitemap_discovery",
    outcome: sitemapResult.productUrls.length > 0 || sitemapResult.collectionUrls.length > 0
      ? "found"
      : sitemapFailure ? "failed" : "empty",
    url: baseUrl,
    counts: {
      products: sitemapResult.productUrls.length,
      collections: sitemapResult.collectionUrls.length,
      truncated: sitemapResult.truncated,
    },
    urls: sitemapResult.productUrls.slice(0, 500),
    reason: sitemapResult.productUrls.length === 0 && sitemapResult.collectionUrls.length === 0
      ? sitemapFailure ?? "No accessible sitemap contained product or collection URLs."
      : undefined,
  });

  if (!enforceLocale) {
    const homepageLocale = getLocalePrefix(homepageSignals?.finalUrl ?? "");
    if (homepageLocale) {
      preferredLocale = homepageLocale;
      enforceLocale = true;
    }
  }
  if (!enforceLocale && sitemapResult.productUrls.length > 0) {
    preferredLocale = getLocalePrefix(sitemapResult.productUrls[0]);
    enforceLocale = true;
  }
  if (!enforceLocale) {
    const catalogueLinks = [
      ...(homepageSignals ? discoverCollectionLinks(homepageSignals, maxCollections) : []),
      ...sitemapResult.collectionUrls,
    ];
    if (catalogueLinks.some((url) => getLocalePrefix(url) === null)) {
      enforceLocale = true;
    } else {
      const localeCounts = new Map<string, number>();
      for (const url of catalogueLinks) {
        const locale = getLocalePrefix(url);
        if (locale) localeCounts.set(locale, (localeCounts.get(locale) ?? 0) + 1);
      }
      const dominantLocale = [...localeCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (dominantLocale) {
        preferredLocale = dominantLocale;
        enforceLocale = true;
      }
    }
  }
  for (const u of sitemapResult.productUrls) addUrl(u);
  if (sitemapResult.truncated) {
    markTruncated("Sitemap discovery reached its configured product or collection limit.");
  }

  if (productUrls.length > 0) {
    sitemapUsed = true;
    onProgress?.(`Found ${productUrls.length} product URL(s) via sitemap.`);
  }

  // ── 2. HTML crawl: homepage → collection pages → products ──────────────────
  // Always run this even when sitemap found products - collection pages only
  // list live products, so a URL found here is confirmed reachable. We track
  // those as confirmedByNav and sort them to the front before ingestion so
  // dead/stale sitemap entries (which 404) don't eat the per-run ingest cap.
  {
    // Seed collection candidates from homepage HTML + sitemap collection URLs
    const collectionCandidates = new Set<string>();

    if (homepageSignals) {
      registerNavigationCategoryLinks(homepageSignals);
      const homepageProducts = discoverProductLinks(homepageSignals, maxProducts + 1);
      const homepageCategory = !isBrandRootPage(homepageSignals.finalUrl) &&
        isProductCatalogueIndexUrl(homepageSignals.finalUrl)
        ? categoryFromCollectionPage(homepageSignals)
        : null;
      for (const u of homepageProducts) {
        addUrl(u);
        recordCategoryHint(u, homepageCategory);
      }
      const homepageCollections = discoverCollectionLinks(homepageSignals, maxCollections);
      for (const u of homepageCollections) {
        if (matchesPreferredLocale(u)) {
          collectionCandidates.add(u);
          const label = homepageSignals.links.find((link) => link.href === u)?.text;
          if (label) collectionLabels.set(u, label);
        }
      }
      for (const u of discoverPotentialCollectionLinks(homepageSignals, maxCollections)) {
        if (collectionCandidates.size >= maxCollections) break;
        if (matchesPreferredLocale(u)) {
          collectionCandidates.add(u);
          const label = homepageSignals.links.find((link) => link.href === u)?.text;
          if (label) collectionLabels.set(u, label);
        }
      }
      if (isProductListingPage(homepageSignals) && matchesPreferredLocale(homepageSignals.finalUrl)) {
        collectionCandidates.add(homepageSignals.finalUrl);
      }
    }

    const homepageCandidateUrls = [...collectionCandidates];
    const sitemapQueue = sitemapResult.collectionUrls.filter((url) =>
      matchesPreferredLocale(url) && !collectionCandidates.has(url),
    );
    if (homepageCandidateUrls.length + sitemapQueue.length > maxCollections) {
      markTruncated(`Catalogue page cap reached (${maxCollections}); remaining sitemap or navigation pages were not crawled.`);
    }
    const queue = homepageCandidateUrls.slice(0, maxCollections);
    if (homepageCandidateUrls.length > maxCollections) {
      markTruncated(`Homepage navigation exposed more than ${maxCollections} catalogue pages.`);
    }
    const queued = new Set(queue);
    const visited = new Set<string>();
    if (queue.length > 0) {
      onProgress?.(`Crawling up to ${Math.min(maxCollections, queue.length)} catalogue page(s) on ${host}…`);
    }

    let nextSitemapIndex = 0;
    const collectionDeadline = Date.now() + COLLECTION_BUDGET_MS;
    while ((queue.length > 0 || nextSitemapIndex < sitemapQueue.length) && collectionsCrawled < maxCollections) {
      if (productUrls.length >= ENOUGH_STATIC_PRODUCTS && Date.now() > collectionDeadline) break;
      if (queue.length === 0) {
        while (
          queue.length < COLLECTION_CONCURRENCY &&
          nextSitemapIndex < sitemapQueue.length &&
          collectionsCrawled + queue.length < maxCollections
        ) {
          const sitemapUrl = sitemapQueue[nextSitemapIndex++];
          if (queued.has(sitemapUrl) || visited.has(sitemapUrl)) continue;
          queued.add(sitemapUrl);
          queue.push(sitemapUrl);
        }
      }
      if (queue.length === 0) break;
      const batch = queue.splice(0, Math.min(COLLECTION_CONCURRENCY, maxCollections - collectionsCrawled));
      await runPool(batch, COLLECTION_CONCURRENCY, async (collUrl) => {
        if (visited.has(collUrl)) return;
        visited.add(collUrl);
        const fetched = await fetchSignalsSafe(collUrl, opts?.signal);
        const signals = fetched.signals;
        if (!signals) {
          onDiagnostic?.({
            stage: "collection_fetch",
            outcome: "failed",
            url: collUrl,
            reason: fetched.reason ?? "Could not read the page.",
          });
          return;
        }
        collectionsCrawled++;
        registerNavigationCategoryLinks(signals);
        const isListingPage = isProductListingPage(signals);
        if (isListingPage) listingPageUrls.add(collUrl);

        const normalizedCollectionUrl = normalizeCatalogueUrl(collUrl) ?? collUrl;
        const navigationCategory = navigationCategoryLabels.get(normalizedCollectionUrl);
        const inheritedCategory = categoryContexts.get(normalizedCollectionUrl);
        const rawPageCategory = !isBrandRootPage(collUrl) && (isListingPage || isProductCatalogueIndexUrl(collUrl))
          ? categoryFromCollectionPage(
              signals,
              navigationCategory?.label ??
                collectionLabels.get(normalizedCollectionUrl) ??
                signals.links.find((link) => link.href === signals.finalUrl)?.text,
            )
          : null;
        const pageProducts = discoverProductLinks(signals, maxProducts + 1);
        const recognizedPageType = rawPageCategory &&
          categoryHintsFromEvidence(rawPageCategory.name).some((hint) => hint.slug === rawPageCategory.slug);
        const candidatePageCategory =
          navigationCategory ||
          inheritedCategory ||
          pageProducts.length > 0 ||
          recognizedPageType
            ? rawPageCategory
            : null;
        const trustedCategoryHint = navigationCategory?.hint ?? inheritedCategory?.hint ?? null;
        const trustedCategoryUrl = navigationCategory ? normalizedCollectionUrl : inheritedCategory?.categoryUrl ?? null;
        const pageCategory = trustedCategoryHint ?? candidatePageCategory;
        const beforeProducts = productUrls.length;
        let added = 0;
        for (const u of pageProducts) {
          confirmedByNav.add(u);
          if (addUrl(u)) added++;
        }
        if (pageCategory || isListingPage || isProductCatalogueIndexUrl(collUrl)) {
          const hints = [trustedCategoryHint, candidatePageCategory]
            .filter((hint): hint is ProductCategoryHint => Boolean(hint))
            .filter((hint, index, all) => all.findIndex((other) => other.slug === hint.slug) === index);
          categoryPageRecords.set(normalizedCollectionUrl, {
            hints,
            productUrls: pageProducts,
            pagination: 0,
            unlinkedLoadMore: false,
          });
        }

        const paginationLinks = discoverPaginationLinks(signals, Math.min(20, maxCollections));
        const unlinkedLoadMore = hasUnlinkedLoadMoreControl(signals) && paginationLinks.length === 0;
        const record = categoryPageRecords.get(normalizedCollectionUrl);
        if (record) {
          record.pagination = paginationLinks.length;
          record.unlinkedLoadMore = unlinkedLoadMore;
        }
        if (unlinkedLoadMore) {
          markTruncated(`Unlinked load-more control on ${collUrl} has no discoverable continuation URL.`);
        }
        for (const nextPage of paginationLinks) {
          if (matchesPreferredLocale(nextPage) && !queued.has(nextPage) && !visited.has(nextPage)) {
            queued.add(nextPage);
            queue.unshift(nextPage);
            if (trustedCategoryUrl && trustedCategoryHint) {
              const normalizedNextPage = normalizeCatalogueUrl(nextPage);
              if (normalizedNextPage) {
                categoryContexts.set(normalizedNextPage, {
                  categoryUrl: trustedCategoryUrl,
                  hint: trustedCategoryHint,
                });
              }
            }
          }
        }

        // Listings can contain both products and links to nested categories.
        // Follow those category links too, but keep the crawl bounded.
        const subCollections = [
          ...discoverCollectionLinks(signals, 10),
          ...discoverPotentialCollectionLinks(signals, 10),
        ];
        for (const sub of subCollections) {
          if (matchesPreferredLocale(sub) && !queued.has(sub) && !visited.has(sub)) {
            queued.add(sub);
            queue.push(sub);
            const normalizedSub = normalizeCatalogueUrl(sub);
            const label = signals.links.find((link) => link.href === sub)?.text;
            if (normalizedSub && label) collectionLabels.set(normalizedSub, label);
            const inheritedHint = trustedCategoryHint ?? candidatePageCategory;
            const inheritedUrl = trustedCategoryUrl ?? (candidatePageCategory ? normalizedCollectionUrl : null);
            if (normalizedSub && inheritedHint && inheritedUrl && !categoryContexts.has(normalizedSub)) {
              categoryContexts.set(normalizedSub, {
                categoryUrl: inheritedUrl,
                hint: inheritedHint,
              });
            }
          }
        }
        onDiagnostic?.({
          stage: "collection_discovery",
          outcome: "processed",
          url: collUrl,
          categoryName: trustedCategoryHint?.name,
          sourceCategoryName: candidatePageCategory?.name,
          counts: {
            candidates: pageProducts.length,
            newlyDiscovered: productUrls.length - beforeProducts,
            matchedProducts: pageProducts.length,
            sitemapFilterMatches: productsMatchedToCollection(collUrl),
            navigationCategory: Boolean(navigationCategory),
            pagination: paginationLinks.length,
            nestedCollections: subCollections.length,
            unlinkedLoadMore,
          },
          reason: unlinkedLoadMore
            ? "The page exposes a load-more control without a public next-page URL; further items were not fetched."
            : undefined,
          urls: pageProducts.slice(0, 500),
        });

        if (added > 0) {
          let pathname = "catalogue listing";
          try { pathname = new URL(collUrl).pathname; } catch { /* keep generic label */ }
          onProgress?.(`+${added} products from ${pathname}`);
        }
      }, opts?.signal);
    }
    if (queue.length > 0 || nextSitemapIndex < sitemapQueue.length) {
      markTruncated(`Catalogue crawl stopped early (page or time limit); ${collectionsCrawled} page(s) were read.`);
    }

    if (listingPageUrls.size > 0) {
      productUrls.splice(0, productUrls.length, ...productUrls.filter((url) => !listingPageUrls.has(url)));
      for (const url of listingPageUrls) {
        onDiagnostic?.({
          stage: "listing_page_classification",
          outcome: "collection",
          url,
        });
      }
    }

    // Promote nav-confirmed URLs to the front so ingestion tries live pages first.
    // Sitemap-only URLs (which may 404) go after the confirmed batch.
    if (confirmedByNav.size > 0) {
      const confirmed = productUrls.filter((u) => confirmedByNav.has(u));
      const unconfirmed = productUrls.filter((u) => !confirmedByNav.has(u));
      productUrls.splice(0, productUrls.length, ...confirmed, ...unconfirmed);
    }

    // The user asked for a language (e.g. /en/): when that edition is well
    // covered, leave out the default-language copies of the same catalogue.
    if (getLocalePrefix(baseUrl)) {
      const localized = productUrls.filter((url) => getLocalePrefix(url) === preferredLocale);
      if (localized.length >= ENOUGH_STATIC_PRODUCTS) productUrls.splice(0, productUrls.length, ...localized);
    }

    for (const [categoryUrl, { hint }] of navigationCategoryLabels) {
      categoryPages.set(categoryUrl, {
        hint,
        directProductUrls: new Set<string>(),
        sitemapProductUrls: new Set<string>(),
        fallbackProductUrls: new Set<string>(),
        fallbackResults: 0,
        pagination: 0,
        unlinkedLoadMore: false,
      });
    }

    for (const [pageUrl, record] of categoryPageRecords) {
      const ownNavigationCategory = navigationCategoryLabels.get(pageUrl);
      const inheritedCategory = categoryContexts.get(pageUrl);
      const hints = [
        ownNavigationCategory?.hint,
        inheritedCategory?.hint,
        ...record.hints,
      ].filter((hint): hint is ProductCategoryHint => Boolean(hint))
        .filter((hint, index, all) => all.findIndex((other) => other.slug === hint.slug) === index);
      for (const hint of hints) {
        const categoryUrl =
          (ownNavigationCategory?.hint.slug === hint.slug ? pageUrl : undefined) ??
          (inheritedCategory?.hint.slug === hint.slug ? inheritedCategory.categoryUrl : undefined) ??
          pageUrl;
        let category = categoryPages.get(categoryUrl);
        if (!category) {
          category = {
            hint,
            directProductUrls: new Set<string>(),
            sitemapProductUrls: new Set<string>(),
            fallbackProductUrls: new Set<string>(),
            fallbackResults: 0,
            pagination: 0,
            unlinkedLoadMore: false,
          };
          categoryPages.set(categoryUrl, category);
        }
        for (const productUrl of record.productUrls) {
          category.directProductUrls.add(productUrl);
          recordCategoryHint(productUrl, hint);
        }
        category.pagination += record.pagination;
        category.unlinkedLoadMore = category.unlinkedLoadMore || record.unlinkedLoadMore;

        const filter = categoryFilterIdentity(categoryUrl);
        if (!filter) continue;
        for (const [identity, variants] of urlVariantsByIdentity) {
          if (![...variants].some((variant) => categoryFilterIdentity(variant) === filter)) continue;
          const productUrl = primaryUrlByIdentity.get(identity);
          if (!productUrl) continue;
          category.sitemapProductUrls.add(productUrl);
          recordCategoryHint(productUrl, hint);
        }
      }
    }
  }

  // ── 3. Render incomplete catalogue listings in a real browser ─────────────
  const renderedListingFetcher = opts?.renderedListingFetcher;
  if (renderedListingFetcher) {
    type RenderJob = { url: string; categoryUrl: string | null; hint: ProductCategoryHint | null };
    const renderJobs: RenderJob[] = [];
    const queuedRenderUrls = new Set<string>();
    const renderedProductUrls = new Set<string>();
    const renderedResultByUrl = new Map<string, RenderedListingPage>();
    const maxRenderedPages = Math.min(maxCollections, 40);

    const queueRender = (job: RenderJob) => {
      const normalizedUrl = normalizeCatalogueUrl(job.url);
      if (!normalizedUrl || queuedRenderUrls.has(normalizedUrl)) return;
      // Skip translated copies of the catalogue.
      if (!matchesPreferredLocale(normalizedUrl)) return;
      queuedRenderUrls.add(normalizedUrl);
      renderJobs.push({ ...job, url: normalizedUrl });
    };

    const applyRenderedListing = (listing: RenderedListingPage, job: RenderJob): void => {
      const ownerUrl = job.categoryUrl ?? normalizeCatalogueUrl(listing.url) ?? listing.url;
      const category = job.categoryUrl
        ? categoryPages.get(job.categoryUrl)
        : categoryPages.get(ownerUrl);
      const pageHint = category?.hint ??
        job.hint ??
        (!isBrandRootPage(listing.url) ? categoryFromCollectionPage(listing.signals) : null);

      if (listing.error || (listing.httpStatus !== null && listing.httpStatus >= 400)) {
        const reason = listing.error ?? `Rendered page returned HTTP ${listing.httpStatus}.`;
        markTruncated(`Rendered catalogue page failed: ${job.url} (${reason})`);
        if (category) {
          category.renderFailure = reason;
          category.truncated = true;
        }
        onDiagnostic?.({
          stage: "browser_render",
          outcome: "failed",
          url: listing.url || job.url,
          categoryName: pageHint?.name,
          reason,
          counts: { products: 0, categoryFilters: listing.categoryFilters.length },
        });
        return;
      }

      renderedPagesCrawled++;
      const mainProducts = listing.products.slice(0, maxProducts);
      const pageProductUrls = new Set(mainProducts.map((product) => product.url));
      for (const url of pageProductUrls) renderedProductUrls.add(productIdentityUrl(url));
      renderedProductsDiscovered = renderedProductUrls.size;
      if (category) {
        category.renderedByBrowser = true;
        category.renderedProductCount = pageProductUrls.size;
        category.displayedProductCount = listing.displayedProductCount;
      }

      const specificSubtypeProducts = new Set<string>();
      const subtypeProductsWithReplacedPageHint = new Set<string>();
      for (const subtype of listing.subtypeListings) {
        const hint = categoryHintFromExplicitLabel(subtype.label, pageHint?.slug);
        if (!hint) {
          onDiagnostic?.({
            stage: "browser_subtype",
            outcome: "ignored",
            url: listing.url,
            categoryName: subtype.label,
            sourceCategoryName: pageHint?.name,
            reason: "The explicit filter label did not provide a distinct product-category hint.",
          });
          continue;
        }
        let coverage = renderedSubtypeCoverage.get(hint.slug);
        if (!coverage) {
          coverage = {
            hint,
            sourceCategoryNames: new Set<string>(),
            sourceSubtypeNames: new Set<string>(),
            sourceUrls: new Set<string>(),
            productUrls: new Set<string>(),
            displayedProductCount: subtype.displayedProductCount,
            verifiedByPage: false,
          };
          renderedSubtypeCoverage.set(hint.slug, coverage);
        }
        if (pageHint) coverage.sourceCategoryNames.add(pageHint.name);
        coverage.sourceSubtypeNames.add(subtype.label);
        coverage.sourceUrls.add(listing.url);
        if (subtype.displayedProductCount !== null) {
          coverage.displayedProductCount = subtype.displayedProductCount;
        }
        coverage.verifiedByPage = coverage.verifiedByPage || subtype.verified;

        if (subtype.filterAttribute && subtype.filterValue) {
          const filterKey = `${subtype.filterAttribute}:${subtype.filterValue}`;
          let filterCoverage = renderedFilterCoverage.get(filterKey);
          if (!filterCoverage) {
            filterCoverage = {
              hint,
              label: subtype.label,
              attribute: subtype.filterAttribute,
              value: subtype.filterValue,
              sourceUrls: new Set<string>(),
              productUrls: new Map<string, string>(),
              verified: false,
              displayedProductCount: subtype.displayedProductCount,
            };
            renderedFilterCoverage.set(filterKey, filterCoverage);
          }
          filterCoverage.sourceUrls.add(listing.url);
          filterCoverage.verified = filterCoverage.verified || subtype.verified;
          if (subtype.displayedProductCount !== null) {
            filterCoverage.displayedProductCount = subtype.displayedProductCount;
          }
          if (subtype.verified) {
            for (const product of subtype.products) {
              filterCoverage.productUrls.set(productIdentityUrl(product.url), product.url);
            }
          }
        }

        for (const product of subtype.verified ? subtype.products : []) {
          specificSubtypeProducts.add(product.url);
          coverage.productUrls.add(product.url);
          addUrl(product.url);
          category?.directProductUrls.add(product.url);
          renderedProductUrls.add(productIdentityUrl(product.url));
          renderedProductsDiscovered = renderedProductUrls.size;
          if (pageHint && !subtypeProductsWithReplacedPageHint.has(product.url)) {
            replaceCategoryHint(product.url, pageHint.slug, hint);
            subtypeProductsWithReplacedPageHint.add(product.url);
          } else {
            recordCategoryHint(product.url, hint);
          }
          for (const cardLabel of product.categoryLabels) {
            const cardHint = categoryHintFromExplicitLabel(cardLabel);
            if (cardHint) recordCategoryHint(product.url, cardHint);
          }
        }

        onDiagnostic?.({
          stage: "browser_subtype",
          outcome: subtype.failure ? "failed" : subtype.verified ? "verified" : "unverified",
          url: listing.url,
          categoryName: hint.name,
          sourceCategoryName: pageHint?.name,
          sourceSubtypeName: subtype.label,
          categoryEvidence: subtype.evidence,
          categoryRouteHint: subtype.filterValue,
          reason: subtype.failure,
          counts: {
            ...(subtype.displayedProductCount !== null
              ? {
                displayedProducts: subtype.displayedProductCount,
                countMatches: subtype.displayedProductCount === subtype.products.length,
              }
              : {}),
            renderedProducts: subtype.products.length,
            attributedProducts: subtype.verified ? subtype.products.length : 0,
            verifiedByPage: subtype.verified,
          },
          urls: subtype.products.map((product) => product.url),
          products: subtype.products.slice(0, 200).map((product) => ({
            url: product.url,
            title: product.title,
            imageUrl: product.imageUrl,
            categoryLabels: product.categoryLabels,
          })),
        });
        if (!subtype.verified || subtype.failure || (subtype.displayedProductCount !== null &&
          subtype.displayedProductCount > subtype.products.length)) {
          markTruncated(`Subtype filter "${subtype.label}" on ${listing.url} was not completely verified.`);
          if (category) category.truncated = true;
        }
      }

      for (const product of mainProducts) {
        addUrl(product.url);
        const cardHints = product.categoryLabels
          .map((label) => categoryHintFromExplicitLabel(label))
          .filter((hint): hint is ProductCategoryHint => Boolean(hint));
        if (cardHints.length > 0) {
          for (const hint of cardHints) {
            if (pageHint && hint.slug !== pageHint.slug) replaceCategoryHint(product.url, pageHint.slug, hint);
            else recordCategoryHint(product.url, hint);
          }
        } else if (pageHint && !specificSubtypeProducts.has(product.url)) {
          recordCategoryHint(product.url, pageHint);
        }
        category?.directProductUrls.add(product.url);
      }

      if (pageHint && !categoryPages.has(ownerUrl) && !isBrandRootPage(listing.url)) {
        categoryPages.set(ownerUrl, {
          hint: pageHint,
          directProductUrls: new Set(pageProductUrls),
          sitemapProductUrls: new Set<string>(),
          fallbackProductUrls: new Set<string>(),
          fallbackResults: 0,
          pagination: 0,
          unlinkedLoadMore: listing.unlinkedLoadMore,
          displayedProductCount: listing.displayedProductCount,
          renderedProductCount: pageProductUrls.size,
          renderedByBrowser: true,
        });
        categoryPageRecords.set(ownerUrl, {
          hints: [pageHint],
          productUrls: [...pageProductUrls],
          pagination: listing.paginationUrls.length,
          unlinkedLoadMore: listing.unlinkedLoadMore,
        });
      }

      onDiagnostic?.({
        stage: "browser_render",
        outcome: pageProductUrls.size > 0 || listing.displayedProductCount === 0 ? "rendered" : "empty",
        url: listing.url,
        pageTitle: listing.title,
        textSnippet: listing.signals.mainTextSnippet?.slice(0, 400) ??
          listing.signals.textSnippet.slice(0, 400),
        categoryName: pageHint?.name,
        sourceCategoryName: pageHint?.name,
        reason: pageProductUrls.size === 0 && listing.displayedProductCount !== 0
          ? `The rendered page contained no individual product-card links.${
            listing.title ? ` Page title: "${listing.title}".` : ""
          }`
          : undefined,
        counts: {
          ...(listing.displayedProductCount !== null
            ? {
              displayedProducts: listing.displayedProductCount,
              countMatches: listing.displayedProductCount === pageProductUrls.size,
            }
            : {}),
          renderedProducts: pageProductUrls.size,
          categoryFilters: listing.categoryFilters.filter((filter) =>
            categoryHintFromExplicitLabel(filter.label, pageHint?.slug),
          ).length,
          filterControls: listing.categoryFilters.length,
          subtypeFiltersVerified: listing.subtypeListings.filter((item) =>
            item.verified && categoryHintFromExplicitLabel(item.label, pageHint?.slug),
          ).length,
          cookieOverlayDetected: listing.cookieOverlayDetected,
          cookieOverlayDismissed: listing.cookieOverlayDismissed,
          paginationLinks: listing.paginationUrls.length,
          unlinkedLoadMore: listing.unlinkedLoadMore,
        },
        urls: [...pageProductUrls].slice(0, 1000),
        products: mainProducts.slice(0, 200).map((product) => ({
          url: product.url,
          title: product.title,
          imageUrl: product.imageUrl,
          categoryLabels: product.categoryLabels,
        })),
      });

      if (pageProductUrls.size === 0 && listing.displayedProductCount !== 0 && job.categoryUrl) {
        if (category) category.renderFailure =
          "The browser rendered the category page but found no individual product-card links.";
      }
      if (listing.displayedProductCount !== null && listing.displayedProductCount > pageProductUrls.size) {
        const reason = `Rendered ${pageProductUrls.size} distinct product links but the page reports ${listing.displayedProductCount}.`;
        markTruncated(`${job.url}: ${reason}`);
        if (category) {
          category.renderFailure = reason;
          category.truncated = true;
        }
      }
      if (listing.unlinkedLoadMore) {
        markTruncated(`Unlinked load-more control on ${job.url} has no discoverable continuation URL.`);
        if (category) category.truncated = true;
      }
      for (const nextPageUrl of listing.paginationUrls) {
        if (!matchesPreferredLocale(nextPageUrl)) continue;
        if (job.categoryUrl && category) {
          categoryContexts.set(nextPageUrl, { categoryUrl: job.categoryUrl, hint: category.hint });
          queueRender({ url: nextPageUrl, categoryUrl: job.categoryUrl, hint: category.hint });
        } else {
          queueRender({ url: nextPageUrl, categoryUrl: ownerUrl, hint: pageHint });
        }
      }
    };

    const renderBatch = async (jobs: RenderJob[]): Promise<void> => {
      if (jobs.length === 0) return;
      const available = Math.max(0, maxRenderedPages - renderedPagesCrawled - browserRenderFailures);
      const batch = jobs.splice(0, available);
      if (batch.length < jobs.length + batch.length) {
        markTruncated(`Rendered catalogue page cap reached (${maxRenderedPages}).`);
      }
      if (batch.length === 0) return;

      let rendered: RenderedListingPage[];
      try {
        rendered = await renderedListingFetcher(batch.map((job) => job.url), {
          maxProducts,
          maxSubtypeFilters: 20,
          maxLoadMoreClicks: 8,
          navigationTimeoutMs: COLLECTION_TIMEOUT_MS,
          contentWaitMs: 7000,
          signal: opts?.signal,
          onPageProgress: (progress) => {
            if (progress.stage === "starting") {
              onProgress?.(`Opening catalogue browser for ${progress.total} page(s)…`);
              onDiagnostic?.({
                stage: "browser_render",
                outcome: "starting",
                url: progress.url,
                counts: { pages: progress.total },
              });
              return;
            }
            if (progress.stage === "started") {
              onProgress?.(`Rendering catalogue page ${progress.index} of ${progress.total}…`);
              onDiagnostic?.({
                stage: "browser_render",
                outcome: "started",
                url: progress.url,
                counts: { page: progress.index, pages: progress.total },
              });
              return;
            }
            const outcome = progress.error || (progress.httpStatus !== null && progress.httpStatus !== undefined && progress.httpStatus >= 400)
              ? "failed"
              : "rendered";
            onProgress?.(
              outcome === "failed"
                ? `Could not render catalogue page ${progress.index} of ${progress.total}.`
                : `Rendered catalogue page ${progress.index} of ${progress.total}; found ${progress.productCount ?? 0} product links.`,
            );
            onDiagnostic?.({
              stage: "browser_render",
              outcome,
              url: progress.url,
              counts: {
                page: progress.index,
                pages: progress.total,
                products: progress.productCount ?? 0,
                ...(progress.durationMs !== undefined ? { durationMs: progress.durationMs } : {}),
                ...(progress.httpStatus !== null && progress.httpStatus !== undefined
                  ? { httpStatus: progress.httpStatus }
                  : {}),
              },
              ...(progress.error ? { reason: progress.error } : {}),
            });
          },
        });
        if (opts?.signal?.aborted) throw new Error("Brand discovery was cancelled.");
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        browserRenderFailures += batch.length;
        markTruncated(`Browser rendering failed for a batch of ${batch.length} catalogue page(s).`);
        for (const job of batch) {
          const category = job.categoryUrl ? categoryPages.get(job.categoryUrl) : null;
          if (category) {
            category.renderFailure = reason;
            category.truncated = true;
          }
          onDiagnostic?.({
            stage: "browser_render",
            outcome: "failed",
            url: job.url,
            categoryName: job.hint?.name,
            reason,
          });
        }
        return;
      }

      for (let index = 0; index < batch.length; index++) {
        const result = rendered[index];
        const job = batch[index];
        if (!result) {
          browserRenderFailures++;
          markTruncated(`Browser adapter returned no result for ${job.url}.`);
          const category = job.categoryUrl ? categoryPages.get(job.categoryUrl) : null;
          if (category) {
            category.renderFailure = "The browser adapter returned no result for this page.";
            category.truncated = true;
          }
          onDiagnostic?.({
            stage: "browser_render",
            outcome: "failed",
            url: job.url,
            categoryName: job.hint?.name,
            reason: "The browser adapter returned no result for this page.",
          });
          continue;
        }
        renderedResultByUrl.set(job.url, result);
        const failed = Boolean(result.error) || (result.httpStatus !== null && result.httpStatus >= 400);
        applyRenderedListing(result, job);
        if (failed) browserRenderFailures++;
      }
    };

    const needsRenderedHomepage = categoryPages.size === 0 &&
      navigationCategoryLabels.size === 0 &&
      (!homepageSignals || isBrandRootPage(homepageSignals.finalUrl) || productUrls.length < 3);
    if (needsRenderedHomepage) {
      const rootJob: RenderJob = { url: homepageSignals?.finalUrl ?? baseUrl, categoryUrl: null, hint: null };
      const rootJobs = [rootJob];
      await renderBatch(rootJobs);
      const renderedRoot = renderedResultByUrl.get(rootJob.url);
      if (renderedRoot && !renderedRoot.error && (renderedRoot.httpStatus === null || renderedRoot.httpStatus < 400)) {
        registerNavigationCategoryLinks(renderedRoot.signals);
        const discoveredCollectionUrls = new Set([
          ...discoverCollectionLinks(renderedRoot.signals, maxCollections),
          ...discoverPotentialCollectionLinks(renderedRoot.signals, maxCollections),
        ]);
        if (
          discoveredCollectionUrls.size === 0 &&
          renderedRoot.products.length === 0 &&
          renderedRoot.displayedProductCount !== 0
        ) {
          markTruncated("The rendered homepage exposed no product links or category routes.");
          onDiagnostic?.({
            stage: "browser_category_discovery",
            outcome: "incomplete",
            url: renderedRoot.url,
            reason: "The rendered homepage exposed no product links or category routes.",
          });
        }
        for (const collectionUrl of discoveredCollectionUrls) {
          if (!matchesPreferredLocale(collectionUrl)) continue;
          const normalizedUrl = normalizeCatalogueUrl(collectionUrl);
          if (!normalizedUrl) continue;
          const linkedLabel = renderedRoot.signals.links.find((link) => link.href === collectionUrl)?.text ?? "";
          const navigationCategory = navigationCategoryLabels.get(normalizedUrl);
          const hint = navigationCategory?.hint ?? categoryFromCollectionPage(renderedRoot.signals, linkedLabel);
          if (!hint || isGenericCollectionNavigationLabel(hint.name)) continue;
          collectionLabels.set(normalizedUrl, linkedLabel || hint.name);
          if (!categoryPages.has(normalizedUrl)) {
            categoryPages.set(normalizedUrl, {
              hint,
              directProductUrls: new Set<string>(),
              sitemapProductUrls: new Set<string>(),
              fallbackProductUrls: new Set<string>(),
              fallbackResults: 0,
              pagination: 0,
              unlinkedLoadMore: false,
            });
          }
        }

        const discoveredCategories = [...categoryPages.entries()]
          .filter(([url]) => !categoryPageRecords.has(url))
          .slice(0, maxCollections);
        await runPool(discoveredCategories, COLLECTION_CONCURRENCY, async ([categoryUrl, category]) => {
          const fetched = await fetchSignalsSafe(categoryUrl, opts?.signal);
          if (!fetched.signals) {
            onDiagnostic?.({
              stage: "collection_fetch",
              outcome: "failed",
              url: categoryUrl,
              categoryName: category.hint.name,
              reason: fetched.reason ?? "Could not read the statically discovered page.",
            });
            return;
          }
          const pageProducts = discoverProductLinks(fetched.signals, maxProducts + 1);
          categoryPageRecords.set(categoryUrl, {
            hints: [category.hint],
            productUrls: pageProducts,
            pagination: discoverPaginationLinks(fetched.signals, 20).length,
            unlinkedLoadMore: hasUnlinkedLoadMoreControl(fetched.signals),
          });
          for (const productUrl of pageProducts) {
            category.directProductUrls.add(productUrl);
            confirmedByNav.add(productUrl);
            addUrl(productUrl);
            recordCategoryHint(productUrl, category.hint);
          }
        }, opts?.signal);
      }
    }

    const knownCategoryUrls = new Set(categoryPages.keys());
    for (const [categoryUrl, { hint }] of navigationCategoryLabels) {
      if (!knownCategoryUrls.has(categoryUrl)) {
        categoryPages.set(categoryUrl, {
          hint,
          directProductUrls: new Set<string>(),
          sitemapProductUrls: new Set<string>(),
          fallbackProductUrls: new Set<string>(),
          fallbackResults: 0,
          pagination: 0,
          unlinkedLoadMore: false,
        });
      }
    }

    const categoryEntries = [...categoryPages.entries()].sort(([left], [right]) => {
      const targetUrl = normalizeCatalogueUrl(baseUrl);
      const leftNormalized = normalizeCatalogueUrl(left);
      const rightNormalized = normalizeCatalogueUrl(right);
      if (leftNormalized === targetUrl) return -1;
      if (rightNormalized === targetUrl) return 1;
      if (samePagePath(left, baseUrl) && !samePagePath(right, baseUrl)) return -1;
      if (samePagePath(right, baseUrl) && !samePagePath(left, baseUrl)) return 1;
      return 0;
    });
    for (const [categoryUrl, category] of categoryEntries) {
      if (category.directProductUrls.size === 0) {
        queueRender({ url: categoryUrl, categoryUrl, hint: category.hint });
      }
    }
    if (categoryPages.size === 0 && !needsRenderedHomepage) {
      queueRender({ url: homepageSignals?.finalUrl ?? baseUrl, categoryUrl: null, hint: null });
    }

    const pagesBeforeRender = renderedPagesCrawled + browserRenderFailures;
    if (renderJobs.length > 0 && productUrls.length >= ENOUGH_STATIC_PRODUCTS) {
      markTruncated(`Browser check skipped for ${renderJobs.length} page(s): ${productUrls.length} products were already found.`);
      renderJobs.length = 0;
    }
    while (renderJobs.length > 0 && renderedPagesCrawled + browserRenderFailures < maxRenderedPages) {
      const previousQueueLength = renderJobs.length;
      await renderBatch(renderJobs);
      if (renderJobs.length === previousQueueLength) break;
    }
    if (renderedPagesCrawled + browserRenderFailures === pagesBeforeRender && renderJobs.length > 0) {
      markTruncated("The browser queue retained category pages that could not be rendered.");
    }
    if (
      renderJobs.length > 0 &&
      renderedPagesCrawled + browserRenderFailures >= maxRenderedPages
    ) {
      markTruncated(`Rendered catalogue page cap reached (${maxRenderedPages}) with ${renderJobs.length} page(s) still queued.`);
    }
  }

  for (const [categoryUrl, category] of categoryPages) {
    if (category.directProductUrls.size > 0) continue;
    const routeValues = categoryFilterValues(categoryUrl);
    if (routeValues.size === 0) continue;
    const matchingFilters = [...renderedFilterCoverage.values()].filter((filter) =>
      filter.verified && routeValues.has(filter.value),
    );
    if (matchingFilters.length === 0) continue;

    const uniqueProducts = new Map<string, string>();
    for (const filter of matchingFilters) {
      for (const [identity, url] of filter.productUrls) uniqueProducts.set(identity, url);
    }
    for (const url of uniqueProducts.values()) category.directProductUrls.add(url);
    category.renderedByBrowser = true;
    category.renderedProductCount = uniqueProducts.size;
    category.displayedProductCount = uniqueProducts.size === 0 &&
      matchingFilters.every((filter) => filter.displayedProductCount === 0)
      ? 0
      : null;
    category.verificationMethod = "parent_filter_taxonomy";
    category.renderFailure = undefined;
    category.truncated = false;
    const reason = `Verified from ${matchingFilters.length} rendered parent filter(s) with matching taxonomy IDs.`;
    onDiagnostic?.({
      stage: "browser_category_resolution",
      outcome: "verified",
      url: categoryUrl,
      canonicalUrl: matchingFilters.map((filter) => [...filter.sourceUrls][0]).find(Boolean),
      categoryName: category.hint.name,
      sourceSubtypeName: [...new Set(matchingFilters.map((filter) => filter.label))].join(", "),
      categoryEvidence: "parent_filter_taxonomy",
      categoryRouteHint: [...routeValues].join(","),
      reason,
      counts: {
        parentFilters: matchingFilters.length,
        uniqueProducts: uniqueProducts.size,
        routeValues: routeValues.size,
      },
      urls: [...uniqueProducts.values()],
    });
  }

  // ── 3. Category-specific fallback for empty or JS-rendered listings ───────
  const missingCategoryPages = [...categoryPages.entries()]
    .filter(([, category]) =>
      category.directProductUrls.size === 0 &&
      category.verificationMethod !== "parent_filter_taxonomy",
    )
    .slice(0, CATEGORY_SEARCH_LIMIT);
  const unsearchedCategoryCount =
    [...categoryPages.values()].filter((category) =>
      category.directProductUrls.size === 0 &&
      category.verificationMethod !== "parent_filter_taxonomy",
    ).length -
    missingCategoryPages.length;
  if (unsearchedCategoryCount > 0) {
    markTruncated(`${unsearchedCategoryCount} empty category page(s) exceeded the fallback search limit of ${CATEGORY_SEARCH_LIMIT}.`);
  }
  if (missingCategoryPages.length > 0) {
    tavilyFallback = true;
    categoryFallbackSearches = missingCategoryPages.length;
    markTruncated(`${missingCategoryPages.length} category page(s) have no verified product-card listing; search fallback cannot prove complete coverage.`);
    onProgress?.(`Searching ${missingCategoryPages.length} empty catalogue category page(s) on ${host}…`);
    for (const [, category] of missingCategoryPages) {
      category.truncated = true;
      category.verificationMethod = "search_fallback";
    }
    await runPool(missingCategoryPages, COLLECTION_CONCURRENCY, async ([categoryUrl, category]) => {
      const subtypeHints = categoryHintsFromEvidence(category.hint.name)
        .filter((hint) => hint.slug !== category.hint.slug);
      const searchTargets = [
        { queryName: category.hint.name, typeHint: null as ProductCategoryHint | null },
        ...subtypeHints.map((hint) => ({ queryName: hint.name, typeHint: hint })),
      ];
      for (const target of searchTargets) {
        let subtypeRecord: typeof subtypeCoverage extends Map<string, infer T> ? T | undefined : never;
        if (target.typeHint) {
          subtypeRecord = subtypeCoverage.get(target.typeHint.slug);
          if (!subtypeRecord) {
            subtypeRecord = {
              hint: target.typeHint,
              sourceCategoryNames: new Set<string>(),
              sourceUrls: new Set<string>(),
              productUrls: new Set<string>(),
              fallbackResults: 0,
            };
            subtypeCoverage.set(target.typeHint.slug, subtypeRecord);
          }
          subtypeRecord.sourceCategoryNames.add(category.hint.name);
          subtypeRecord.sourceUrls.add(categoryUrl);
        }
        try {
          const result = await tavilySearch(
            `site:${host} "${target.queryName}" product`,
            { maxResults: 20, includeImages: false, searchDepth: "basic", signal: opts?.signal },
          );
          let added = 0;
          const resultUrls: string[] = [];
          for (const item of result.results) {
            if (!belongsToBrand(item.url, host) || !isProductPageUrl(item.url)) continue;
            resultUrls.push(item.url);
            if (addUrl(item.url)) added++;
            category.fallbackProductUrls.add(normalizeCatalogueUrl(item.url) ?? item.url);
            recordCategoryHint(item.url, category.hint);
            const hasSubtypeEvidence = Boolean(
              target.typeHint &&
              categoryHintsFromEvidence(`${item.title} ${item.content}`)
                .some((hint) => hint.slug === target.typeHint?.slug),
            );
            if (
              target.typeHint && hasSubtypeEvidence
            ) {
              recordCategoryHint(item.url, target.typeHint);
              subtypeRecord?.productUrls.add(normalizeCatalogueUrl(item.url) ?? item.url);
            }
          }
          category.fallbackResults += result.results.length;
          if (subtypeRecord) subtypeRecord.fallbackResults += result.results.length;
          if (result.results.length >= 20) {
            markTruncated(`Search fallback for "${target.queryName}" returned its 20-result cap.`);
          }
          onDiagnostic?.({
            stage: "category_search_fallback",
            outcome: resultUrls.length > 0 ? "found" : "empty",
            url: categoryUrl,
            categoryName: target.typeHint?.name ?? category.hint.name,
            sourceCategoryName: category.hint.name,
            counts: {
              results: result.results.length,
              added,
              productCandidates: resultUrls.length,
              subtypeSearch: Boolean(target.typeHint),
              verifiedByPage: false,
              complete: false,
            },
            urls: resultUrls.slice(0, 100),
          });
        } catch (error) {
          markTruncated(`Search fallback failed for "${target.queryName}".`);
          onDiagnostic?.({
            stage: "category_search_fallback",
            outcome: "failed",
            url: categoryUrl,
            categoryName: target.typeHint?.name ?? category.hint.name,
            sourceCategoryName: category.hint.name,
            reason: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }, opts?.signal);
  }

  // ── 4. Broad fallback when no usable product pages were discovered ────────
  if (productUrls.length < 3) {
    onProgress?.(`No HTML products found - searching ${host} via Tavily…`);
    tavilyFallback = true;
    try {
      // Run category-specific queries in parallel to find individual product
      // detail pages (not just category landing pages). Without site: restriction
      // so search engines' per-page indexing surfaces specific model pages.
      const CATEGORY_TERMS = ["sofa", "armchair", "table", "chair", "bed", "wardrobe", "storage"];
      const categoryResults = await Promise.all(CATEGORY_TERMS.slice(0, 5).map(async (term) => {
        try {
          return await tavilySearch(`site:${host} ${term}`, {
            maxResults: 8,
            includeImages: false,
            searchDepth: "basic",
            signal: opts?.signal,
          });
        } catch (error) {
          onDiagnostic?.({
            stage: "search_fallback",
            outcome: "failed",
            url: baseUrl,
            categoryName: term,
            reason: error instanceof Error ? error.message : String(error),
          });
          return null;
        }
      }));
      for (const batch of categoryResults) {
        if (!batch) continue;
        for (const r of batch.results) {
          // Prefer URLs that look like product detail pages, skip category roots
          if (belongsToBrand(r.url, host) && isProductPageUrl(r.url)) addUrl(r.url);
        }
      }

      // Broad site: search as a catch-all when category queries found nothing
      if (productUrls.length < 3) {
        const broadSearches = await Promise.all(CATEGORY_TERMS.slice(5).map(async (term) => {
          try {
            return await tavilySearch(`site:${host} ${term}`, {
              maxResults: 8,
              includeImages: false,
              searchDepth: "basic",
              signal: opts?.signal,
            });
          } catch (error) {
            onDiagnostic?.({
              stage: "search_fallback",
              outcome: "failed",
              url: baseUrl,
              categoryName: term,
              reason: error instanceof Error ? error.message : String(error),
            });
            return null;
          }
        }));
        for (const result of broadSearches) {
          for (const r of result?.results ?? []) {
            if (belongsToBrand(r.url, host) && isProductPageUrl(r.url)) addUrl(r.url);
          }
        }
      }
    } catch (error) {
      onDiagnostic?.({
        stage: "search_fallback",
        outcome: "failed",
        url: baseUrl,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const rawCategoryCoverage: Array<{
    coverage: BrandCrawlCategoryCoverage;
    directUrls: Set<string>;
    sitemapUrls: Set<string>;
    fallbackUrls: Set<string>;
  }> = [...categoryPages.entries()]
    .map(([url, category]) => ({
      coverage: {
        name: category.hint.name,
        slug: category.hint.slug,
        url,
        ...(() => {
          const routeValues = categoryFilterValues(url);
          const sourceSubtypeNames = [...renderedFilterCoverage.values()]
            .filter((filter) => routeValues.has(filter.value))
            .map((filter) => filter.label);
          return sourceSubtypeNames.length > 0
            ? { sourceSubtypeName: [...new Set(sourceSubtypeNames)].sort().join(", ") }
            : {};
        })(),
        discoveryStatus: (category.directProductUrls.size > 0 ||
            (category.renderedByBrowser === true && category.displayedProductCount === 0)
          ? category.truncated ? "partial" : "verified"
          : "unverified") as BrandCrawlCategoryCoverage["discoveryStatus"],
        verificationMethod: category.verificationMethod ??
          (category.renderedByBrowser ? "rendered_listing" :
            category.directProductUrls.size > 0 ? "html_listing" :
              category.fallbackResults > 0 ? "search_fallback" : undefined),
        ...(category.renderFailure ? { reason: category.renderFailure } : {}),
        productUrls: [],
        directProductLinks: 0,
        sitemapFilterMatches: 0,
        fallbackResults: category.fallbackResults,
        verifiedByPage: category.directProductUrls.size > 0 ||
          (category.renderedByBrowser === true && category.displayedProductCount === 0),
        truncated:
          category.truncated === true ||
          (category.directProductUrls.size === 0 && category.displayedProductCount !== 0) ||
          category.unlinkedLoadMore ||
          category.fallbackResults >= 20 ||
          Boolean(category.renderFailure),
        ...(category.renderedByBrowser
          ? {
            displayedProductCount: category.displayedProductCount ?? null,
            renderedProductCount: category.renderedProductCount ?? category.directProductUrls.size,
            renderedByBrowser: true,
          }
          : {}),
      },
      directUrls: category.directProductUrls,
      sitemapUrls: category.sitemapProductUrls,
      fallbackUrls: category.fallbackProductUrls,
    }))
    .concat([...subtypeCoverage.values()].map((category) => ({
      coverage: {
        name: category.hint.name,
        slug: category.hint.slug,
        url: [...category.sourceUrls][0] ?? baseUrl,
        discoveryStatus: "unverified",
        verificationMethod: "search_fallback",
        reason: "Search results are candidate URLs only and do not verify complete category coverage.",
        sourceCategoryName: [...category.sourceCategoryNames].sort().join(", "),
        productUrls: [],
        directProductLinks: 0,
        sitemapFilterMatches: 0,
        fallbackResults: category.fallbackResults,
        verifiedByPage: false,
        truncated: true,
      },
      directUrls: new Set<string>(),
      sitemapUrls: new Set<string>(),
      fallbackUrls: category.productUrls,
    })))
    .concat([...renderedSubtypeCoverage.values()].map((category) => ({
      coverage: {
        name: category.hint.name,
        slug: category.hint.slug,
        url: [...category.sourceUrls][0] ?? baseUrl,
        discoveryStatus: category.verifiedByPage
          ? category.displayedProductCount !== null &&
              category.displayedProductCount > category.productUrls.size ? "partial" : "verified"
          : "unverified",
        verificationMethod: "parent_filter_taxonomy",
        ...(!category.verifiedByPage
          ? { reason: "Subtype filter did not produce a verified product-card result." }
          : {}),
        sourceCategoryName: [...category.sourceCategoryNames].sort().join(", "),
        sourceSubtypeName: [...category.sourceSubtypeNames].sort().join(", "),
        productUrls: [],
        directProductLinks: 0,
        sitemapFilterMatches: 0,
        fallbackResults: 0,
        verifiedByPage: category.verifiedByPage,
        truncated:
          !category.verifiedByPage ||
          (category.displayedProductCount !== null &&
            category.displayedProductCount > category.productUrls.size),
        displayedProductCount: category.displayedProductCount,
        renderedProductCount: category.productUrls.size,
        renderedByBrowser: true,
      },
      directUrls: category.productUrls,
      sitemapUrls: new Set<string>(),
      fallbackUrls: new Set<string>(),
    })));

  const coverageBySlug = new Map<string, {
    coverage: BrandCrawlCategoryCoverage;
    directUrls: Set<string>;
    sitemapUrls: Set<string>;
    fallbackUrls: Set<string>;
  }>();
  for (const raw of rawCategoryCoverage) {
    const category = raw.coverage;
    const existing = coverageBySlug.get(category.slug);
    if (!existing) {
      coverageBySlug.set(category.slug, {
        coverage: { ...category },
        directUrls: new Set(raw.directUrls),
        sitemapUrls: new Set(raw.sitemapUrls),
        fallbackUrls: new Set(raw.fallbackUrls),
      });
      continue;
    }
    for (const url of raw.directUrls) existing.directUrls.add(url);
    for (const url of raw.sitemapUrls) existing.sitemapUrls.add(url);
    for (const url of raw.fallbackUrls) existing.fallbackUrls.add(url);
    existing.coverage.fallbackResults += category.fallbackResults;
    existing.coverage.verifiedByPage = existing.coverage.verifiedByPage || category.verifiedByPage;
    existing.coverage.truncated = existing.coverage.truncated || category.truncated;
    if (category.displayedProductCount !== undefined && existing.coverage.displayedProductCount === undefined) {
      existing.coverage.displayedProductCount = category.displayedProductCount;
    }
    if (category.renderedProductCount !== undefined) {
      existing.coverage.renderedProductCount =
        (existing.coverage.renderedProductCount ?? 0) + category.renderedProductCount;
    }
    existing.coverage.renderedByBrowser =
      existing.coverage.renderedByBrowser === true || category.renderedByBrowser === true;
    if (category.sourceSubtypeName) {
      existing.coverage.sourceSubtypeName = [...new Set([
        ...(existing.coverage.sourceSubtypeName?.split(", ") ?? []),
        ...category.sourceSubtypeName.split(", "),
      ])].sort().join(", ");
    }
    if (category.sourceCategoryName) {
      existing.coverage.sourceCategoryName = [...new Set([
        ...(existing.coverage.sourceCategoryName?.split(", ") ?? []),
        ...category.sourceCategoryName.split(", "),
      ])].sort().join(", ");
    }
  }
  const categoryCoverage = [...coverageBySlug.values()]
    .map(({ coverage, directUrls, sitemapUrls, fallbackUrls }) => {
      const uniqueUrls = (urls: Iterable<string>) => {
        const byIdentity = new Map<string, string>();
        for (const url of urls) byIdentity.set(productIdentityUrl(url), url);
        return [...byIdentity.values()];
      };
      const uniqueDirectUrls = uniqueUrls(directUrls);
      const uniqueSitemapUrls = uniqueUrls(sitemapUrls);
      const productUrls = uniqueUrls([...directUrls, ...sitemapUrls, ...fallbackUrls]);
      const sourceFilters = [...renderedFilterCoverage.values()]
        .filter((filter) => filter.hint.slug === coverage.slug)
        .map((filter) => ({
          label: filter.label,
          attribute: filter.attribute,
          value: filter.value,
          sourceUrls: [...filter.sourceUrls].sort(),
          productUrlCount: filter.productUrls.size,
          displayedProductCount: filter.displayedProductCount,
          verified: filter.verified,
        }))
        .sort((left, right) => left.label.localeCompare(right.label) || left.value.localeCompare(right.value));
      const discoveryStatus: BrandCrawlCategoryCoverage["discoveryStatus"] = !coverage.verifiedByPage
        ? "unverified"
        : coverage.truncated ? "partial" : "verified";
      return {
        ...coverage,
        discoveryStatus,
        ...(sourceFilters.length > 0 ? { sourceFilters } : {}),
        ...(!coverage.reason && discoveryStatus === "unverified"
          ? {
            reason: coverage.fallbackResults > 0
              ? "Search fallback returned candidate URLs but category coverage was not verified."
              : "No verified product listing or matching parent taxonomy was found.",
          }
          : {}),
        productUrls,
        directProductLinks: uniqueDirectUrls.length,
        sitemapFilterMatches: uniqueSitemapUrls.length,
        ...(coverage.renderedByBrowser
          ? { renderedProductCount: uniqueDirectUrls.length }
          : {}),
      };
    })
    .sort((left, right) => left.name.localeCompare(right.name));

  const sourceCategoriesDiscovered = new Set([
    ...[...categoryPages.values()].map((category) => category.hint.slug),
    ...renderedSubtypeCoverage.keys(),
  ]).size;

  onDiagnostic?.({
    stage: "category_coverage",
    outcome: categoryCoverage.length > 0 &&
      categoryCoverage.every((category) => category.verifiedByPage && !category.truncated)
      ? "complete"
      : "incomplete",
    url: baseUrl,
    counts: {
      categories: categoryCoverage.length,
      verified: categoryCoverage.filter((category) => category.verifiedByPage).length,
      missingPageVerification: categoryCoverage.filter((category) => !category.verifiedByPage).length,
      truncated: categoryCoverage.filter((category) => category.truncated).length,
    },
  });
  for (const category of categoryCoverage) {
    onDiagnostic?.({
      stage: "category_coverage",
      outcome: category.verifiedByPage ? "verified" : "unverified",
      url: category.url,
      categoryName: category.name,
      sourceCategoryName: category.sourceCategoryName,
      counts: {
        productUrls: category.productUrls.length,
        directProductLinks: category.directProductLinks,
        sitemapFilterMatches: category.sitemapFilterMatches,
        fallbackResults: category.fallbackResults,
        verifiedByPage: category.verifiedByPage,
        truncated: category.truncated,
        ...(category.displayedProductCount !== undefined && category.displayedProductCount !== null
          ? { displayedProductCount: category.displayedProductCount }
          : {}),
        ...(category.renderedProductCount !== undefined
          ? { renderedProductCount: category.renderedProductCount }
          : {}),
        renderedByBrowser: category.renderedByBrowser === true,
      },
      categoryEvidence: category.verificationMethod,
      reason: category.reason,
      urls: category.productUrls.slice(0, 1000),
    });
  }

  onDiagnostic?.({
    stage: "crawl_finished",
    outcome: truncated ? "truncated" : "complete",
    url: baseUrl,
    counts: {
      products: productUrls.length,
      duplicateProductUrls,
      collectionsCrawled,
      categoriesDiscovered: sourceCategoriesDiscovered,
      categoryFallbackSearches,
      sitemapUsed,
      tavilyFallback,
      truncated,
      renderedPagesCrawled,
      renderedProductsDiscovered,
      browserRenderFailures,
    },
    reason: [...truncationReasons].join("; ") || undefined,
    urls: productUrls.slice(0, 1000),
  });

  return {
    productUrls,
    categoryHintsByProduct,
    categoryCoverage,
    stats: {
      sitemapUsed,
      collectionsCrawled,
      tavilyFallback,
      totalDiscovered: productUrls.length,
      truncated,
      duplicateProductUrls,
      categoriesDiscovered: sourceCategoriesDiscovered,
      categoryFallbackSearches,
      renderedPagesCrawled,
      renderedProductsDiscovered,
      browserRenderFailures,
      truncationReasons: [...truncationReasons],
    },
  };
}
