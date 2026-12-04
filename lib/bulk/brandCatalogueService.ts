/**
 * Brand catalogue library - extracts all products from a brand and saves them
 * to `brand_catalogue_products` (independent of any project). Streams progress
 * via an optional callback so the SSE route can push live updates.
 */
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { fetchPageSignals, hasUsableSignal } from "@/lib/pageSignals";
import { extractProductFromUrl } from "@/lib/extraction";
import { crawlBrandCatalogue } from "@/lib/bulk/brandCrawl";
import { renderCatalogueListings } from "@/lib/bulk/renderedListing";
import { resolveBrandDetailed, resolveDesigner, resolveCategory } from "@/lib/catalog";
import { slugify } from "@/lib/slug";
import { nanoid } from "nanoid";
import { randomUUID } from "node:crypto";
import { getBrandCatalogueImageCandidates, getStoredBrandCatalogueImage } from "@/lib/productImages";
import { normalizedIdentityUrl } from "@/lib/bulk/canonicalSourceUrl";
import { createProductIdentityIndex, resolveProductIdentity, type ProductIdentityRecord } from "@/lib/bulk/productDuplicateIdentity";
import { recordProductIdentityDecision, registerProductIdentity } from "@/lib/bulk/productIdentityPersistence";
import { recordBrandImportDiagnostic } from "@/lib/bulk/brandImportDiagnostics";
import { resolveCanonicalBrandName } from "@/lib/brandIdentity";
import { ListingPageError } from "@/lib/listingPage";
import {
  categoryFromProductUrl,
  parseProductCategoryHints,
  resolveProductCategoryHint,
  savedCategory,
  type ProductCategoryHintsByProduct,
} from "@/lib/productCategory";
import type { ExtractedProductData } from "@/lib/types";

export interface CatalogueProduct {
  id: string;
  brand_id: string;
  name: string;
  slug: string;
  source_url: string;
  description: string | null;
  images: string[];
  primary_image_url: string | null;
  category_id: string | null;
  category_name: string | null;
  extracted_at: string;
  duplicate_of_id?: string | null;
  canonical_url?: string | null;
  batch_intake_name?: string | null;
  identity_attributes?: ProductIdentityRecord["identity_attributes"];
}

type CatalogueIdentityRecord = ProductIdentityRecord & Record<string, unknown>;

export type ExtractProgressEvent =
  | { type: "phase"; phase: "discovering" | "extracting" | "done"; message: string; runId?: string }
  | {
      type: "controlled";
      state: "paused" | "stopped";
      runId: string;
      processed: number;
      total: number;
      added: number;
      duplicates: number;
      failed: number;
      brandId: string;
      hasMore: boolean;
    }
  | {
      type: "discovered";
      runId: string;
      total: number;
      brandId: string;
      brandName: string;
      alreadyExtracted: number;
      processed: number;
      added: number;
      duplicates: number;
      failed: number;
      hasMore: boolean;
    }
  | { type: "product"; product: CatalogueProduct; processed: number; total: number; added: number; duplicates: number; failed: number }
  | { type: "skip"; url: string; reason: string; processed: number; total: number; added: number; duplicates: number; failed: number }
  | {
      type: "done";
      runId: string;
      processed: number;
      total: number;
      added: number;
      duplicates: number;
      failed: number;
      brandId: string;
      hasMore: boolean;
      retrying: boolean;
      truncated: boolean;
    }
  | { type: "error"; message: string };

interface BrandImportRun {
  id: string;
  source_url: string;
  brand_id: string;
  brand_name: string;
  product_urls: string[];
  product_category_hints: ProductCategoryHintsByProduct;
  failed_urls: string[];
  failure_details: Record<string, string>;
  retry_urls: string[];
  retry_cursor: number;
  discovery_truncated: boolean;
  next_index: number;
  processed_count: number;
  added_count: number;
  duplicate_count: number;
  failed_count: number;
  staged_product_data?: Record<string, ExtractedProductData>;
  batch_intake_id?: string | null;
  batch_intake_name?: string | null;
  control_state?: "running" | "pause_requested" | "paused" | "stop_requested" | "stopped";
}

const MAX_PER_CALL = 20;
const PRODUCT_EXTRACTION_TIMEOUT_MS = 60_000;
const HOMEPAGE_TIMEOUT_MS = 20_000;
const CATALOGUE_IDENTITY_FIELDS =
  "source_url, canonical_url, identity_attributes, id, name, slug, description, images, primary_image_url, category_id, category_name, extracted_at, brand_id, brand_name, designer_name, duplicate_of_id";

function failureTypeFor(reason: string): "not_found" | "timeout" | "network" | "extraction" {
  if (/\b(?:404|410)\b|page not found|soft 404/i.test(reason)) return "not_found";
  if (/timed?\s*out|timeout|abort/i.test(reason)) return "timeout";
  if (/\b(?:429|5\d\d)\b|network|fetch failed|econn|enotfound|dns|tavily/i.test(reason)) return "network";
  return "extraction";
}

function isRetryableFailure(reason: string | undefined): boolean {
  return !reason || failureTypeFor(reason) !== "not_found";
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
  canSchedule: () => boolean | Promise<boolean> = () => true,
): Promise<void> {
  let next = 0;
  async function runner() {
    for (;;) {
      if (!await canSchedule()) return;
      const i = next++;
      if (i >= items.length) return;
      await worker(items[i]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runner()));
}

async function withOperationTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let parentAbortHandler: (() => void) | undefined;
  try {
    return await new Promise<T>((resolve, reject) => {
      let settled = false;
      const finish = (callback: () => void) => {
        if (settled) return;
        settled = true;
        callback();
      };
      parentAbortHandler = () => {
        controller.abort();
        const error = new Error("Brand import was cancelled.");
        error.name = "AbortError";
        finish(() => reject(error));
      };
      if (parentSignal?.aborted) {
        parentAbortHandler();
        return;
      }
      parentSignal?.addEventListener("abort", parentAbortHandler, { once: true });
      timer = setTimeout(() => {
        controller.abort();
        finish(() => reject(new Error(message)));
      }, timeoutMs);
      operation(controller.signal).then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    });
  } finally {
    if (timer) clearTimeout(timer);
    if (parentSignal && parentAbortHandler) parentSignal.removeEventListener("abort", parentAbortHandler);
  }
}

async function uniqueCatalogueSlug(brandId: string, base: string): Promise<string> {
  const supabase = getSupabaseAdmin();
  const candidate = slugify(base) || "product";
  const { data } = await supabase
    .from("brand_catalogue_products")
    .select("id")
    .eq("brand_id", brandId)
    .eq("slug", candidate)
    .maybeSingle();
  if (!data) return candidate;
  return `${candidate}-${nanoid(6)}`;
}

async function loadBrandCatalogueProducts(brandId: string): Promise<Record<string, unknown>[]> {
  const supabase = getSupabaseAdmin();
  const pageSize = 500;
  const products: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += pageSize) {
    const { data, error } = await supabase
      .from("brand_catalogue_products")
      .select(CATALOGUE_IDENTITY_FIELDS)
      .eq("brand_id", brandId)
      .order("id")
      .range(offset, offset + pageSize - 1);
    if (error) throw new Error(error.message);
    products.push(...(data ?? []) as Record<string, unknown>[]);
    if (!data || data.length < pageSize) return products;
  }
}

/** Resolve or create the brand in the given project context. */
async function resolveBrandForCatalogue(
  projectId: string,
  name: string,
  websiteUrl: string
): Promise<{ id: string; name: string } | null> {
  const result = await resolveBrandDetailed(projectId, name, websiteUrl).catch(() => null);
  if (!result) return null;
  // Return the brand name: look it up since resolveBrandDetailed only gives id+created
  const supabase = getSupabaseAdmin();
  const { data } = await supabase.from("brands").select("name").eq("id", result.id).maybeSingle();
  return { id: result.id, name: (data?.name as string | null) ?? name };
}

/**
 * Extracts all products from a brand website and saves them to the
 * `brand_catalogue_products` table. Streams progress via onEvent.
 * Never throws - errors are reported via the error event.
 */
export async function extractBrandCatalogue(
  projectId: string,
  brandUrl: string,
  onEvent: (event: ExtractProgressEvent) => void,
  options?: {
    runId?: string;
    retryFailed?: boolean;
    signal?: AbortSignal;
    /** Stop once the website is scanned; the background job extracts in later steps. */
    discoverOnly?: boolean;
    /** Pages to read in this call. */
    batchSize?: number;
  }
): Promise<void> {
  const supabase = getSupabaseAdmin();
  const resuming = Boolean(options?.runId);
  let runId = options?.runId ?? randomUUID();

  try {
    let run: BrandImportRun;
    // A background import records its run first; the website is scanned here.
    let unscanned = false;
    if (resuming) {
      const { data: pending } = await supabase
        .from("library_import_runs")
        .select("brand_id")
        .eq("id", runId)
        .eq("project_id", projectId)
        .maybeSingle();
      unscanned = Boolean(pending) && pending?.brand_id === null;
    }

    if (resuming && !unscanned) {
      const { data, error } = await supabase
        .from("library_import_runs")
        .select("*")
        .eq("id", runId)
        .eq("project_id", projectId)
        .maybeSingle();
      if (error || !data) throw new Error(error?.message ?? "Brand import run not found for this project.");
      run = data as BrandImportRun;
      run.product_category_hints = parseProductCategoryHints(run.product_category_hints);
      run.processed_count = run.added_count + run.duplicate_count;
      if (run.control_state && run.control_state !== "running") {
        const state = run.control_state === "paused" || run.control_state === "pause_requested"
          ? "paused"
          : "stopped";
        onEvent({
          type: "controlled",
          state,
          runId,
          processed: run.processed_count,
          total: run.product_urls.length,
          added: run.added_count,
          duplicates: run.duplicate_count,
          failed: run.failed_count,
          brandId: run.brand_id,
          hasMore: run.next_index < run.product_urls.length,
        });
        return;
      }
      await recordBrandImportDiagnostic(runId, {
        stage: "run_resumed",
        outcome: options?.retryFailed ? "retrying_failures" : "continuing",
        brandName: run.brand_name,
        url: brandUrl,
      });
      onEvent({
        type: "discovered",
        runId,
        total: run.product_urls.length,
        brandId: run.brand_id,
        brandName: run.brand_name,
        alreadyExtracted: 0,
        processed: run.processed_count,
        added: run.added_count,
        duplicates: run.duplicate_count,
        failed: run.failed_count,
        hasMore: run.next_index < run.product_urls.length,
      });
    } else {
      onEvent({ type: "phase", phase: "discovering", message: "Fetching brand homepage…", runId });

      let homepageFailure: string | null = null;
      const homepageDeadline = AbortSignal.timeout(HOMEPAGE_TIMEOUT_MS);
      const homepageSignals = await fetchPageSignals(
        brandUrl,
        options?.signal ? AbortSignal.any([options.signal, homepageDeadline]) : homepageDeadline,
      ).catch((error: unknown) => {
        if (options?.signal?.aborted) throw error;
        homepageFailure = error instanceof Error ? error.message : String(error);
        return null;
      });
      const usableHomepage = homepageSignals && hasUsableSignal(homepageSignals) ? homepageSignals : null;
      const brandNameGuess = await resolveCanonicalBrandName(
        brandUrl,
        homepageSignals,
        (url) => fetchPageSignals(url, options?.signal).catch((error: unknown) => {
          if (options?.signal?.aborted) throw error;
          return null;
        }),
      );
      await recordBrandImportDiagnostic(runId, {
        stage: "homepage_fetch",
        outcome: usableHomepage ? "readable" : "unavailable",
        brandName: brandNameGuess,
        url: brandUrl,
        reason: usableHomepage ? undefined : homepageFailure ?? "Homepage did not return usable page signals.",
      });

      onEvent({ type: "phase", phase: "discovering", message: `Scanning ${brandNameGuess} catalogue…` });
      const resolved = await resolveBrandForCatalogue(projectId, brandNameGuess, brandUrl);
      if (!resolved) throw new Error("Could not identify a brand from that URL.");

      const crawl = await crawlBrandCatalogue(
        brandUrl,
        usableHomepage,
        (msg) => onEvent({ type: "phase", phase: "discovering", message: msg }),
        {
          maxProducts: 5000,
          maxCollections: 60,
          renderedListingFetcher: renderCatalogueListings,
          signal: options?.signal,
          onDiagnostic: (diagnostic) => {
            void recordBrandImportDiagnostic(runId, diagnostic);
          },
        },
      );
      if (crawl.productUrls.length === 0) {
        throw new Error("No individual product pages were discovered. Try a category URL or retry after the site catalogue becomes available.");
      }

      const found = {
          source_url: brandUrl,
          brand_name: resolved.name,
          brand_id: resolved.id,
          project_id: projectId,
          product_urls: crawl.productUrls,
          product_category_hints: crawl.categoryHintsByProduct,
          discovery_truncated: crawl.stats.truncated,
          status: "ready",
        };
      const runs = supabase.from("library_import_runs");
      const { data, error } = await (unscanned
        ? runs.update({ ...found, updated_at: new Date().toISOString() }).eq("id", runId).eq("project_id", projectId)
        : runs.insert({ id: runId, ...found }))
        .select("*")
        .single();
      if (error || !data) throw new Error(error?.message ?? "Could not create the brand import run.");
      run = data as BrandImportRun;
      runId = run.id;
      await recordBrandImportDiagnostic(runId, {
        stage: "run_created",
        outcome: "ready",
        brandName: resolved.name,
        url: brandUrl,
        counts: {
          discovered: run.product_urls.length,
          truncated: run.discovery_truncated,
          duplicateUrls: crawl.stats.duplicateProductUrls,
          categoriesDiscovered: crawl.stats.categoriesDiscovered,
          categoryFallbackSearches: crawl.stats.categoryFallbackSearches,
        },
      });

      onEvent({
        type: "discovered",
        runId,
        total: run.product_urls.length,
        brandId: resolved.id,
        brandName: resolved.name,
        alreadyExtracted: 0,
        processed: run.processed_count,
        added: run.added_count,
        duplicates: run.duplicate_count,
        failed: run.failed_count,
        hasMore: run.next_index < run.product_urls.length,
      });
    }
    if (options?.discoverOnly) return;

    const perCall = options?.batchSize ?? MAX_PER_CALL;
    const retrying = options?.retryFailed === true;
    const controlState = run.control_state ?? "running";
    if (controlState !== "running") {
      const state = controlState === "paused" || controlState === "pause_requested" ? "paused" : "stopped";
      onEvent({
        type: "controlled",
        state,
        runId,
        processed: run.processed_count,
        total: run.product_urls.length,
        added: run.added_count,
        duplicates: run.duplicate_count,
        failed: run.failed_count,
        brandId: run.brand_id,
        hasMore: run.next_index < run.product_urls.length,
      });
      return;
    }
    const failedUrls = new Set(Array.isArray(run.failed_urls) ? run.failed_urls : []);
    const failureDetails = { ...(run.failure_details ?? {}) };
    let retryUrls = Array.isArray(run.retry_urls) ? run.retry_urls : [];
    let retryCursor = Number.isInteger(run.retry_cursor) ? run.retry_cursor : 0;
    if (retrying) {
      retryUrls = (retryUrls.length > 0
        ? retryUrls.slice(retryCursor)
        : run.product_urls.filter((url) => failedUrls.has(url)))
        .filter((url) => failedUrls.has(url) && isRetryableFailure(failureDetails[url]));
      retryCursor = 0;
    }
    const batch = retrying
      ? retryUrls.slice(retryCursor, retryCursor + perCall)
      : run.product_urls.slice(run.next_index, run.next_index + perCall);
    onEvent({
      type: "phase",
      phase: "extracting",
      message: retrying ? `Retrying ${batch.length} failed page(s)…` : `Extracting ${batch.length} product page(s)…`,
    });
    await recordBrandImportDiagnostic(runId, {
      stage: "extraction_batch_started",
      outcome: retrying ? "retry" : "processing",
      counts: { batch: batch.length, total: run.product_urls.length, retrying },
    });

    const existingProducts = await loadBrandCatalogueProducts(run.brand_id);
    const activeExistingProducts = existingProducts.filter((product) => !product.duplicate_of_id);
    const existingByUrl = new Map<string, Record<string, unknown>>();
    for (const product of activeExistingProducts) {
      for (const value of [product.source_url, product.canonical_url]) {
        const key = normalizedIdentityUrl(value as string | null);
        if (key) existingByUrl.set(key, product);
      }
    }
    const identityIndex = createProductIdentityIndex<CatalogueIdentityRecord>(
      activeExistingProducts as unknown as CatalogueIdentityRecord[],
      categoryFromProductUrl,
    );
    let identityQueue = Promise.resolve();
    const withIdentityLock = async <T>(callback: () => Promise<T>): Promise<T> => {
      const previous = identityQueue;
      let release!: () => void;
      identityQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await callback();
      } finally {
        release();
      }
    };

    let addedDelta = 0;
    let duplicatesDelta = 0;
    let processedInBatch = 0;
    let progressProcessed = run.processed_count;
    const attemptedUrls = new Set<string>();
    const listed = new Set<string>();
    const markProcessed = () => {
      processedInBatch++;
      progressProcessed = run.processed_count + processedInBatch;
    };

    const reportDuplicate = (
      product: Record<string, unknown>,
      url: string,
      reason: string,
      canonicalUrl?: string,
    ) => {
      attemptedUrls.add(url);
      duplicatesDelta++;
      failedUrls.delete(url);
      delete failureDetails[url];
      attemptedUrls.add(url);
      markProcessed();
      void recordBrandImportDiagnostic(runId, {
        stage: "product_extraction",
        outcome: "duplicate",
        url,
        canonicalUrl,
        reason,
      });
      if (product.brand_id === run.brand_id) {
        onEvent({
          type: "product",
          product: product as unknown as CatalogueProduct,
          processed: progressProcessed,
          total: run.product_urls.length,
          added: run.added_count + addedDelta,
          duplicates: run.duplicate_count + duplicatesDelta,
          failed: failedUrls.size,
        });
      }
    };

    const readRunControlState = async (): Promise<NonNullable<BrandImportRun["control_state"]>> => {
      const { data: control, error: controlError } = await supabase
        .from("library_import_runs")
        .select("control_state")
        .eq("id", run.id)
        .eq("project_id", projectId)
        .maybeSingle();
      if (controlError || !control) {
        throw new Error(controlError?.message ?? "Could not read the brand import control state.");
      }
      return (control.control_state as BrandImportRun["control_state"] | null) ?? "running";
    };

    await runPool(batch, 4, async (url) => {
      try {
        if (options?.signal?.aborted) {
          const error = new Error("Brand import was cancelled.");
          error.name = "AbortError";
          throw error;
        }
        const existing = existingByUrl.get(normalizedIdentityUrl(url) ?? url);
        if (existing) {
          reportDuplicate(
            existing as Record<string, unknown>,
            url,
            "Source URL already exists in the global brand catalogue.",
          );
        } else {
          const stagedProduct = run.staged_product_data?.[url];
          const extracted: ExtractedProductData = stagedProduct ?? await withOperationTimeout(
            (signal) => extractProductFromUrl(url, null, signal),
            PRODUCT_EXTRACTION_TIMEOUT_MS,
            `Product extraction timed out after ${PRODUCT_EXTRACTION_TIMEOUT_MS / 1000} seconds.`,
            options?.signal,
          );
          if (!extracted.name.trim()) throw new Error("Page did not contain a product name.");

          const canonicalUrl = extracted.canonicalUrl ?? extracted.resolvedUrl;
          const categoryHint = resolveProductCategoryHint(
            url,
            extracted.categoryHint,
            run.product_category_hints[url] ?? [],
            extracted.name,
            extracted.categoryHintSource === "source",
            extracted.categoryHintSource === "model_verified",
          );
          const categoryName = savedCategory(categoryHint, extracted.name, url)?.name ?? null;
          const images = extracted.imageUrls ?? [];
          const incoming: CatalogueIdentityRecord = {
            brand_id: run.brand_id,
            brand_name: run.brand_name,
            designer_name: extracted.designerName,
            name: extracted.name,
            category_name: categoryName,
            source_url: url,
            canonical_url: canonicalUrl,
            alternate_urls: extracted.alternateUrls,
            redirect_url: extracted.resolvedUrl !== url ? extracted.resolvedUrl : null,
            description: extracted.description,
            materials: extracted.materials,
            dimensions: extracted.dimensions,
            images,
            primary_image_url: images[0] ?? null,
            identity_attributes: extracted.identityAttributes,
          };

          await withIdentityLock(async () => {
            const exactOrCanonical =
              existingByUrl.get(normalizedIdentityUrl(url) ?? url) ??
              existingByUrl.get(normalizedIdentityUrl(canonicalUrl) ?? canonicalUrl ?? "");
            if (exactOrCanonical) {
              await registerProductIdentity(supabase, {
                entityKind: "catalogue",
                entityId: exactOrCanonical.id as string,
                brandId: run.brand_id,
                scopeId: null,
                product: incoming,
                sourceUrl: url,
                canonicalUrl,
              });
              reportDuplicate(
                exactOrCanonical,
                url,
                "The page URL or its declared canonical URL already exists in this brand catalogue.",
                canonicalUrl !== url ? canonicalUrl ?? undefined : undefined,
              );
              return;
            }

            const identityCandidates = identityIndex.findCandidates(incoming);
            const identityMatch = identityCandidates.find(({ resolution }) => resolution.decision === "auto_merge");
            const reviewCandidate = identityCandidates.find(({ resolution }) =>
              resolution.decision === "review" || resolution.decision === "related_variant");
            const reviewMatch = reviewCandidate ?? (identityMatch
              ? {
                  ...identityMatch,
                  resolution: { ...identityMatch.resolution, decision: "review" as const },
                }
              : undefined);

            const categoryId = categoryName ? await resolveCategory(categoryName) : null;
            const row = {
              brand_id: run.brand_id,
              brand_name: run.brand_name,
              brand_website_url: run.source_url,
              designer_name: extracted.designerName,
              name: extracted.name,
              slug: await uniqueCatalogueSlug(run.brand_id, extracted.name),
              source_url: url,
              canonical_url: canonicalUrl,
              identity_attributes: {
                ...extracted.identityAttributes,
                brandImportQa: {
                  imageLowConfidence: extracted.imagesLowConfidence,
                  extractedBrandName: extracted.brandName,
                  extractedCategory: extracted.categoryHint,
                  sourceCategory: extracted.sourceCategoryHint ??
                    run.product_category_hints[url]?.map((hint) => hint.name).join(" | ") ?? null,
                  productTypeEvidence: extracted.categoryEvidence ?? null,
                  resolvedCategory: categoryName,
                },
              },
              description: extracted.description ?? null,
              materials: extracted.materials ?? null,
              dimensions: extracted.dimensions ?? null,
              price_text: extracted.priceText ?? null,
              images,
              primary_image_url: images[0] ?? null,
              category_id: categoryId,
              category_name: categoryName,
              image_status: images.length > 0 ? "pending" : "missing",
              batch_intake_id: run.batch_intake_id ?? null,
              batch_intake_name: run.batch_intake_name ?? null,
            };
            const { data: saved, error } = await supabase
              .from("brand_catalogue_products")
              .upsert(row, { onConflict: "source_url", ignoreDuplicates: true })
              .select()
              .maybeSingle();
            if (error) throw new Error(error.message);
            if (!saved) {
              const prior = existingByUrl.get(normalizedIdentityUrl(url) ?? url);
              if (prior) {
                await registerProductIdentity(supabase, {
                  entityKind: "catalogue",
                  entityId: prior.id as string,
                  brandId: run.brand_id,
                  scopeId: null,
                  product: incoming,
                  sourceUrl: url,
                  canonicalUrl,
                });
              }
              duplicatesDelta++;
              void recordBrandImportDiagnostic(runId, {
                stage: "product_save",
                outcome: "duplicate",
                url,
                canonicalUrl: canonicalUrl !== url ? canonicalUrl ?? undefined : undefined,
                reason: "A catalogue record with this source URL already exists.",
              });
            } else {
              const registration = await registerProductIdentity(supabase, {
                entityKind: "catalogue",
                entityId: saved.id as string,
                brandId: run.brand_id,
                scopeId: null,
                product: incoming,
                sourceUrl: url,
                canonicalUrl,
              });
              let conflictReviewRecorded = false;
              if (registration.conflictEntityId && registration.conflictEntityId !== saved.id) {
                const { data: canonical, error: canonicalError } = await supabase
                  .from("brand_catalogue_products")
                  .select(CATALOGUE_IDENTITY_FIELDS)
                  .eq("id", registration.conflictEntityId)
                  .maybeSingle();
                if (canonicalError) throw new Error(canonicalError.message);
                if (canonical && registration.conflictKind === "catalogue") {
                  const resolution = resolveProductIdentity(incoming, canonical as CatalogueIdentityRecord);
                  await recordProductIdentityDecision(supabase, {
                    brandId: run.brand_id,
                    entityKind: "catalogue",
                    entityId: saved.id as string,
                    candidateEntityKind: "catalogue",
                    candidateEntityId: canonical.id as string,
                    resolution: { ...resolution, decision: "review" },
                    sourceContext: { sourceUrl: url, canonicalUrl, concurrencyConflict: registration.reason },
                  });
                  conflictReviewRecorded = true;
                }
              }

              addedDelta++;
              existingByUrl.set(normalizedIdentityUrl(url) ?? url, saved as Record<string, unknown>);
              if (canonicalUrl) existingByUrl.set(normalizedIdentityUrl(canonicalUrl) ?? canonicalUrl, saved as Record<string, unknown>);
              identityIndex.add(saved as unknown as CatalogueIdentityRecord);
              if (reviewMatch && !conflictReviewRecorded) {
                await recordProductIdentityDecision(supabase, {
                  brandId: run.brand_id,
                  entityKind: "catalogue",
                  entityId: saved.id as string,
                  candidateEntityKind: "catalogue",
                  candidateEntityId: reviewMatch.product.id as string,
                  resolution: reviewMatch.resolution,
                  sourceContext: { sourceUrl: url, canonicalUrl },
                });
              }
              void recordBrandImportDiagnostic(runId, {
                stage: "product_save",
                outcome: "added",
                productName: extracted.name,
                categoryName,
                sourceCategoryName: extracted.sourceCategoryHint,
                categoryEvidence: extracted.categoryEvidence,
                categoryRouteHint: categoryFromProductUrl(url),
                url,
                canonicalUrl: canonicalUrl !== url ? canonicalUrl ?? undefined : undefined,
                counts: { images: images.length },
              });
            }
            attemptedUrls.add(url);
            failedUrls.delete(url);
            delete failureDetails[url];
            markProcessed();
            if (saved) {
              onEvent({
                type: "product",
                product: saved as unknown as CatalogueProduct,
                processed: progressProcessed,
                total: run.product_urls.length,
                added: run.added_count + addedDelta,
                duplicates: run.duplicate_count + duplicatesDelta,
                failed: failedUrls.size,
              });
            }
          });
        }
      } catch (error) {
        if (options?.signal?.aborted) throw error;
        // A category page adds its products to the queue instead of becoming one.
        if (error instanceof ListingPageError && error.links.length > 0) {
          error.links.forEach((link) => listed.add(link));
          attemptedUrls.add(url);
          failedUrls.delete(url);
          delete failureDetails[url];
          markProcessed();
          return;
        }
        const reason = error instanceof Error ? error.message : String(error);
        const failureType = failureTypeFor(reason);
        attemptedUrls.add(url);
        failedUrls.add(url);
        failureDetails[url] = reason;
        void recordBrandImportDiagnostic(runId, {
          stage: "product_extraction",
          outcome: "failed",
          url,
          reason,
          failureType,
          retryable: failureType !== "not_found",
        });
        onEvent({
          type: "skip",
          url,
          reason,
          processed: progressProcessed,
          total: run.product_urls.length,
          added: run.added_count + addedDelta,
          duplicates: run.duplicate_count + duplicatesDelta,
          failed: failedUrls.size,
        });
      }
    }, async () => {
      if (options?.signal?.aborted) return false;
      return await readRunControlState() === "running";
    });

    const controlStateAtCheckpoint = await readRunControlState();
    let attemptedPrefix = 0;
    while (attemptedPrefix < batch.length && attemptedUrls.has(batch[attemptedPrefix])) {
      attemptedPrefix++;
    }
    const nextIndex = retrying ? run.next_index : run.next_index + attemptedPrefix;
    const retryNextCursor = retryCursor + attemptedPrefix;
    const retryHasMore = retrying && retryNextCursor < retryUrls.length;
    const queued = new Set(run.product_urls);
    const productUrls = [...run.product_urls, ...[...listed].filter((link) => !queued.has(link))].slice(0, 5000);
    const hasMore = retrying ? retryHasMore : nextIndex < productUrls.length;
    const settledControlState = hasMore
      ? controlStateAtCheckpoint === "pause_requested" ? "paused"
        : controlStateAtCheckpoint === "stop_requested" ? "stopped"
          : "running"
      : "running";
    const { data: updated, error: updateError } = await supabase
      .from("library_import_runs")
      .update({
        ...(productUrls.length > run.product_urls.length ? { product_urls: productUrls } : {}),
        next_index: nextIndex,
        failed_urls: [...failedUrls],
        failure_details: failureDetails,
        retry_urls: retryHasMore ? retryUrls : [],
        retry_cursor: retryHasMore ? retryNextCursor : 0,
        processed_count: run.processed_count + processedInBatch,
        added_count: run.added_count + addedDelta,
        duplicate_count: run.duplicate_count + duplicatesDelta,
        failed_count: failedUrls.size,
        status: hasMore ? "ready" : failedUrls.size > 0 ? "partial" : "complete",
        control_state: settledControlState,
        updated_at: new Date().toISOString(),
      })
      .eq("id", run.id)
      .eq("project_id", projectId)
      .select("*")
      .single();
    if (updateError || !updated) throw new Error(updateError?.message ?? "Could not save brand import progress.");

    const savedRun = updated as BrandImportRun;
    if (settledControlState === "paused" || settledControlState === "stopped") {
      const state = settledControlState;
      await recordBrandImportDiagnostic(runId, {
        stage: `run_${state}`,
        outcome: state,
        brandName: savedRun.brand_name,
        url: savedRun.source_url,
        counts: {
          processed: savedRun.processed_count,
          total: savedRun.product_urls.length,
          added: savedRun.added_count,
          duplicates: savedRun.duplicate_count,
          failed: savedRun.failed_count,
          nextIndex: savedRun.next_index,
        },
      });
      onEvent({
        type: "controlled",
        state,
        runId: savedRun.id,
        processed: savedRun.processed_count,
        total: savedRun.product_urls.length,
        added: savedRun.added_count,
        duplicates: savedRun.duplicate_count,
        failed: savedRun.failed_count,
        brandId: savedRun.brand_id,
        hasMore,
      });
      return;
    }
    await recordBrandImportDiagnostic(runId, {
      stage: "extraction_batch_finished",
      outcome: hasMore ? "continuation_available" : savedRun.failed_count > 0 ? "partial" : "complete",
      counts: {
        processed: savedRun.processed_count,
        attemptedInBatch: batch.length,
        successfulInBatch: processedInBatch,
        total: savedRun.product_urls.length,
        added: savedRun.added_count,
        duplicates: savedRun.duplicate_count,
        failed: savedRun.failed_count,
        hasMore,
        retrying,
      },
    });
    const { data: currentBrand, error: brandError } = await supabase
      .from("brands")
      .select("id")
      .eq("id", savedRun.brand_id)
      .eq("project_id", projectId)
      .maybeSingle();
    if (brandError) throw new Error(brandError.message);
    if (!currentBrand) throw new Error("The brand linked to this import run no longer exists.");
    onEvent({
      type: "done",
      runId: savedRun.id,
      processed: savedRun.processed_count,
      total: savedRun.product_urls.length,
      added: savedRun.added_count,
      duplicates: savedRun.duplicate_count,
      failed: savedRun.failed_count,
      brandId: savedRun.brand_id,
      hasMore,
      retrying,
      truncated: savedRun.discovery_truncated,
    });
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    const message = /retry_urls|retry_cursor/i.test(rawMessage) && /column|schema cache|schema/i.test(rawMessage)
      ? "Brand import retry state requires migration 0018. Apply supabase/migrations/0018_brand_import_retry_batches.sql to the configured Supabase database."
      : rawMessage;
    await recordBrandImportDiagnostic(runId, {
      stage: "run_error",
      outcome: "failed",
      url: brandUrl,
      reason: message,
    });
    onEvent({ type: "error", message });
  }
}

/**
 * Copies selected brand catalogue products into a project's products table.
 */
export async function selectCatalogueProducts(
  projectId: string,
  brandCatalogueProductIds: string[]
): Promise<{ added: number; duplicates: number }> {
  const supabase = getSupabaseAdmin();

  const { data: items } = await supabase
    .from("brand_catalogue_products")
    .select("*")
    .in("id", brandCatalogueProductIds);

  const activeItems = (items ?? []).filter((item) => !item.duplicate_of_id);
  if (activeItems.length === 0) return { added: 0, duplicates: 0 };

  const sourceUrls = activeItems.map((p) => p.source_url as string).filter(Boolean);
  const { data: existing } = await supabase
    .from("products")
    .select("source_url")
    .eq("project_id", projectId)
    .in("source_url", sourceUrls);
  const existingSet = new Set((existing ?? []).map((p) => p.source_url as string));

  const toInsert = activeItems.filter((p) => !existingSet.has(p.source_url as string));
  const duplicates = activeItems.length - toInsert.length;

  if (toInsert.length === 0) return { added: 0, duplicates };

  const rows = await Promise.all(toInsert.map(async (p) => ({
    project_id: projectId,
    brand_id: p.brand_id as string,
    name: p.name as string,
    slug: `${slugify(p.name as string)}-${nanoid(6)}`,
    source_url: p.source_url as string,
    description: p.description as string | null,
    materials: p.materials as string | null,
    dimensions: p.dimensions as string | null,
    price_text: p.price_text as string | null,
    category_id: p.category_id as string | null,
    designer_id: await resolveDesigner(p.designer_name as string | null),
    status: "published",
    extraction_status: "complete",
  })));

  const { data: inserted, error } = await supabase
    .from("products")
    .insert(rows)
    .select("id, source_url");

  if (error || !inserted) return { added: 0, duplicates };

  const { error: referenceError } = await supabase
    .from("project_products")
    .upsert(
      inserted.map((product) => ({ project_id: projectId, product_id: product.id as string })),
      { onConflict: "project_id,product_id", ignoreDuplicates: true },
    );
  if (referenceError) {
    await supabase.from("products").delete().in("id", inserted.map((product) => product.id as string));
    throw new Error(referenceError.message);
  }

  // Insert images for each newly added product
  const imageInserts: {
    product_id: string;
    original_url: string;
    is_primary: boolean;
    status: string;
    storage_path?: string | null;
    public_url?: string | null;
  }[] = [];
  const sourceByUrl = new Map(activeItems.map((item) => [item.source_url as string, item]));
  for (const product of inserted) {
    const src = sourceByUrl.get(product.source_url as string);
    if (!src) continue;
    const imageCandidates = getBrandCatalogueImageCandidates(src);
    const storedImage = getStoredBrandCatalogueImage(src);
    for (let i = 0; i < imageCandidates.length; i++) {
      imageInserts.push({
        product_id: product.id as string,
        original_url: imageCandidates[i],
        is_primary: i === 0,
        ...(i === 0 && storedImage
          ? {
              storage_path: storedImage.storage_path,
              public_url: storedImage.public_url,
              status: "stored",
            }
          : { status: "pending" }),
      });
    }
  }

  if (imageInserts.length > 0) {
    const { error: imageError } = await supabase.from("product_images").insert(imageInserts);
    if (imageError) {
      await supabase.from("products").delete().in("id", inserted.map((product) => product.id as string));
      throw new Error(imageError.message);
    }
  }

  return { added: inserted.length, duplicates };
}

/** Fetches all brand catalogue products for a given brand. */
export async function getBrandCatalogue(brandId: string): Promise<CatalogueProduct[]> {
  const supabase = getSupabaseAdmin();
  const { data } = await supabase
    .from("brand_catalogue_products")
    .select("*")
    .eq("brand_id", brandId)
    .order("name");
  return (data ?? []) as unknown as CatalogueProduct[];
}
