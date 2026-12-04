import { nanoid } from "nanoid";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { slugify } from "@/lib/slug";
import { resolveProductIdentity, type ProductIdentityRecord } from "@/lib/bulk/productDuplicateIdentity";
import { loadCatalogueIdentityIndex, recordProductIdentityDecision, registerProductIdentity } from "@/lib/bulk/productIdentityPersistence";
import { normalizedIdentityUrl } from "@/lib/bulk/canonicalSourceUrl";
import type { ProductIdentityAttributes } from "@/lib/bulk/productIdentityResolution";

const PROJECT_PRODUCT_PAGE_SIZE = 1000;
const PRODUCT_BATCH_SIZE = 100;

type ProjectImage = {
  original_url: string | null;
  storage_path: string | null;
  public_url: string | null;
  is_primary: boolean;
  status: string;
  perceptual_hash?: string | null;
};

function relatedRecord(value: unknown): Record<string, unknown> | null {
  const row = Array.isArray(value) ? value[0] : value;
  return row && typeof row === "object" ? row as Record<string, unknown> : null;
}

async function getVisibleProductIds(projectId: string): Promise<string[]> {
  const supabase = getSupabaseAdmin();
  const ids: string[] = [];

  for (let offset = 0; ; offset += PROJECT_PRODUCT_PAGE_SIZE) {
    const { data, error } = await supabase
      .from("project_products")
      .select("product_id")
      .eq("project_id", projectId)
      .order("product_id", { ascending: true })
      .range(offset, offset + PROJECT_PRODUCT_PAGE_SIZE - 1);
    if (error) throw new Error(error.message);

    const page = (data ?? []).map((row) => row.product_id as string);
    ids.push(...page);
    if (page.length < PROJECT_PRODUCT_PAGE_SIZE) break;
  }

  return [...new Set(ids)];
}

export async function addProjectProductsToLibrary(input: {
  projectId: string;
  productIds?: string[];
}) {
  const supabase = getSupabaseAdmin();
  const requestedIds = input.productIds
    ? [...new Set(input.productIds)]
    : await getVisibleProductIds(input.projectId);
  const result = {
    requested: requestedIds.length,
    added: 0,
    duplicates: 0,
    failed: 0,
    errors: [] as string[],
  };
  if (requestedIds.length === 0) return result;

  if (input.productIds) {
    const visibleIds = new Set<string>();
    for (let offset = 0; offset < requestedIds.length; offset += PRODUCT_BATCH_SIZE) {
      const batch = requestedIds.slice(offset, offset + PRODUCT_BATCH_SIZE);
      const { data, error } = await supabase
        .from("project_products")
        .select("product_id")
        .eq("project_id", input.projectId)
        .in("product_id", batch);
      if (error) throw new Error(error.message);
      for (const row of data ?? []) visibleIds.add(row.product_id as string);
    }
    if (visibleIds.size !== requestedIds.length) {
      throw new Error("Some selected products are not in this project's catalogue.");
    }
  }

  const seenSourceUrls = new Set<string>();
  const identityIndex = await loadCatalogueIdentityIndex(supabase);
  for (let offset = 0; offset < requestedIds.length; offset += PRODUCT_BATCH_SIZE) {
    const ids = requestedIds.slice(offset, offset + PRODUCT_BATCH_SIZE);
    const { data: products, error: productsError } = await supabase
      .from("products")
      .select("id, name, slug, brand_id, designer_id, category_id, description, materials, dimensions, price_text, source_url, canonical_url, identity_attributes, brand:brands(name, website_url), designer:designers(name), category:categories(name), images:product_images(original_url, storage_path, public_url, is_primary, status, perceptual_hash)")
      .in("id", ids);
    if (productsError) {
      result.failed += ids.length;
      result.errors.push(productsError.message);
      continue;
    }

    const foundIds = new Set((products ?? []).map((product) => product.id as string));
    const missingCount = ids.filter((id) => !foundIds.has(id)).length;
    if (missingCount > 0) {
      result.failed += missingCount;
      if (result.errors.length < 3) result.errors.push(`${missingCount} selected product(s) are no longer available.`);
    }

    const rows: Record<string, unknown>[] = [];
    const identitiesBySourceUrl = new Map<string, ProductIdentityRecord>();
    const reviewsBySourceUrl = new Map<string, { product: ProductIdentityRecord; resolution: ReturnType<typeof resolveProductIdentity> }>();
    for (const product of products ?? []) {
      const sourceUrlValue = (product.source_url as string | null) || (product.canonical_url as string | null);
      const sourceUrl = sourceUrlValue?.trim() || null;
      if (sourceUrl) {
        const sourceKey = normalizedIdentityUrl(sourceUrl) ?? sourceUrl;
        if (seenSourceUrls.has(sourceKey)) {
          result.duplicates++;
          continue;
        }
        seenSourceUrls.add(sourceKey);
      }

      const brand = relatedRecord(product.brand);
      const designer = relatedRecord(product.designer);
      const category = relatedRecord(product.category);
      const images = Array.isArray(product.images) ? product.images as ProjectImage[] : [];
      const orderedImages = [
        ...images.filter((image) => image.is_primary),
        ...images.filter((image) => !image.is_primary),
      ];
      const imageUrls = [...new Set(
        orderedImages.flatMap((image) => [image.original_url, image.public_url])
          .filter((url): url is string => Boolean(url))
      )];
      const storedImage = orderedImages.find((image) => image.status === "stored" && image.public_url);
      const brandName = typeof brand?.name === "string" ? brand.name : null;
      const productName = product.name as string;
      const baseSlug = slugify(`${brandName ?? ""} ${productName}`) || "product";
      const sourceIdentity = product.identity_attributes as ProductIdentityAttributes | null;
      const identityAttributes: ProductIdentityAttributes = {
        ...(sourceIdentity ?? {}),
        brandName: sourceIdentity?.brandName ?? brandName,
        designerName: sourceIdentity?.designerName ??
          (typeof designer?.name === "string" ? designer.name : null),
        imageHashes: [...new Set([
          ...(sourceIdentity?.imageHashes ?? []),
          ...orderedImages.map((image) => image.perceptual_hash).filter((hash): hash is string => Boolean(hash)),
        ])],
      };
      const identity: ProductIdentityRecord = {
        brand_id: null,
        brand_name: brandName,
        designer_name: typeof designer?.name === "string" ? designer.name : null,
        name: productName,
        category_name: typeof category?.name === "string" ? category.name : null,
        source_url: sourceUrl,
        canonical_url: product.canonical_url as string | null,
        description: product.description as string | null,
        materials: product.materials as string | null,
        dimensions: product.dimensions as string | null,
        images: imageUrls,
        identity_attributes: identityAttributes,
      };
      const identityCandidates = sourceUrl ? identityIndex.findCandidates(identity) : [];
      const autoMatch = identityCandidates.find(({ resolution }) => resolution.decision === "auto_merge");
      if (sourceUrl && autoMatch) {
        await registerProductIdentity(supabase, {
          entityKind: "catalogue",
          entityId: autoMatch.product.id as string,
          brandId: autoMatch.product.brand_id as string | null,
          scopeId: null,
          product: identity,
          sourceUrl,
          canonicalUrl: product.canonical_url as string | null,
        });
        result.duplicates++;
        continue;
      }
      const reviewMatch = identityCandidates.find(({ resolution }) =>
        resolution.decision === "review" || resolution.decision === "related_variant");

      rows.push({
        brand_id: null,
        brand_name: brandName,
        brand_website_url: typeof brand?.website_url === "string" ? brand.website_url : null,
        designer_name: typeof designer?.name === "string" ? designer.name : null,
        name: productName,
        slug: `${baseSlug}-${nanoid(6)}`,
        ...(sourceUrl ? {} : { origin_product_id: product.id as string }),
        source_url: sourceUrl,
        canonical_url: product.canonical_url as string | null,
        identity_attributes: identityAttributes,
        description: product.description as string | null,
        materials: product.materials as string | null,
        dimensions: product.dimensions as string | null,
        price_text: product.price_text as string | null,
        images: imageUrls,
        primary_image_url: imageUrls[0] ?? null,
        category_id: product.category_id as string | null,
        category_name: typeof category?.name === "string" ? category.name : null,
        image_storage_path: storedImage?.storage_path ?? null,
        image_public_url: storedImage?.public_url ?? null,
        image_status: storedImage?.public_url ? "stored" : imageUrls.length > 0 ? "pending" : "missing",
      });
      if (sourceUrl) {
        identitiesBySourceUrl.set(sourceUrl, identity);
        if (reviewMatch) {
          reviewsBySourceUrl.set(sourceUrl, { product: reviewMatch.product, resolution: reviewMatch.resolution });
        }
      }
    }

    const sourceRows = rows.filter((row) => typeof row.source_url === "string");
    const originRows = rows.filter((row) => row.source_url === null);
    for (let rowOffset = 0; rowOffset < sourceRows.length; rowOffset += PRODUCT_BATCH_SIZE) {
      const batch = sourceRows.slice(rowOffset, rowOffset + PRODUCT_BATCH_SIZE);
      const { data: inserted, error: insertError } = await supabase
        .from("brand_catalogue_products")
        .upsert(batch, { onConflict: "source_url", ignoreDuplicates: true })
        .select("id, source_url");
      if (insertError) {
        result.failed += batch.length;
        if (result.errors.length < 3) result.errors.push(insertError.message);
        continue;
      }

      const insertedRows = inserted ?? [];
      result.duplicates += batch.length - insertedRows.length;
      const insertedSourceUrls = new Set(insertedRows.map((row) => row.source_url as string));
      const missingSourceUrls = batch
        .map((row) => row.source_url as string)
        .filter((sourceUrl) => !insertedSourceUrls.has(sourceUrl));
      if (missingSourceUrls.length > 0) {
        const { data: existingRows, error: existingError } = await supabase
          .from("brand_catalogue_products")
          .select("id, brand_id, source_url")
          .in("source_url", missingSourceUrls);
        if (existingError) throw new Error(existingError.message);
        for (const existing of existingRows ?? []) {
          const sourceUrl = existing.source_url as string;
          const identity = identitiesBySourceUrl.get(sourceUrl);
          if (!identity) continue;
          await registerProductIdentity(supabase, {
            entityKind: "catalogue",
            entityId: existing.id as string,
            brandId: existing.brand_id as string | null,
            scopeId: null,
            product: identity,
            sourceUrl,
            canonicalUrl: identity.canonical_url ?? null,
          });
        }
      }
      for (const saved of insertedRows) {
        const sourceUrl = saved.source_url as string;
        const identity = identitiesBySourceUrl.get(sourceUrl);
        if (!identity) throw new Error(`Missing identity metadata for imported source ${sourceUrl}.`);
        identity.id = saved.id as string;
        const registration = await registerProductIdentity(supabase, {
          entityKind: "catalogue",
          entityId: saved.id as string,
          brandId: null,
          scopeId: null,
          product: identity,
          sourceUrl,
          canonicalUrl: identity.canonical_url ?? null,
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
            const resolution = resolveProductIdentity(identity, canonical as ProductIdentityRecord);
            if (resolution.decision === "auto_merge") {
              const { error: duplicateError } = await supabase
                .from("brand_catalogue_products")
                .update({ duplicate_of_id: canonical.id })
                .eq("id", saved.id);
              if (duplicateError) throw new Error(duplicateError.message);
              await registerProductIdentity(supabase, {
                entityKind: "catalogue",
                entityId: canonical.id as string,
                brandId: canonical.brand_id as string | null,
                scopeId: null,
                product: identity,
                sourceUrl,
                canonicalUrl: identity.canonical_url ?? null,
              });
              await recordProductIdentityDecision(supabase, {
                brandId: canonical.brand_id as string | null,
                entityKind: "catalogue",
                entityId: canonical.id as string,
                candidateEntityKind: "catalogue",
                candidateEntityId: canonical.id as string,
                resolution,
                sourceContext: { sourceUrl, concurrencyConflict: registration.reason },
              });
              result.duplicates++;
              continue;
            }
            await recordProductIdentityDecision(supabase, {
              brandId: null,
              entityKind: "catalogue",
              entityId: saved.id as string,
              candidateEntityKind: "catalogue",
              candidateEntityId: canonical.id as string,
              resolution: resolution.decision === "distinct"
                ? { ...resolution, decision: "review", reason: `Database identity claim conflicted (${registration.reason}); kept both records for review. ${resolution.reason}` }
                : resolution,
              sourceContext: { sourceUrl, concurrencyConflict: registration.reason },
            });
            await registerProductIdentity(supabase, {
              entityKind: "catalogue",
              entityId: saved.id as string,
              brandId: null,
              scopeId: null,
              product: {
                ...identity,
                identity_attributes: { ...(identity.identity_attributes ?? {}), identifiers: {} },
              },
              sourceUrl,
              canonicalUrl: identity.canonical_url ?? null,
            });
          }
        } else {
          const review = reviewsBySourceUrl.get(sourceUrl);
          if (review) {
            await recordProductIdentityDecision(supabase, {
              brandId: null,
              entityKind: "catalogue",
              entityId: saved.id as string,
              candidateEntityKind: "catalogue",
              candidateEntityId: review.product.id as string,
              resolution: review.resolution,
              sourceContext: { sourceUrl },
            });
          }
        }

        result.added++;
        identityIndex.add(identity);
      }
    }

    for (let rowOffset = 0; rowOffset < originRows.length; rowOffset += PRODUCT_BATCH_SIZE) {
      const batch = originRows.slice(rowOffset, rowOffset + PRODUCT_BATCH_SIZE);
      const { data: inserted, error: insertError } = await supabase
        .from("brand_catalogue_products")
        .upsert(batch, { onConflict: "origin_product_id", ignoreDuplicates: true })
        .select("id");
      if (insertError) {
        result.failed += batch.length;
        if (result.errors.length < 3) result.errors.push(insertError.message);
        continue;
      }
      result.added += inserted?.length ?? 0;
      result.duplicates += batch.length - (inserted?.length ?? 0);
    }
  }

  return result;
}

export async function syncProjectProductToLibrary(projectId: string, productId: string): Promise<string | null> {
  const result = await addProjectProductsToLibrary({ projectId, productIds: [productId] });
  if (result.failed === 0) return null;
  return `Global Library sync failed: ${result.errors[0] ?? `${result.failed} product(s) could not be synced.`}`;
}
