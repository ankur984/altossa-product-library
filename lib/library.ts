import { nanoid } from "nanoid";
import { extractProductFromUrl } from "@/lib/extraction";
import { crawlBrandCatalogue } from "@/lib/bulk/brandCrawl";
import { renderCatalogueListings } from "@/lib/bulk/renderedListing";
import { isProductPageUrl } from "@/lib/bulk/discoverLinks";
import { classifyFromPath, classifyFromSignals } from "@/lib/bulk/classify";
import { fetchPageSignals, hasUsableSignal } from "@/lib/pageSignals";
import { findAndUploadImage } from "@/lib/images";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { resolveCategory } from "@/lib/catalog";
import { config } from "@/lib/config";
import { slugify } from "@/lib/slug";
import type { ExtractedProductData } from "@/lib/types";
import { createProductIdentityIndex, resolveProductIdentity, type ProductIdentityRecord } from "@/lib/bulk/productDuplicateIdentity";
import {
  loadCatalogueIdentityIndex,
  recordProductIdentityDecision,
  registerProductIdentity,
} from "@/lib/bulk/productIdentityPersistence";
import {
  mergeProductCategoryHints,
  savedCategory,
  parseProductCategoryHints,
  resolveProductCategoryHint,
  type ProductCategoryHintsByProduct,
} from "@/lib/productCategory";
import { brandNameFromUrl, resolveCanonicalBrandName } from "@/lib/brandIdentity";
import { ListingPageError } from "@/lib/listingPage";
import { afterBatch, isJobActive, type LibraryJob } from "@/lib/libraryJob";

const DISCOVERY_PAGE_SIZE = 1000;
const IMPORT_BATCH_SIZE = 12;
const PRODUCT_TIMEOUT_MS = 75_000;

export interface LibraryRun {
  id: string;
  source_url: string;
  brand_name: string | null;
  product_urls: string[];
  product_category_hints: ProductCategoryHintsByProduct;
  failed_urls: string[];
  discovery_truncated: boolean;
  next_index: number;
  processed_count: number;
  added_count: number;
  duplicate_count: number;
  failed_count: number;
  status: "ready" | "complete" | "failed";
  control_state: string | null;
  updated_at: string;
  failure_details: Record<string, unknown>;
}

export interface LibraryBatchResult {
  run: LibraryRun;
  added: number;
  duplicates: number;
  failed: number;
  imageFailures: number;
  hasMore: boolean;
}

export async function getLibraryRun(runId: string): Promise<LibraryRun> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.from("library_import_runs").select("*").eq("id", runId).maybeSingle();
  if (error || !data) throw new Error(error?.message ?? "Library import run not found.");
  return asRun(data as Record<string, unknown>);
}

function asRun(row: Record<string, unknown>): LibraryRun {
  return {
    id: row.id as string,
    source_url: row.source_url as string,
    brand_name: (row.brand_name as string | null) ?? null,
    product_urls: Array.isArray(row.product_urls) ? row.product_urls as string[] : [],
    product_category_hints: parseProductCategoryHints(row.product_category_hints),
    failed_urls: Array.isArray(row.failed_urls) ? row.failed_urls as string[] : [],
    discovery_truncated: Boolean(row.discovery_truncated),
    next_index: Number(row.next_index ?? 0),
    processed_count: Number(row.processed_count ?? 0),
    added_count: Number(row.added_count ?? 0),
    duplicate_count: Number(row.duplicate_count ?? 0),
    failed_count: Number(row.failed_count ?? 0),
    status: row.status as LibraryRun["status"],
    control_state: (row.control_state as string | null) ?? null,
    updated_at: row.updated_at as string,
    failure_details: (row.failure_details as Record<string, unknown> | null) ?? {},
  };
}

/** Records the import at once; the website itself is read by the background job. */
export async function createLibraryRun(sourceUrl: string): Promise<LibraryRun> {
  const trimmedUrl = sourceUrl.trim();
  const normalizedInput = /^[a-z][a-z\d+.-]*:\/\//i.test(trimmedUrl) ? trimmedUrl : `https://${trimmedUrl}`;
  const parsed = new URL(normalizedInput);
  if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new Error("Enter a public http or https website URL.");
  }
  parsed.hash = "";

  const { data, error } = await getSupabaseAdmin()
    .from("library_import_runs")
    .insert({ source_url: parsed.toString(), status: "ready", control_state: "running" })
    .select("*")
    .single();
  if (error || !data) throw new Error(error?.message ?? "Could not start the Library import.");
  return asRun(data as Record<string, unknown>);
}

async function discoverLibraryRun(run: LibraryRun): Promise<void> {
  const url = run.source_url;
  const parsed = new URL(url);
  const homepage = await fetchPageSignals(url).catch(() => null);
  const isIndividualProduct =
    isProductPageUrl(url) ||
    classifyFromPath(url) === "product" ||
    (homepage ? classifyFromSignals(url, homepage) === "product" : false);
  const identityUrl = isIndividualProduct ? parsed.origin : url;
  const identityHomepage = isIndividualProduct
    ? await fetchPageSignals(identityUrl).catch(() => null)
    : homepage;
  const brandName = await resolveCanonicalBrandName(
    identityUrl,
    identityHomepage,
    (candidateUrl) => fetchPageSignals(candidateUrl).catch(() => null),
  );

  let productUrls: string[];
  let productCategoryHints: ProductCategoryHintsByProduct = {};
  let discoveryTruncated = false;
  if (isIndividualProduct) {
    productUrls = [homepage?.canonicalUrl ?? url];
  } else {
    const crawl = await crawlBrandCatalogue(
      url,
      homepage && hasUsableSignal(homepage) ? homepage : null,
      undefined,
      {
        maxProducts: DISCOVERY_PAGE_SIZE,
        maxCollections: 60,
        renderedListingFetcher: renderCatalogueListings,
      },
    );
    productUrls = crawl.productUrls;
    productCategoryHints = crawl.categoryHintsByProduct;
    discoveryTruncated = crawl.stats.truncated;
  }

  if (productUrls.length === 0) {
    throw new Error("No individual product pages were discovered. Try a product URL or retry after the site catalogue becomes available.");
  }

  await updateRun(run.id, {
    brand_name: brandName,
    product_urls: productUrls,
    product_category_hints: productCategoryHints,
    discovery_truncated: discoveryTruncated,
  });
}

async function updateRun(runId: string, values: Record<string, unknown>): Promise<void> {
  const { error } = await getSupabaseAdmin()
    .from("library_import_runs")
    .update({ ...values, updated_at: new Date().toISOString() })
    .eq("id", runId);
  if (error) throw new Error(error.message);
}

/** Marks an idle run as taken by a new job. False when a job is already working on it. */
export async function claimLibraryRun(runId: string): Promise<boolean> {
  const run = await getLibraryRun(runId);
  if (isJobActive(run)) return false;
  const { data, error } = await getSupabaseAdmin()
    .from("library_import_runs")
    .update({ control_state: "running", failure_details: {}, updated_at: new Date().toISOString() })
    .eq("id", runId)
    .eq("updated_at", run.updated_at)
    .select("id");
  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

export async function requestLibraryStop(runId: string): Promise<void> {
  const { error } = await getSupabaseAdmin()
    .from("library_import_runs")
    .update({ control_state: "stop_requested" })
    .eq("id", runId)
    .eq("control_state", "running");
  if (error) throw new Error(error.message);
}

export async function failLibraryRun(runId: string, message: string): Promise<void> {
  const run = await getLibraryRun(runId);
  await updateRun(runId, {
    control_state: "paused",
    failure_details: { job: message.replace(/^[A-Za-z]*Error: /, "") },
    ...(run.product_urls.length === 0 ? { status: "failed" } : {}),
  });
}

/** One step of a background import. Returns the next step, or null when there is nothing left. */
export async function runLibraryJob(runId: string, job: LibraryJob): Promise<LibraryJob | null> {
  const run = await getLibraryRun(runId);
  if (run.control_state === "stop_requested") {
    await updateRun(runId, { control_state: "stopped" });
    return null;
  }
  if (run.control_state !== "running") return null;
  await updateRun(runId, {});

  if (job.action === "start") {
    if (run.product_urls.length === 0) await discoverLibraryRun(run);
    return { action: "process" };
  }
  if (job.action === "discover_more") {
    await continueLibraryDiscovery(runId);
    return { action: "process" };
  }
  const retryFailed = job.action === "retry_failed";
  const current = retryFailed
    ? { ...job, retryBatches: job.retryBatches ?? Math.ceil(run.failed_urls.length / IMPORT_BATCH_SIZE) }
    : job;
  const { run: updated } = await processLibraryBatch(runId, { retryFailed });
  const next = afterBatch(current, {
    nextIndex: updated.next_index,
    discovered: updated.product_urls.length,
    discoveryTruncated: updated.discovery_truncated,
    failed: updated.failed_urls.length,
  });
  if (!next) await updateRun(runId, { control_state: "paused" });
  return next;
}

/** Imports still working, plus the most recent one from the last day. */
export async function listLibraryRuns(): Promise<LibraryRun[]> {
  const { data, error } = await getSupabaseAdmin()
    .from("library_import_runs")
    .select("*")
    .is("project_id", null)
    .is("brand_id", null)
    .order("updated_at", { ascending: false })
    .limit(10);
  if (error) throw new Error(error.message);
  const recent = Date.now() - 24 * 60 * 60_000;
  return (data ?? []).map((row) => asRun(row as Record<string, unknown>))
    .filter((run, index) => isJobActive(run) || (index === 0 && Date.parse(run.updated_at) > recent));
}

async function saveLibraryProduct(
  url: string,
  fallbackBrand: string | null,
  identityIndex: ReturnType<typeof createProductIdentityIndex>,
  collectionHints: ProductCategoryHintsByProduct[string] = [],
): Promise<"added" | "duplicate" | "failed" | "image_failed"> {
  const supabase = getSupabaseAdmin();
  const { data: existing, error: existingError } = await supabase
    .from("brand_catalogue_products")
    .select("id, brand_id, brand_name, category_id, category_name, source_url, canonical_url, identity_attributes")
    .eq("source_url", url)
    .maybeSingle();
  if (existingError) throw new Error(existingError.message);
  if (existing) {
    await registerProductIdentity(supabase, {
      entityKind: "catalogue",
      entityId: existing.id as string,
      brandId: existing.brand_id as string | null,
      scopeId: null,
      product: {
        id: existing.id as string,
        brand_id: existing.brand_id as string | null,
        brand_name: existing.brand_name as string | null,
        name: "",
        source_url: url,
        canonical_url: existing.canonical_url as string | null,
        identity_attributes: existing.identity_attributes as ProductIdentityRecord["identity_attributes"],
      },
      sourceUrl: url,
      canonicalUrl: existing.canonical_url as string | null,
    });
    const categoryHint = resolveProductCategoryHint(url, existing.category_name as string | null, collectionHints);
    const currentCategory = (existing.category_name as string | null)?.toLowerCase();
    if (categoryHint && categoryHint.slug !== "other" &&
      (!existing.category_id || currentCategory === "other" ||
        (collectionHints.length > 0 && slugify(currentCategory ?? "") !== categoryHint.slug))) {
      const categoryId = await resolveCategory(categoryHint.name);
      const { error } = await supabase
        .from("brand_catalogue_products")
        .update({ category_id: categoryId, category_name: categoryHint.name })
        .eq("id", existing.id);
      if (error) throw new Error(error.message);
    }
    return "duplicate";
  }

  const extracted: ExtractedProductData = await extractProductFromUrl(url, null, AbortSignal.timeout(PRODUCT_TIMEOUT_MS));
  if (!extracted.name.trim()) throw new Error("Page did not contain a product name.");

  const brandName = fallbackBrand || extracted.brandName?.trim() || brandNameFromUrl(url);
  const categoryHint = savedCategory(
    resolveProductCategoryHint(url, extracted.categoryHint, collectionHints, extracted.name) ??
      (extracted.categoryHint ? { slug: extracted.categoryHint, name: extracted.categoryHint } : null),
    extracted.name,
    url,
  );
  const categoryId = categoryHint ? await resolveCategory(categoryHint.name) : null;
  const baseSlug = slugify(`${brandName} ${extracted.name}`) || "product";
  const slug = `${baseSlug}-${nanoid(6)}`;
  const canonicalUrl = extracted.canonicalUrl ?? extracted.resolvedUrl;
  const incoming: ProductIdentityRecord = {
    brand_id: null,
    brand_name: brandName,
    designer_name: extracted.designerName,
    name: extracted.name,
    category_name: categoryHint?.name ?? null,
    source_url: url,
    canonical_url: canonicalUrl,
    alternate_urls: extracted.alternateUrls,
    redirect_url: extracted.resolvedUrl !== url ? extracted.resolvedUrl : null,
    description: extracted.description,
    materials: extracted.materials,
    dimensions: extracted.dimensions,
    images: extracted.imageUrls,
    identity_attributes: extracted.identityAttributes,
  };
  const candidates = identityIndex.findCandidates(incoming);
  const automaticMatch = candidates.find(({ resolution }) => resolution.decision === "auto_merge");
  const reviewMatch = candidates.find(({ resolution }) =>
    resolution.decision === "review" || resolution.decision === "related_variant");
  if (automaticMatch) {
    await registerProductIdentity(supabase, {
      entityKind: "catalogue",
      entityId: automaticMatch.product.id as string,
      brandId: automaticMatch.product.brand_id as string | null,
      scopeId: null,
      product: incoming,
      sourceUrl: url,
      canonicalUrl,
    });
    await recordProductIdentityDecision(supabase, {
      brandId: automaticMatch.product.brand_id as string | null,
      entityKind: "catalogue",
      entityId: automaticMatch.product.id as string,
      candidateEntityKind: "catalogue",
      candidateEntityId: automaticMatch.product.id as string,
      resolution: automaticMatch.resolution,
      sourceContext: { sourceUrl: url, canonicalUrl },
    });
    return "duplicate";
  }
  const row = {
    brand_id: null,
    brand_name: brandName,
    brand_website_url: (() => {
      try { return new URL(url).origin; } catch { return null; }
    })(),
    designer_name: extracted.designerName,
    name: extracted.name,
    slug,
    source_url: url,
    canonical_url: canonicalUrl,
    identity_attributes: extracted.identityAttributes,
    description: extracted.description,
    materials: extracted.materials,
    dimensions: extracted.dimensions,
    price_text: extracted.priceText,
    images: extracted.imageUrls,
    primary_image_url: extracted.imageUrls[0] ?? null,
    category_id: categoryId,
    category_name: categoryHint?.name ?? null,
    image_status: extracted.imageUrls.length > 0 ? "pending" : "missing",
  };
  const { data: saved, error: saveError } = await supabase
    .from("brand_catalogue_products")
    .upsert(row, { onConflict: "source_url", ignoreDuplicates: true })
    .select("*")
    .maybeSingle();
  if (saveError) throw new Error(saveError.message);
  if (!saved) {
    const { data: prior, error: priorError } = await supabase
      .from("brand_catalogue_products")
      .select("id, brand_id, brand_name, canonical_url, identity_attributes")
      .eq("source_url", url)
      .maybeSingle();
    if (priorError) throw new Error(priorError.message);
    if (prior) {
      await registerProductIdentity(supabase, {
        entityKind: "catalogue",
        entityId: prior.id as string,
        brandId: prior.brand_id as string | null,
        scopeId: null,
        product: incoming,
        sourceUrl: url,
        canonicalUrl,
      });
    }
    return "duplicate";
  }

  const registration = await registerProductIdentity(supabase, {
    entityKind: "catalogue",
    entityId: saved.id as string,
    brandId: null,
    scopeId: null,
    product: incoming,
    sourceUrl: url,
    canonicalUrl,
  });
  if (registration.conflictEntityId && registration.conflictEntityId !== saved.id &&
    registration.conflictKind === "catalogue") {
    const { data: canonical, error: canonicalError } = await supabase
      .from("brand_catalogue_products")
      .select("id, brand_id, brand_name, designer_name, name, category_name, source_url, canonical_url, identity_attributes, description, materials, dimensions, images, primary_image_url")
      .eq("id", registration.conflictEntityId)
      .maybeSingle();
    if (canonicalError) throw new Error(canonicalError.message);
    if (canonical) {
      const resolution = resolveProductIdentity(incoming, canonical as ProductIdentityRecord);
      if (resolution.decision === "auto_merge") {
        await registerProductIdentity(supabase, {
          entityKind: "catalogue",
          entityId: canonical.id as string,
          brandId: canonical.brand_id as string | null,
          scopeId: null,
          product: incoming,
          sourceUrl: url,
          canonicalUrl,
        });
        const { error: deleteError } = await supabase
          .from("brand_catalogue_products")
          .delete()
          .eq("id", saved.id);
        if (deleteError) throw new Error(deleteError.message);
        await recordProductIdentityDecision(supabase, {
          brandId: canonical.brand_id as string | null,
          entityKind: "catalogue",
          entityId: canonical.id as string,
          candidateEntityKind: "catalogue",
          candidateEntityId: canonical.id as string,
          resolution,
          sourceContext: { sourceUrl: url, canonicalUrl, concurrencyConflict: registration.reason },
        });
        return "duplicate";
      }
      await recordProductIdentityDecision(supabase, {
        brandId: canonical.brand_id as string | null,
        entityKind: "catalogue",
        entityId: saved.id as string,
        candidateEntityKind: "catalogue",
        candidateEntityId: canonical.id as string,
        resolution: resolution.decision === "distinct"
          ? { ...resolution, decision: "review", reason: `Database identity claim conflicted (${registration.reason}); kept both records for review. ${resolution.reason}` }
          : resolution,
        sourceContext: { sourceUrl: url, canonicalUrl, concurrencyConflict: registration.reason },
      });
    }
  } else if (reviewMatch) {
    await recordProductIdentityDecision(supabase, {
      brandId: null,
      entityKind: "catalogue",
      entityId: saved.id as string,
      candidateEntityKind: "catalogue",
      candidateEntityId: reviewMatch.product.id as string,
      resolution: reviewMatch.resolution,
      sourceContext: { sourceUrl: url, canonicalUrl },
    });
  }
  identityIndex.add(saved as ProductIdentityRecord);

  if (extracted.imageUrls.length === 0) return "added";
  const markImageFailed = async () => {
    const { error } = await supabase
      .from("brand_catalogue_products")
      .update({ image_status: "failed" })
      .eq("id", saved.id);
    if (error) throw new Error(error.message);
  };
  let image: Awaited<ReturnType<typeof findAndUploadImage>>;
  try {
    image = await findAndUploadImage(
      `library/${saved.id}`,
      extracted.imageUrls,
      { validateWithVision: extracted.imagesLowConfidence },
    );
  } catch {
    await markImageFailed();
    return "image_failed";
  }
  if (!image) {
    await markImageFailed();
    return "image_failed";
  }
  const { error: imageError } = await supabase
    .from("brand_catalogue_products")
    .update({
      image_storage_path: image.storagePath,
      image_public_url: image.publicUrl,
      image_status: "stored",
      identity_attributes: image.perceptualHash
        ? {
            ...extracted.identityAttributes,
            imageHashes: [...new Set([...(extracted.identityAttributes.imageHashes ?? []), image.perceptualHash])],
          }
        : extracted.identityAttributes,
    })
    .eq("id", saved.id);
  if (imageError) throw new Error(imageError.message);
  if (image.perceptualHash) {
    const savedIdentity = {
      ...extracted.identityAttributes,
      imageHashes: [...new Set([...(extracted.identityAttributes.imageHashes ?? []), image.perceptualHash])],
    };
    identityIndex.add({ ...incoming, identity_attributes: savedIdentity, id: saved.id as string });
  }
  return "added";
}

export async function continueLibraryDiscovery(runId: string): Promise<LibraryRun> {
  const supabase = getSupabaseAdmin();
  const run = await getLibraryRun(runId);
  if (!run.discovery_truncated) return run;

  const pageSize = Math.min(DISCOVERY_PAGE_SIZE, 5000 - run.product_urls.length);
  if (pageSize <= 0) throw new Error("The discovery limit has been reached. Start another targeted import to continue.");

  const homepage = await fetchPageSignals(run.source_url).catch(() => null);
  const crawl = await crawlBrandCatalogue(
    run.source_url,
    homepage && hasUsableSignal(homepage) ? homepage : null,
    undefined,
    {
      maxProducts: run.product_urls.length + pageSize,
      maxCollections: Math.min(500, 60 + Math.floor(run.product_urls.length / DISCOVERY_PAGE_SIZE) * 60),
      renderedListingFetcher: renderCatalogueListings,
    },
  );
  const seen = new Set(run.product_urls);
  const nextUrls = crawl.productUrls.filter((url) => !seen.has(url));

  const { data: updated, error: updateError } = await supabase
    .from("library_import_runs")
    .update({
      product_urls: [...run.product_urls, ...nextUrls],
      product_category_hints: mergeProductCategoryHints(
        run.product_category_hints,
        crawl.categoryHintsByProduct,
      ),
      // A pass that adds nothing ends discovery, so it is not offered again and again.
      discovery_truncated: nextUrls.length > 0 && crawl.stats.truncated,
      status: nextUrls.length > 0 ? "ready" : "complete",
      updated_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .select("*")
    .single();
  if (updateError || !updated) throw new Error(updateError?.message ?? "Could not continue catalogue discovery.");
  return asRun(updated as Record<string, unknown>);
}

export async function processLibraryBatch(
  runId: string,
  options: { retryFailed?: boolean } = {},
): Promise<LibraryBatchResult> {
  const supabase = getSupabaseAdmin();
  const run = await getLibraryRun(runId);
  const retrying = options.retryFailed === true;
  const batch = retrying
    ? run.failed_urls.slice(0, IMPORT_BATCH_SIZE)
    : run.product_urls.slice(run.next_index, run.next_index + IMPORT_BATCH_SIZE);
  if (batch.length === 0) return { run, added: 0, duplicates: 0, failed: 0, imageFailures: 0, hasMore: false };

  const failedUrls = new Set(retrying ? run.failed_urls.filter((url) => !batch.includes(url)) : run.failed_urls);
  const identityIndex = await loadCatalogueIdentityIndex(supabase);
  let added = 0;
  let duplicates = 0;
  let failed = 0;
  let imageFailures = 0;
  let next = 0;
  const listed = new Set<string>();

  const worker = async () => {
    for (;;) {
      const index = next++;
      if (index >= batch.length) return;
      const url = batch[index];
      try {
        const result = await saveLibraryProduct(
          url,
          run.brand_name,
          identityIndex,
          run.product_category_hints[url] ?? [],
        );
        if (result === "added") added++;
        if (result === "duplicate") duplicates++;
        if (result === "image_failed") {
          added++;
          imageFailures++;
        }
        failedUrls.delete(url);
      } catch (error) {
        // A category page adds its products to the queue instead of becoming one.
        if (error instanceof ListingPageError && error.links.length > 0) {
          error.links.forEach((link) => listed.add(link));
          failedUrls.delete(url);
        } else {
          failed++;
          failedUrls.add(url);
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, batch.length) }, worker));

  const nextIndex = retrying ? run.next_index : run.next_index + batch.length;
  const queued = new Set(run.product_urls);
  const productUrls = [...run.product_urls, ...[...listed].filter((link) => !queued.has(link))].slice(0, 5000);
  const status = nextIndex >= productUrls.length ? "complete" : "ready";
  const { data: updated, error: updateError } = await supabase
    .from("library_import_runs")
    .update({
      product_urls: productUrls,
      next_index: nextIndex,
      failed_urls: [...failedUrls],
      processed_count: retrying ? run.processed_count : run.processed_count + batch.length,
      added_count: run.added_count + added,
      duplicate_count: run.duplicate_count + duplicates,
      failed_count: failedUrls.size,
      status,
      updated_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .select("*")
    .single();
  if (updateError || !updated) throw new Error(updateError?.message ?? "Could not update Library import progress.");
  const updatedRun = asRun(updated as Record<string, unknown>);
  return {
    run: updatedRun,
    added,
    duplicates,
    failed,
    imageFailures,
    hasMore: updatedRun.next_index < updatedRun.product_urls.length,
  };
}

export async function getLibraryProducts(opts: {
  q?: string;
  brand?: string;
  category?: string;
  limit?: number;
  offset?: number;
}) {
  const supabase = getSupabaseAdmin();
  const requestedLimit = Number.isFinite(opts.limit) ? Math.trunc(opts.limit as number) : 60;
  const requestedOffset = Number.isFinite(opts.offset) ? Math.trunc(opts.offset as number) : 0;
  const limit = Math.min(100, Math.max(1, requestedLimit));
  const offset = Math.max(0, requestedOffset);
  let query = supabase
    .from("brand_catalogue_products")
    .select("*, category:categories(name, slug)", { count: "exact" })
    .order("brand_name")
    .order("name")
    .range(offset, offset + limit - 1);
  if (opts.brand) query = query.eq("brand_name", opts.brand);
  if (opts.category) query = query.eq("category_name", opts.category);
  const search = opts.q?.trim().replace(/[(),.%\\"']/g, " ").slice(0, 100);
  if (search) query = query.or(`name.ilike.%${search}%,brand_name.ilike.%${search}%,category_name.ilike.%${search}%`);

  const [{ data: products, error: productsError, count }, { data: brandRows, error: brandsError }, { data: categories, error: categoriesError }] =
    await Promise.all([
      query,
      supabase.from("brand_catalogue_products").select("brand_name").not("brand_name", "is", null).order("brand_name").limit(5000),
      supabase.from("categories").select("name, slug").order("sort_order"),
    ]);
  if (productsError) throw new Error(productsError.message);
  if (brandsError) throw new Error(brandsError.message);
  if (categoriesError) throw new Error(categoriesError.message);

  const brands = [...new Set((brandRows ?? []).map((row) => row.brand_name as string).filter(Boolean))];
  return { products: products ?? [], total: count ?? 0, brands, categories: categories ?? [] };
}

export async function deleteCatalogueProducts(opts: {
  productIds?: string[];
  brandId?: string;
  brandName?: string;
}): Promise<{ deleted: number; imageCleanupWarning?: string }> {
  const productIds = opts.productIds;
  const brandId = opts.brandId?.trim();
  const brandName = opts.brandName?.trim();
  const hasProductIds = Array.isArray(productIds) && productIds.length > 0;
  const hasBrandId = Boolean(brandId);
  const hasBrandName = Boolean(brandName);
  if ((!hasProductIds && !hasBrandId && !hasBrandName) ||
    (hasBrandName && (hasProductIds || hasBrandId)) ||
    (productIds && !productIds.length)) {
    throw new Error("Provide either product IDs, a brand ID, or a brand name to delete.");
  }
  if (productIds && productIds.length > 500) {
    throw new Error("Delete up to 500 selected products at a time.");
  }

  const supabase = getSupabaseAdmin();
  const pageSize = 1000;
  const matched: { id: string; image_storage_path: string | null }[] = [];
  let offset = 0;
  for (;;) {
    let query = supabase
      .from("brand_catalogue_products")
      .select("id, image_storage_path")
      .order("id")
      .range(offset, offset + pageSize - 1);
    if (productIds?.length) query = query.in("id", productIds);
    if (brandId) query = query.eq("brand_id", brandId);
    if (brandName) query = query.eq("brand_name", brandName);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    matched.push(...(data ?? []) as { id: string; image_storage_path: string | null }[]);
    if (!data || data.length < pageSize || hasProductIds) break;
    offset += pageSize;
  }
  if (matched.length === 0) return { deleted: 0 };

  let deletion = supabase.from("brand_catalogue_products").delete({ count: "exact" });
  if (productIds?.length) deletion = deletion.in("id", productIds);
  if (brandId) deletion = deletion.eq("brand_id", brandId);
  if (brandName) deletion = deletion.eq("brand_name", brandName);
  const { count, error: deleteError } = await deletion;
  if (deleteError) throw new Error(deleteError.message);

  const storagePaths = [...new Set(matched.map((row) => row.image_storage_path).filter((path): path is string => Boolean(path)))];
  if (storagePaths.length === 0) return { deleted: count ?? matched.length };

  const referencedPaths = new Set<string>();
  for (let index = 0; index < storagePaths.length; index += 100) {
    const batch = storagePaths.slice(index, index + 100);
    const [projectReferences, catalogueReferences] = await Promise.all([
      supabase.from("product_images").select("storage_path").in("storage_path", batch),
      supabase.from("brand_catalogue_products").select("image_storage_path").in("image_storage_path", batch),
    ]);
    if (projectReferences.error || catalogueReferences.error) {
      const referenceError = (projectReferences.error ?? catalogueReferences.error)?.message ?? "Unknown database error.";
      return {
        deleted: count ?? matched.length,
        imageCleanupWarning: `Products were deleted, but stored images were retained because image references could not be checked: ${referenceError}`,
      };
    }
    (projectReferences.data ?? []).forEach((row) => referencedPaths.add(row.storage_path as string));
    (catalogueReferences.data ?? []).forEach((row) => referencedPaths.add(row.image_storage_path as string));
  }
  const orphanedPaths = storagePaths.filter((path) => !referencedPaths.has(path));
  if (orphanedPaths.length === 0) return { deleted: count ?? matched.length };

  const cleanupErrors: string[] = [];
  for (let index = 0; index < orphanedPaths.length; index += 100) {
    const { error: storageError } = await supabase.storage
      .from(config.storage.bucket)
      .remove(orphanedPaths.slice(index, index + 100));
    if (storageError) cleanupErrors.push(storageError.message);
  }
  return {
    deleted: count ?? matched.length,
    ...(cleanupErrors.length
      ? { imageCleanupWarning: `Products were deleted, but some stored images could not be removed: ${cleanupErrors.join("; ")}` }
      : {}),
  };
}
