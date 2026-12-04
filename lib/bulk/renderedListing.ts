import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import * as cheerio from "cheerio";
import type { Cheerio, CheerioAPI } from "cheerio";
import type { AnyNode } from "domhandler";
import { isGenericCollectionNavigationLabel } from "@/lib/productCategory";
import {
  discoverPaginationLinks,
  discoverProductLinks,
  hasUnlinkedLoadMoreControl,
  isProductPageUrl,
} from "@/lib/bulk/discoverLinks";
import { parsePageSignalsFromHtml, type PageSignals } from "@/lib/pageSignals";

const CATEGORY_CONTROL_SELECTOR = [
  "[data-category]",
  "[data-category-id]",
  "[data-product-category]",
  "[data-product-type]",
  "[data-tipologia]",
  "[onclick]",
].join(",");
const PRODUCT_CARD_SELECTOR = [
  "[data-product-url]",
  "[data-product-link]",
  "[data-url]",
  "[data-href]",
  "[data-link]",
  "a[href]",
].join(",");
const SAFE_COOKIE_ACTION = /\b(reject|decline|refuse|necessary only|essential only|close|dismiss|no thanks)\b/i;
const CATEGORY_HANDLER = /\b(?:filter|filtra)[\w]*(?:category|type|categoria|tipologia)\b/i;
const LOAD_MORE_LABEL = /^(?:load|show|view)\s+more(?:\s+(?:products|items|results))?$|^more\s+products$/i;

export interface RenderedProductCard {
  url: string;
  title: string | null;
  imageUrl: string | null;
  imageAlt: string | null;
  categoryLabels: string[];
  metadata: Record<string, string>;
}

export interface RenderedCategoryFilter {
  label: string;
  attribute: string;
  value: string | null;
  handler: string | null;
}

export interface RenderedFilterListing {
  label: string;
  evidence: "product_card_attribute" | "interactive_filter";
  filterAttribute: string | null;
  filterValue: string | null;
  displayedProductCount: number | null;
  products: RenderedProductCard[];
  clicked: boolean;
  verified: boolean;
  failure?: string;
}

export interface RenderedListingPage {
  url: string;
  title: string | null;
  httpStatus: number | null;
  signals: PageSignals;
  products: RenderedProductCard[];
  displayedProductCount: number | null;
  categoryFilters: RenderedCategoryFilter[];
  subtypeListings: RenderedFilterListing[];
  paginationUrls: string[];
  unlinkedLoadMore: boolean;
  cookieOverlayDetected: boolean;
  cookieOverlayDismissed: boolean;
  error?: string;
}

export interface RenderedListingOptions {
  maxProducts?: number;
  maxSubtypeFilters?: number;
  maxLoadMoreClicks?: number;
  navigationTimeoutMs?: number;
  contentWaitMs?: number;
  signal?: AbortSignal;
  browserProvider?: () => Promise<Browser>;
  onPageProgress?: (progress: RenderedListingPageProgress) => void;
}

export interface RenderedListingPageProgress {
  url: string;
  index: number;
  total: number;
  stage: "starting" | "started" | "completed";
  productCount?: number;
  httpStatus?: number | null;
  durationMs?: number;
  error?: string;
}

export interface RenderedListingProvider {
  (urls: string[], options?: Omit<RenderedListingOptions, "browserProvider" | "onPageProgress"> & {
    onPageProgress?: RenderedListingOptions["onPageProgress"];
  }): Promise<RenderedListingPage[]>;
}

function cardIdentity($: CheerioAPI, node: Cheerio<AnyNode>): string {
  return `${node.attr("id") ?? ""} ${node.attr("class") ?? ""}`;
}

function belongsToProductCard($: CheerioAPI, node: Cheerio<AnyNode>, baseUrl: string): boolean {
  const declaredBaseHref = $("base[href]").first().attr("href");
  let documentBaseUrl = baseUrl;
  if (declaredBaseHref) {
    try { documentBaseUrl = new URL(declaredBaseHref, baseUrl).toString(); } catch { /* use final URL */ }
  }
  const ancestors = [node, ...node.parents().slice(0, 5).toArray().map((parent) => $(parent))];
  return ancestors.some((ancestor) => {
    const identity = cardIdentity($, ancestor);
    if (/zoom|prodotto|product[-_ ]?(?:card|item|tile|result|box)|box[-_ ]?product|item[-_ ]?(?:card|tile)|result[-_ ]?card/i.test(identity)) {
      return true;
    }
    const rawUrl =
      ancestor.attr("href") ??
      ancestor.attr("data-product-url") ??
      ancestor.attr("data-product-link") ??
      ancestor.attr("data-url") ??
      ancestor.attr("data-href");
    if (!rawUrl) return false;
    try { return isProductPageUrl(new URL(rawUrl, documentBaseUrl).toString()); } catch { return false; }
  });
}

function categoryLabelsFromAttributes(attributes: Record<string, string>): string[] {
  return [...new Set(Object.entries(attributes)
    .filter(([name, value]) =>
      /category|type|tipologia|categoria/i.test(name) &&
      value.trim() &&
      !/^\d+(?:\s*[,;|]\s*\d+)*$/.test(value.trim()),
    )
    .map(([, value]) => value.trim())
    .filter((value) => value.length <= 80 && !isGenericCollectionNavigationLabel(value)))];
}

function productAttributes(
  $: CheerioAPI,
  element: Cheerio<AnyNode>,
): Record<string, string> {
  const attributes: Record<string, string> = {};
  const nodes = [element, ...element.parents().slice(0, 3).toArray().map((parent) => $(parent))];
  for (const node of nodes.reverse()) {
    const raw = node.attr() ?? {};
    for (const [name, value] of Object.entries(raw)) {
      if (name.startsWith("data-") && /category|type|tipologia|categoria|product|variant|model|sku/i.test(name)) {
        attributes[name] = value;
      }
    }
  }
  return attributes;
}

function bestImageUrl(
  $: CheerioAPI,
  card: Cheerio<AnyNode>,
  baseUrl: string,
): { url: string | null; alt: string | null } {
  const image = card.find("img").first();
  const rawUrl =
    image.attr("data-src") ??
    image.attr("data-lazy-src") ??
    image.attr("data-original") ??
    image.attr("src") ??
    image.attr("srcset")?.split(",").at(-1)?.trim().split(/\s+/)[0] ??
    null;
  if (!rawUrl || rawUrl.startsWith("data:")) return { url: null, alt: image.attr("alt")?.trim() || null };
  try {
    return { url: new URL(rawUrl, baseUrl).toString(), alt: image.attr("alt")?.trim() || null };
  } catch {
    return { url: null, alt: image.attr("alt")?.trim() || null };
  }
}

function productCardForUrl(
  $: CheerioAPI,
  signals: PageSignals,
  url: string,
): RenderedProductCard {
  const declaredBaseHref = $("base[href]").first().attr("href");
  let documentBaseUrl = signals.finalUrl;
  if (declaredBaseHref) {
    try { documentBaseUrl = new URL(declaredBaseHref, signals.finalUrl).toString(); } catch { /* use final URL */ }
  }
  let selected = $();
  $(PRODUCT_CARD_SELECTOR).each((_, rawElement) => {
    if (selected.length) return false;
    const node = $(rawElement);
    const rawUrl =
      node.attr("data-product-url") ??
      node.attr("data-product-link") ??
      node.attr("data-url") ??
      node.attr("data-href") ??
      node.attr("data-link") ??
      node.attr("href");
    if (!rawUrl) return;
    let absolute: string;
    try { absolute = new URL(rawUrl, documentBaseUrl).toString(); } catch { return; }
    if (absolute !== url) return;

    selected = node;
    for (let depth = 0; depth < 4; depth++) {
      const identity = cardIdentity($, selected);
      if (/product|card|tile|item|result/i.test(identity) || selected.find("img").length > 0) break;
      const parent = selected.parent();
      if (!parent.length) break;
      selected = parent;
    }
    return false;
  });

  const titleNode = selected.find(
    "[itemprop='name'], h2, h3, [class*='product-name' i], [class*='product-title' i], [class*='title' i]",
  ).first();
  const image = bestImageUrl($, selected, signals.finalUrl);
  const metadata = productAttributes($, selected);
  const fallbackTitle = selected.attr("aria-label") ?? selected.attr("title") ?? selected.text();
  const title = titleNode.text().replace(/\s+/g, " ").trim() ||
    fallbackTitle?.replace(/\s+/g, " ").trim().slice(0, 180) ||
    image.alt ||
    null;

  return {
    url,
    title: title || null,
    imageUrl: image.url,
    imageAlt: image.alt,
    categoryLabels: categoryLabelsFromAttributes(metadata),
    metadata,
  };
}

function displayedCountFromHtml(html: string): number | null {
  const $ = cheerio.load(html);
  const candidates: { count: number; length: number; priority: number }[] = [];
  $("body *").each((_, element) => {
    const node = $(element);
    const text = node.text().replace(/\s+/g, " ").trim();
    if (!text || text.length > 120 || /\b(?:19|20)\d{2}\b/.test(text)) return;
    const countContext = text.match(/\b(?:products?|items?|results?)\s*[:(]?\s*(\d{1,5})\)?/i);
    const parentheticalCount = text.match(/\((\d{1,5})\)\s*$/);
    const trailingCount = text.match(/^(.{2,100}?)\s+(\d{1,5})$/);
    const match = countContext ?? parentheticalCount ?? trailingCount;
    if (!match) return;
    const priority = countContext ? 3 : parentheticalCount ? 2 : 1;
    const count = trailingCount && match === trailingCount ? trailingCount[2] : match[1];
    if (trailingCount && /^(?:page|version|series|model)\b/i.test(trailingCount[1].trim())) return;
    candidates.push({ count: Number(count), length: text.length, priority });
  });
  candidates.sort((left, right) => right.priority - left.priority || left.length - right.length);
  return candidates[0]?.count ?? null;
}

function collectCategoryFilters(html: string, baseUrl: string): RenderedCategoryFilter[] {
  const $ = cheerio.load(html);
  const filters = new Map<string, RenderedCategoryFilter>();
  $(CATEGORY_CONTROL_SELECTOR).each((_, element) => {
    const node = $(element);
    if (belongsToProductCard($, node, baseUrl)) return;
    const attributes = node.attr() ?? {};
    const semanticAttribute = Object.keys(attributes).find((name) =>
      /^data-(?:product-)?(?:category|type|tipologia|categoria)(?:-|$)/i.test(name),
    );
    const handler = node.attr("onclick") ?? null;
    if (!semanticAttribute && !(handler && CATEGORY_HANDLER.test(handler))) return;
    const rawNode = node.get(0);
    const isCategoryNavigationAnchor =
      semanticAttribute &&
      /^data-(?:product-)?category(?:-|$)/i.test(semanticAttribute) &&
      rawNode?.type === "tag" &&
      rawNode.name === "a" &&
      !(handler && CATEGORY_HANDLER.test(handler));
    if (isCategoryNavigationAnchor) return;
    const label = (node.attr("aria-label") ?? node.attr("title") ?? node.text())
      .replace(/\s+/g, " ")
      .trim();
    if (
      !label ||
      label.length > 80 ||
      isGenericCollectionNavigationLabel(label) ||
      /^(?:filter|clear|all|all products|sort by|version)$/i.test(label)
    ) return;
    const filter: RenderedCategoryFilter = {
      label,
      attribute: semanticAttribute ?? "onclick",
      value: semanticAttribute ? attributes[semanticAttribute] ?? null : null,
      handler,
    };
    filters.set(`${filter.attribute}:${filter.value ?? filter.label}`, filter);
  });
  return [...filters.values()];
}

function productsForFilter(
  products: RenderedProductCard[],
  filter: RenderedCategoryFilter,
): RenderedProductCard[] {
  const expectedTokens = new Set((filter.value ?? "")
    .split(/[,;|]/)
    .map((value) => value.trim().toLocaleLowerCase())
    .filter(Boolean));
  return products.filter((product) => {
    const rawValue = product.metadata[filter.attribute];
    if (rawValue && expectedTokens.size > 0) {
      return rawValue.split(/[,;|]/)
        .some((value) => expectedTokens.has(value.trim().toLocaleLowerCase()));
    }
    return product.categoryLabels.some((label) =>
      label.toLocaleLowerCase() === filter.label.toLocaleLowerCase(),
    );
  });
}

export function extractRenderedListing(html: string, finalUrl: string, maxProducts = 2000): Omit<
  RenderedListingPage,
  "httpStatus" | "subtypeListings" | "cookieOverlayDismissed" | "error"
> {
  const signals = parsePageSignalsFromHtml(html, finalUrl);
  const $ = cheerio.load(html);
  const products = discoverProductLinks(signals, maxProducts)
    .map((url) => productCardForUrl($, signals, url));
  const cookieOverlayDetected = $(
    '[class*="cookie" i], [id*="cookie" i], [class*="consent" i], [id*="consent" i], [class*="overlay" i]',
  ).toArray().some((element) => {
    const text = $(element).text().toLowerCase();
    const identity = `${$(element).attr("class") ?? ""} ${$(element).attr("id") ?? ""}`.toLowerCase();
    return /cookie|consent|privacy|gdpr/.test(`${identity} ${text}`);
  });

  return {
    url: signals.finalUrl,
    title: signals.title,
    signals,
    products,
    displayedProductCount: displayedCountFromHtml(html),
    categoryFilters: collectCategoryFilters(html, signals.finalUrl),
    paginationUrls: discoverPaginationLinks(signals, 20),
    unlinkedLoadMore: hasUnlinkedLoadMoreControl(signals),
    cookieOverlayDetected,
  };
}

function browserExecutablePath(): string {
  const configured = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || process.env.CHROME_PATH;
  if (configured && existsSync(configured)) return configured;
  const candidates = process.platform === "win32"
    ? [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    ]
    : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/chrome"];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (found) return found;
  const bundledPath = chromium.executablePath();
  if (existsSync(bundledPath)) return bundledPath;
  throw new Error(
    "No Chromium executable is available. Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH or configure BRAND_CATALOGUE_BROWSER_WS_ENDPOINT.",
  );
}

async function openBrowser(): Promise<Browser> {
  const endpoint = process.env.BRAND_CATALOGUE_BROWSER_WS_ENDPOINT;
  if (endpoint) return chromium.connectOverCDP(endpoint);
  return chromium.launch({
    headless: true,
    executablePath: browserExecutablePath(),
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
}

async function waitForProductCards(page: Page, timeoutMs: number): Promise<void> {
  await page.waitForFunction(() => {
    const candidates = document.querySelectorAll(
      "[data-product-url], [data-product-link], [data-url], [data-href], [class*='product-card' i], [class*='zoomBoxProduct' i]",
    );
    return candidates.length > 0;
  }, { timeout: timeoutMs }).catch(() => undefined);
}

async function visibleCategoryControls(page: Page): Promise<Array<{ index: number; label: string }>> {
  return page.locator(CATEGORY_CONTROL_SELECTOR).evaluateAll((elements, handlerPattern) => {
    return elements.map((element, index) => {
      const node = element as HTMLElement;
      const attributes = [...node.attributes].map((attribute) => attribute.name);
      const semanticAttribute = attributes.find((name) =>
        /^data-(?:product-)?(?:category|type|tipologia|categoria)(?:-|$)/i.test(name),
      );
      const handler = node.getAttribute("onclick") ?? "";
      const label = (node.getAttribute("aria-label") ?? node.getAttribute("title") ?? node.innerText ?? "")
        .replace(/\s+/g, " ")
        .trim();
      const visible = node.getClientRects().length > 0;
      const navigationCategoryLink = Boolean(
        semanticAttribute &&
        node.tagName === "A" &&
        /^data-(?:product-)?category(?:-|$)/i.test(semanticAttribute) &&
        !new RegExp(handlerPattern, "i").test(handler),
      );
      const explicitCategory = Boolean(semanticAttribute || new RegExp(handlerPattern, "i").test(handler));
      const ancestors = [node, ...Array.from(node.parentElement ? [node.parentElement] : [])];
      let ancestor = node.parentElement;
      for (let depth = 0; depth < 5 && ancestor; depth++, ancestor = ancestor.parentElement) {
        ancestors.push(ancestor);
      }
      const productPattern = /zoom|prodotto|product[-_ ]?(?:card|item|tile|result|box)|box[-_ ]?product|item[-_ ]?(?:card|tile)|result[-_ ]?card/i;
      const insideProductCard = ancestors.some((item) => {
        const identity = `${item.id} ${item.className}`;
        if (productPattern.test(identity) || /product/i.test(item.getAttribute("itemtype") ?? "")) return true;
        const rawUrl =
          item.getAttribute("href") ??
          item.getAttribute("data-product-url") ??
          item.getAttribute("data-product-link") ??
          item.getAttribute("data-url") ??
          item.getAttribute("data-href");
        return Boolean(rawUrl && /\/(?:products?|prodotti)\/[^/?#]+/i.test(rawUrl));
      });
      const generic = /^(?:filter|clear|all|all products|sort by|version)$/i.test(label);
      return { index, label, visible, explicitCategory, generic, insideProductCard, navigationCategoryLink };
    }).filter((item) =>
      item.visible &&
      item.explicitCategory &&
      !item.generic &&
      !item.insideProductCard &&
      !item.navigationCategoryLink &&
      Boolean(item.label) &&
      item.label.length <= 80,
    );
  }, CATEGORY_HANDLER.source);
}

async function safeCookieDismissal(page: Page): Promise<boolean> {
  const actionIndex = await page.locator("button, [role='button'], a").evaluateAll((elements, actionPattern) => {
    return elements.findIndex((element) => {
      const label = (element.getAttribute("aria-label") ?? element.textContent ?? "").replace(/\s+/g, " ").trim();
      return new RegExp(actionPattern, "i").test(label);
    });
  }, SAFE_COOKIE_ACTION.source);
  if (actionIndex < 0) return false;
  try {
    await page.locator("button, [role='button'], a").nth(actionIndex).click({ force: true, timeout: 1500 });
    return true;
  } catch {
    return false;
  }
}

async function loadRenderedPage(
  page: Page,
  url: string,
  options: Required<Pick<RenderedListingOptions, "maxProducts" | "maxSubtypeFilters" | "maxLoadMoreClicks" | "navigationTimeoutMs" | "contentWaitMs">>,
): Promise<RenderedListingPage> {
  const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.navigationTimeoutMs });
  if (page.isClosed()) throw new Error("The browser page closed before rendered listing extraction.");
  await page.waitForTimeout(700);
  await waitForProductCards(page, Math.min(options.contentWaitMs, 5000));

  let html = await page.content();
  let listing = extractRenderedListing(html, page.url(), options.maxProducts);
  const cookieOverlayDetected = listing.cookieOverlayDetected;
  const cookieOverlayDismissed = cookieOverlayDetected ? await safeCookieDismissal(page) : false;

  const accumulatedProducts = new Map(listing.products.map((product) => [product.url, product]));
  for (let index = 0; index < options.maxLoadMoreClicks; index++) {
    const moreIndex = await page.locator("button, a, [role='button']").evaluateAll((elements, labelPattern) => {
      return elements.findIndex((element) => {
        const label = (element.getAttribute("aria-label") ?? element.textContent ?? "").replace(/\s+/g, " ").trim();
        return new RegExp(labelPattern, "i").test(label);
      });
    }, LOAD_MORE_LABEL.source);
    if (moreIndex < 0) break;
    const beforeCount = accumulatedProducts.size;
    try {
      await page.locator("button, a, [role='button']").nth(moreIndex).click({ force: true, timeout: 2000 });
      await page.waitForTimeout(500);
      html = await page.content();
      listing = extractRenderedListing(html, page.url(), options.maxProducts);
      for (const product of listing.products) accumulatedProducts.set(product.url, product);
    } catch {
      break;
    }
    if (accumulatedProducts.size <= beforeCount) break;
  }

  const hasMoreControl = await page.locator("button, a, [role='button']").evaluateAll((elements, labelPattern) => {
    return elements.some((element) => {
      const label = (element.getAttribute("aria-label") ?? element.textContent ?? "").replace(/\s+/g, " ").trim();
      return new RegExp(labelPattern, "i").test(label);
    });
  }, LOAD_MORE_LABEL.source);

  const filters = await visibleCategoryControls(page);
  const subtypeListings: RenderedFilterListing[] = [];
  for (const filter of filters.slice(0, options.maxSubtypeFilters)) {
    const categoryFilter = listing.categoryFilters.find((item) => item.label === filter.label);
    const attributeProducts = categoryFilter ? productsForFilter(listing.products, categoryFilter) : [];
    if (categoryFilter && attributeProducts.length > 0) {
      subtypeListings.push({
        label: filter.label,
        evidence: "product_card_attribute",
        filterAttribute: categoryFilter.attribute,
        filterValue: categoryFilter.value,
        displayedProductCount: null,
        products: attributeProducts,
        clicked: false,
        verified: true,
      });
      continue;
    }

    let clicked = false;
    let failure: string | undefined;
    let filterListing: ReturnType<typeof extractRenderedListing> | null = null;
    const initialProductUrls = new Set(listing.products.map((product) => product.url));
    try {
      await page.locator(CATEGORY_CONTROL_SELECTOR).nth(filter.index).click({ force: true, timeout: 2500 });
      clicked = true;
      await page.waitForTimeout(700);
      filterListing = extractRenderedListing(await page.content(), page.url(), options.maxProducts);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    const filterProducts = filterListing?.products ?? [];
    const changed = filterProducts.some((product) => !initialProductUrls.has(product.url)) ||
      filterProducts.length !== initialProductUrls.size;
    if (clicked && !changed && filterListing?.displayedProductCount !== 0) {
      failure = "The filter did not change the rendered product cards.";
    }
    subtypeListings.push({
      label: filter.label,
      evidence: "interactive_filter",
      filterAttribute: categoryFilter?.attribute ?? null,
      filterValue: categoryFilter?.value ?? null,
      displayedProductCount: filterListing?.displayedProductCount ?? null,
      products: filterProducts,
      clicked,
      verified: clicked && (
        (changed && filterProducts.length > 0) ||
        filterListing?.displayedProductCount === 0
      ),
      ...(failure ? { failure } : {}),
    });

    if (filter !== filters.at(-1)) {
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: options.navigationTimeoutMs });
      await page.waitForTimeout(500);
      await waitForProductCards(page, Math.min(options.contentWaitMs, 3000));
    }
  }

  const mergedProducts = [...accumulatedProducts.values()];
  const finalSignals = listing.signals;
  return {
    url: finalSignals.finalUrl,
    title: finalSignals.title,
    httpStatus: response?.status() ?? null,
    signals: finalSignals,
    products: mergedProducts,
    displayedProductCount: listing.displayedProductCount,
    categoryFilters: listing.categoryFilters,
    subtypeListings,
    paginationUrls: listing.paginationUrls,
    unlinkedLoadMore: listing.unlinkedLoadMore || hasMoreControl,
    cookieOverlayDetected,
    cookieOverlayDismissed,
  };
}

export async function renderCatalogueListings(
  urls: string[],
  options: RenderedListingOptions = {},
): Promise<RenderedListingPage[]> {
  if (urls.length === 0) return [];
  const settings = {
    maxProducts: options.maxProducts ?? 2000,
    maxSubtypeFilters: options.maxSubtypeFilters ?? 20,
    maxLoadMoreClicks: options.maxLoadMoreClicks ?? 8,
    navigationTimeoutMs: options.navigationTimeoutMs ?? 20_000,
    contentWaitMs: options.contentWaitMs ?? 7000,
  };

  options.onPageProgress?.({
    url: urls[0],
    index: 0,
    total: urls.length,
    stage: "starting",
  });
  let browser: Browser | null = null;
  try {
    browser = await (options.browserProvider ?? openBrowser)();
    if (!browser.isConnected()) throw new Error("The browser session is not connected.");
    const page = await browser.newPage();
    const closePageOnAbort = () => {
      void page.close().catch(() => undefined);
    };
    options.signal?.addEventListener("abort", closePageOnAbort, { once: true });
    const results: RenderedListingPage[] = [];
    try {
      for (const [index, url] of urls.entries()) {
        const pageStartedAt = Date.now();
        options.onPageProgress?.({ url, index: index + 1, total: urls.length, stage: "started" });
        try {
          if (options.signal?.aborted) throw new Error("Catalogue rendering was cancelled.");
          if (!browser.isConnected() || page.isClosed()) {
            throw new Error("The browser session became unavailable before the next page could be rendered.");
          }
          const result = await loadRenderedPage(page, url, settings);
          results.push(result);
          options.onPageProgress?.({
            url,
            index: index + 1,
            total: urls.length,
            stage: "completed",
            productCount: result.products.length,
            httpStatus: result.httpStatus,
            durationMs: Date.now() - pageStartedAt,
            ...(result.error ? { error: result.error } : {}),
          });
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          results.push({
            url,
            title: null,
            httpStatus: null,
            signals: parsePageSignalsFromHtml("", url),
            products: [],
            displayedProductCount: null,
            categoryFilters: [],
            subtypeListings: [],
            paginationUrls: [],
            unlinkedLoadMore: false,
            cookieOverlayDetected: false,
            cookieOverlayDismissed: false,
            error: reason,
          });
          options.onPageProgress?.({
            url,
            index: index + 1,
            total: urls.length,
            stage: "completed",
            productCount: 0,
            durationMs: Date.now() - pageStartedAt,
            error: reason,
          });
          if (options.signal?.aborted) break;
        }
      }
    } finally {
      options.signal?.removeEventListener("abort", closePageOnAbort);
      await page.close().catch(() => undefined);
    }
    await browser.close().catch(() => undefined);
    return results;
  } catch (error) {
    if (browser) await browser.close().catch(() => undefined);
    const reason = error instanceof Error ? error.message : String(error);
    return urls.map((url) => ({
      url,
      title: null,
      httpStatus: null,
      signals: parsePageSignalsFromHtml("", url),
      products: [],
      displayedProductCount: null,
      categoryFilters: [],
      subtypeListings: [],
      paginationUrls: [],
      unlinkedLoadMore: false,
      cookieOverlayDetected: false,
      cookieOverlayDismissed: false,
      error: reason,
    }));
  }
}
