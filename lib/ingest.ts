import { nanoid } from "nanoid";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { extractProductFromUrl } from "@/lib/extraction";
import { resolveBrandDetailed, resolveDesigner, resolveCategory, findDuplicateProduct, ensureProductVisible } from "@/lib/catalog";
import { storeBestProductImage } from "@/lib/images";
import { slugify } from "@/lib/slug";
import { getProductWithRelations, logActivity } from "@/lib/products";
import type { ExtractedProductData, Product } from "@/lib/types";
import type { PageSignals } from "@/lib/pageSignals";
import { resolveProductCategoryHint, type ProductCategoryHint } from "@/lib/productCategory";
import {
  mergeProductIdentityAttributes,
  recordProductIdentityDecision,
  registerProductIdentity,
} from "@/lib/bulk/productIdentityPersistence";
import { resolveProductIdentity, type ProductIdentityRecord } from "@/lib/bulk/productDuplicateIdentity";
import { syncProjectProductToLibrary } from "@/lib/projectLibrary";

export interface IngestResult {
  status: "created" | "duplicate_updated" | "duplicate_unchanged" | "failed";
  product: Product | null;
  message: string;
  /** True only when this call created a brand row that didn't exist before - never set for a matched/existing brand. */
  brandCreated?: boolean;
}

async function syncToGlobalLibrary(projectId: string, productId: string): Promise<string | null> {
  try {
    return await syncProjectProductToLibrary(projectId, productId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return `Global Library sync failed: ${message}`;
  }
}

// A generic name with no extractable image is a strong signal the URL was a
// category/listing page, not a specific product - refuse rather than publish junk.
const GENERIC_NAMES = new Set([
  "sofa", "sofas", "chair", "chairs", "armchair", "armchairs", "lounge chair",
  "dining chair", "table", "tables", "coffee table", "side table", "bed", "beds",
  "light", "lighting", "lamp", "rug", "rugs", "accessory", "accessories",
  "collection", "products", "design", "living", "indoor", "outdoor", "catalogue", "catalog",
]);

async function uniqueSlug(projectId: string, base: string): Promise<string> {
  const supabase = getSupabaseAdmin();
  const candidate = slugify(base) || "product";
  const { data } = await supabase
    .from("products")
    .select("id")
    .eq("project_id", projectId)
    .eq("slug", candidate)
    .maybeSingle();
  if (!data) return candidate;
  return `${candidate}-${nanoid(6)}`;
}

/**
 * Returns true when a name looks like a person's name (e.g. "Odo Fioravanti",
 * "Philippe Tabet") rather than a brand/company. Used to demote an extracted
 * "brandName" to designerName when we already know the parent brand from a
 * brand-wide crawl and the LLM mistakenly returns the credited designer as brand.
 */
function looksLikePersonName(name: string): boolean {
  const words = name.trim().split(/\s+/);
  if (words.length < 2 || words.length > 4) return false;
  const COMPANY_TOKENS = /\b(spa|s\.r\.l\.|srl|s\.p\.a\.|ltd|llc|inc|corp|gmbh|ag|bv|nv|sarl|sas|group|design|studio|furniture|home|living|italia|international)\b/i;
  if (COMPANY_TOKENS.test(name)) return false;
  // All words start with uppercase (or a letter for accented names like "d'")
  return words.every((w) => /^[A-ZÀ-Ö]/.test(w) || /^[a-z]'[A-Z]/.test(w));
}

/**
 * Full "paste a URL" pipeline: extract -> resolve brand/designer/category ->
 * dedupe -> create or enrich -> persist images. Scoped to a single project:
 * duplicate detection only looks at products VISIBLE to this project, new
 * products/brands are owned by this project, and if the URL matches a
 * product this project only has a REFERENCE to (owned by another project),
 * its fields are never modified - referencing is read-only by design.
 * Idempotent per project, which matters because a failed Groq key can cause
 * the whole chat turn to retry.
 *
 * `parentBrandId` - when provided (brand-wide crawl context), use this brand
 * directly instead of resolving from extraction. If the extracted brandName
 * looks like a person name and no designer was found, salvage it as the designer.
 */
export async function ingestProductUrl(
  projectId: string,
  url: string,
  preloadedSignals?: PageSignals | null,
  parentBrandId?: string,
  collectionCategoryHints: ProductCategoryHint[] = [],
  /** Data a person already reviewed - saved as-is instead of reading the page again. */
  reviewed?: ExtractedProductData,
): Promise<IngestResult> {
  const supabase = getSupabaseAdmin();

  let extracted;
  try {
    extracted = reviewed ?? (await extractProductFromUrl(url, preloadedSignals));
  } catch (err) {
    return {
      status: "failed",
      product: null,
      message: `Couldn't read that page (${(err as Error).message}).`,
    };
  }

  // Redundant with the checks inside extractProductFromUrl, but cheap
  // insurance against ever writing a nameless "UNKNOWN BRAND" record -
  // essential product identification failing must never look like success.
  if (!extracted.name.trim()) {
    return {
      status: "failed",
      product: null,
      message: "Couldn't identify a specific product from that page.",
    };
  }

  if (GENERIC_NAMES.has(extracted.name.trim().toLowerCase()) && extracted.imageUrls.length === 0) {
    return {
      status: "failed",
      product: null,
      message: "That looks like a category or listing page, not a specific product - try a direct product page URL.",
    };
  }

  // When a parent brand is known (brand-wide crawl), use it directly.
  // If the LLM returned a designer's name as the brand, salvage it.
  let effectiveDesignerName = extracted.designerName;
  if (parentBrandId && !effectiveDesignerName && extracted.brandName && looksLikePersonName(extracted.brandName)) {
    effectiveDesignerName = extracted.brandName;
  }

  const categoryHint = resolveProductCategoryHint(url, extracted.categoryHint, collectionCategoryHints);
  const [resolvedBrand, designerId, categoryId] = await Promise.all([
    parentBrandId ? Promise.resolve({ id: parentBrandId, created: false }) : resolveBrandDetailed(projectId, extracted.brandName),
    resolveDesigner(effectiveDesignerName),
    resolveCategory(categoryHint?.name ?? extracted.categoryHint),
  ]);
  const brandId = resolvedBrand?.id ?? null;

  const duplicate = await findDuplicateProduct({
    projectId,
    sourceUrl: url,
    canonicalUrl: extracted.canonicalUrl,
    name: extracted.name,
    brandId,
    brandName: extracted.brandName,
    designerName: effectiveDesignerName,
    categoryName: categoryHint?.name ?? extracted.categoryHint,
    description: extracted.description,
    materials: extracted.materials,
    dimensions: extracted.dimensions,
    identityAttributes: extracted.identityAttributes,
    imageUrls: extracted.imageUrls,
  });

  if (duplicate?.decision === "auto_merge") {
    const { data: existing, error: existingError } = await supabase
      .from("products")
      .select("*")
      .eq("id", duplicate.productId)
      .single();
    if (existingError || !existing) throw new Error(existingError?.message ?? "Matched product disappeared.");

    const owned = existing.project_id === projectId;
    const patch: Record<string, unknown> = {};

    if (owned) {
      let existingCategorySlug: string | null = null;
      if (existing.category_id) {
        const { data: existingCategory, error: existingCategoryError } = await supabase
          .from("categories")
          .select("slug")
          .eq("id", existing.category_id)
          .maybeSingle();
        if (existingCategoryError) throw new Error(existingCategoryError.message);
        existingCategorySlug = (existingCategory?.slug as string | undefined) ?? null;
      }
      if (!existing.description && extracted.description) patch.description = extracted.description;
      if (!existing.materials && extracted.materials) patch.materials = extracted.materials;
      if (!existing.dimensions && extracted.dimensions) patch.dimensions = extracted.dimensions;
      if (!existing.price_text && extracted.priceText) patch.price_text = extracted.priceText;
      if (!existing.designer_id && designerId) patch.designer_id = designerId;
      if (!existing.brand_id && brandId) patch.brand_id = brandId;
      if (categoryId && (!existing.category_id ||
        (existingCategorySlug === "other" && categoryHint?.slug !== "other") ||
        (collectionCategoryHints.length > 0 && categoryHint && existingCategorySlug !== categoryHint.slug))) {
        patch.category_id = categoryId;
      }
      if (!existing.canonical_url && extracted.canonicalUrl) patch.canonical_url = extracted.canonicalUrl;
      const mergedIdentityAttributes = mergeProductIdentityAttributes(
        existing.identity_attributes as typeof extracted.identityAttributes | null,
        extracted.identityAttributes,
      );
      if (JSON.stringify(existing.identity_attributes ?? {}) !== JSON.stringify(mergedIdentityAttributes)) {
        patch.identity_attributes = mergedIdentityAttributes;
      }

      if (Object.keys(patch).length > 0) {
        const { error } = await supabase.from("products").update(patch).eq("id", existing.id);
        if (error) throw new Error(error.message);
      }

      const identityRecord: ProductIdentityRecord = {
        id: existing.id as string,
        brand_id: brandId,
        brand_name: extracted.brandName,
        designer_name: effectiveDesignerName,
        name: extracted.name,
        category_name: categoryHint?.name ?? extracted.categoryHint,
        source_url: url,
        canonical_url: extracted.canonicalUrl,
        redirect_url: extracted.resolvedUrl !== url ? extracted.resolvedUrl : null,
        alternate_urls: extracted.alternateUrls,
        identity_attributes: extracted.identityAttributes,
      };
      await registerProductIdentity(supabase, {
        entityKind: "project",
        entityId: existing.id as string,
        brandId,
        scopeId: projectId,
        product: identityRecord,
        sourceUrl: url,
        canonicalUrl: extracted.canonicalUrl,
      });
      await recordProductIdentityDecision(supabase, {
        brandId,
        entityKind: "project",
        entityId: existing.id as string,
        candidateEntityKind: "project",
        candidateEntityId: existing.id as string,
        resolution: duplicate.resolution,
        sourceContext: { sourceUrl: url, canonicalUrl: extracted.canonicalUrl },
      });

      const { data: hasPrimaryImage } = await supabase
        .from("product_images")
        .select("id")
        .eq("product_id", existing.id)
        .eq("is_primary", true)
        .eq("status", "stored")
        .maybeSingle();

      if (!hasPrimaryImage && extracted.imageUrls.length > 0) {
        await storeBestProductImage(existing.id, extracted.imageUrls, true, {
          validateWithVision: extracted.imagesLowConfidence,
        });
      }
    }

    await logActivity("duplicate_detected", "product", existing.id, {
      project_id: projectId,
      source_url: url,
      reason: duplicate.reason,
      owned,
    });

    const updated = await getProductWithRelations(existing.id);
    const librarySyncWarning = await syncToGlobalLibrary(projectId, existing.id as string);
    const message = owned
      ? Object.keys(patch).length > 0
        ? `Already in the catalogue - filled in missing details for "${existing.name}".`
        : `Already in the catalogue: "${existing.name}".`
      : `Already in the catalogue (referenced from another project): "${existing.name}".`;
    return {
      status: owned && Object.keys(patch).length > 0 ? "duplicate_updated" : "duplicate_unchanged",
      product: updated,
      brandCreated: resolvedBrand?.created,
      message: librarySyncWarning ? `${message} ${librarySyncWarning}` : message,
    };
  }

  const slug = await uniqueSlug(projectId, `${extracted.brandName ?? ""} ${extracted.name}`);
  const { data: created, error } = await supabase
    .from("products")
    .insert({
      project_id: projectId,
      name: extracted.name,
      slug,
      brand_id: brandId,
      designer_id: designerId,
      category_id: categoryId,
      description: extracted.description,
      materials: extracted.materials,
      dimensions: extracted.dimensions,
      price_text: extracted.priceText,
      source_url: url,
      canonical_url: extracted.canonicalUrl,
      source_domain: extracted.sourceDomain,
      identity_attributes: extracted.identityAttributes,
      extraction_status: "complete",
    })
    .select("id")
    .single();

  if (error || !created) {
    return { status: "failed", product: null, message: "Couldn't save that product." };
  }

  await ensureProductVisible(projectId, created.id as string);

  const incomingIdentity: ProductIdentityRecord = {
    id: created.id as string,
    brand_id: brandId,
    brand_name: extracted.brandName,
    designer_name: effectiveDesignerName,
    name: extracted.name,
    category_name: categoryHint?.name ?? extracted.categoryHint,
    source_url: url,
    canonical_url: extracted.canonicalUrl,
    redirect_url: extracted.resolvedUrl !== url ? extracted.resolvedUrl : null,
    alternate_urls: extracted.alternateUrls,
    description: extracted.description,
    materials: extracted.materials,
    dimensions: extracted.dimensions,
    images: extracted.imageUrls,
    identity_attributes: extracted.identityAttributes,
  };
  const registration = await registerProductIdentity(supabase, {
    entityKind: "project",
    entityId: created.id as string,
    brandId,
    scopeId: projectId,
    product: incomingIdentity,
    sourceUrl: url,
    canonicalUrl: extracted.canonicalUrl,
  });
  if (registration.conflictEntityId && registration.conflictEntityId !== created.id) {
    const { data: conflictRow, error: conflictError } = await supabase
      .from("products")
      .select("id, brand_id, name, category_id, source_url, canonical_url, identity_attributes, description, materials, dimensions, designer_id")
      .eq("id", registration.conflictEntityId)
      .maybeSingle();
    if (conflictError) throw new Error(conflictError.message);
    if (conflictRow) {
      const { data: conflictImages, error: imageError } = await supabase
        .from("product_images")
        .select("original_url")
        .eq("product_id", conflictRow.id);
      if (imageError) throw new Error(imageError.message);
      const { data: conflictCategory, error: categoryError } = conflictRow.category_id
        ? await supabase.from("categories").select("name").eq("id", conflictRow.category_id).maybeSingle()
        : { data: null, error: null };
      if (categoryError) throw new Error(categoryError.message);
      const conflictIdentity: ProductIdentityRecord = {
        id: conflictRow.id as string,
        brand_id: conflictRow.brand_id as string | null,
        name: conflictRow.name as string,
        category_name: conflictCategory?.name as string | null,
        source_url: conflictRow.source_url as string | null,
        canonical_url: conflictRow.canonical_url as string | null,
        description: conflictRow.description as string | null,
        materials: conflictRow.materials as string | null,
        dimensions: conflictRow.dimensions as string | null,
        images: (conflictImages ?? []).map((image) => image.original_url as string).filter(Boolean),
        identity_attributes: conflictRow.identity_attributes as typeof extracted.identityAttributes | null,
      };
      const conflictResolution = resolveProductIdentity(incomingIdentity, conflictIdentity);
      if (conflictResolution.decision === "auto_merge") {
        const { error: archiveError } = await supabase
          .from("products")
          .update({ duplicate_of_id: conflictRow.id, status: "archived" })
          .eq("id", created.id);
        if (archiveError) throw new Error(archiveError.message);
        await ensureProductVisible(projectId, conflictRow.id as string);
        await registerProductIdentity(supabase, {
          entityKind: "project",
          entityId: conflictRow.id as string,
          brandId,
          scopeId: projectId,
          product: incomingIdentity,
          sourceUrl: url,
          canonicalUrl: extracted.canonicalUrl,
        });
        await recordProductIdentityDecision(supabase, {
          brandId,
          entityKind: "project",
          entityId: conflictRow.id as string,
          candidateEntityKind: "project",
          candidateEntityId: conflictRow.id as string,
          resolution: conflictResolution,
          sourceContext: { sourceUrl: url, canonicalUrl: extracted.canonicalUrl, concurrencyConflict: registration.reason },
        });
        const duplicateProduct = await getProductWithRelations(conflictRow.id as string);
        const librarySyncWarning = await syncToGlobalLibrary(projectId, conflictRow.id as string);
        return {
          status: "duplicate_unchanged",
          product: duplicateProduct,
          brandCreated: resolvedBrand?.created,
          message: `Already in the catalogue: "${conflictRow.name}".${librarySyncWarning ? ` ${librarySyncWarning}` : ""}`,
        };
      }

      await registerProductIdentity(supabase, {
        entityKind: "project",
        entityId: created.id as string,
        brandId,
        scopeId: projectId,
        product: { ...incomingIdentity, identity_attributes: { ...extracted.identityAttributes, identifiers: {} } },
        sourceUrl: url,
        canonicalUrl: extracted.canonicalUrl,
      });
      await recordProductIdentityDecision(supabase, {
        brandId,
        entityKind: "project",
        entityId: created.id as string,
        candidateEntityKind: "project",
        candidateEntityId: conflictRow.id as string,
        resolution: conflictResolution.decision === "distinct"
          ? { ...conflictResolution, decision: "review", reason: `Database identity claim conflicted (${registration.reason}); kept both records for review. ${conflictResolution.reason}` }
          : conflictResolution,
        sourceContext: { sourceUrl: url, canonicalUrl: extracted.canonicalUrl, concurrencyConflict: registration.reason },
      });
    }
  } else if (duplicate?.decision === "review" || duplicate?.decision === "related_variant") {
    await recordProductIdentityDecision(supabase, {
      brandId,
      entityKind: "project",
      entityId: created.id as string,
      candidateEntityKind: "project",
      candidateEntityId: duplicate.productId,
      resolution: duplicate.resolution,
      sourceContext: { sourceUrl: url, canonicalUrl: extracted.canonicalUrl },
    });
  }

  if (extracted.imageUrls.length > 0) {
    await storeBestProductImage(created.id, extracted.imageUrls, true, {
      validateWithVision: extracted.imagesLowConfidence,
    });
  }

  await logActivity("product_created", "product", created.id, { project_id: projectId, source_url: url });

  const product = await getProductWithRelations(created.id);
  const librarySyncWarning = await syncToGlobalLibrary(projectId, created.id as string);
  return {
    status: "created",
    product,
    brandCreated: resolvedBrand?.created,
    message: `Added "${extracted.name}"${extracted.brandName ? ` by ${extracted.brandName}` : ""} to the catalogue.${librarySyncWarning ? ` ${librarySyncWarning}` : ""}`,
  };
}
