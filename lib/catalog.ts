import { getSupabaseAdmin } from "@/lib/supabase/server";
import { slugify } from "@/lib/slug";
import { createProductIdentityIndex, type ProductIdentityRecord, type ProductIdentityResolution } from "@/lib/bulk/productDuplicateIdentity";
import type { ProductIdentityAttributes } from "@/lib/bulk/productIdentityResolution";

export interface ResolvedBrand {
  id: string;
  /** True only when this call inserted a brand row that didn't exist before - false for every match (fuzzy, slug, or race-recovery). */
  created: boolean;
}

/**
 * True if one name is a word-boundary prefix of the other once both are
 * lowercased - e.g. "CVL" vs "CVL Luminaires", "Mint" vs "Mint Gallery".
 * This catches extraction variance (a short form vs. the fuller name from a
 * different source page) that trigram similarity often misses because the
 * strings differ too much in length to score as "similar" despite one
 * clearly being a short form of the other. Rejects partial-word matches
 * ("Cat" vs "Cattelan") by requiring the character right after the shared
 * prefix to be a boundary (end-of-string or non-alphanumeric).
 */
function isPrefixOf(shorter: string, longer: string): boolean {
  if (shorter.length < 2 || !longer.startsWith(shorter)) return false;
  const nextChar = longer[shorter.length];
  return nextChar === undefined || !/[a-z0-9]/i.test(nextChar);
}

function brandNamesLikelyMatch(a: string, b: string): boolean {
  const na = a.trim().toLowerCase();
  const nb = b.trim().toLowerCase();
  if (na === nb) return true;
  return na.length <= nb.length ? isPrefixOf(na, nb) : isPrefixOf(nb, na);
}

function normalizedWebsiteHost(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    return new URL(value).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

/**
 * Finds a brand among those VISIBLE to this project (owned or referenced
 * from another project via the reuse mechanism) by fuzzy name match, or
 * creates a new brand OWNED by this project if nothing close exists.
 * Never matches against another project's brands that haven't been
 * explicitly referenced into this one - that would leak data across the
 * project boundary. Reports whether the brand was newly created so callers
 * can report accurate "new vs. matched" counts instead of treating every
 * resolution as a fresh identification.
 */
export async function resolveBrandDetailed(
  projectId: string,
  name: string | null,
  websiteUrl?: string | null
): Promise<ResolvedBrand | null> {
  if (!name || !name.trim()) return null;
  const supabase = getSupabaseAdmin();
  const trimmed = name.trim();

  const { data: visibleRows, error: visibleError } = await supabase
    .from("project_brands")
    .select("brand:brands(id, name, slug, website_url, project_id)")
    .eq("project_id", projectId);
  if (visibleError) throw new Error(visibleError.message);
  const visibleBrands = (visibleRows ?? []).flatMap((row) => {
    const brand = Array.isArray(row.brand) ? row.brand[0] : row.brand;
    return brand
      ? [brand as { id: string; name: string; slug: string; website_url: string | null; project_id: string }]
      : [];
  });
  const requestedHost = normalizedWebsiteHost(websiteUrl);
  const websiteMatch = requestedHost
    ? visibleBrands.find((brand) => normalizedWebsiteHost(brand.website_url) === requestedHost)
    : undefined;
  if (websiteMatch) {
    const slug = slugify(trimmed);
    const { data: slugCollision, error: slugCollisionError } = await supabase
      .from("brands")
      .select("id")
      .eq("project_id", websiteMatch.project_id)
      .eq("slug", slug)
      .neq("id", websiteMatch.id)
      .maybeSingle();
    if (slugCollisionError) throw new Error(slugCollisionError.message);
    const { error: updateError } = await supabase
      .from("brands")
      .update({
        name: trimmed,
        slug: slugCollision ? websiteMatch.slug : slug,
        website_url: websiteUrl,
      })
      .eq("id", websiteMatch.id);
    if (updateError) throw new Error(updateError.message);
    return { id: websiteMatch.id, created: false };
  }

  const { data: similar } = await supabase.rpc("find_similar_brands", {
    p_project_id: projectId,
    p_name: trimmed,
    p_threshold: 0.6,
  });
  if (similar && similar.length > 0) {
    return { id: similar[0].id as string, created: false };
  }

  const slug = slugify(trimmed);
  const { data: existingBySlug } = await supabase
    .from("brands")
    .select("id")
    .eq("project_id", projectId)
    .eq("slug", slug)
    .maybeSingle();
  if (existingBySlug) {
    await ensureBrandVisible(projectId, existingBySlug.id as string);
    return { id: existingBySlug.id as string, created: false };
  }

  // Trigram similarity scores short-vs-full-name pairs ("CVL" vs "CVL
  // Luminaires") too low to match even though one is clearly a short form of
  // the other - check prefix containment against every brand already
  // visible to this project before concluding none exists.
  for (const brand of visibleBrands) {
    if (brandNamesLikelyMatch(trimmed, brand.name)) {
      return { id: brand.id, created: false };
    }
  }

  const { data: created, error } = await supabase
    .from("brands")
    .insert({ project_id: projectId, name: trimmed, slug, website_url: websiteUrl ?? null })
    .select("id")
    .single();
  if (error) {
    // Slug collision race - fetch the one that just got created elsewhere.
    const { data: retry } = await supabase
      .from("brands")
      .select("id")
      .eq("project_id", projectId)
      .eq("slug", slug)
      .maybeSingle();
    if (retry) await ensureBrandVisible(projectId, retry.id as string);
    return retry ? { id: retry.id as string, created: false } : null;
  }
  await ensureBrandVisible(projectId, created.id as string);
  return { id: created.id as string, created: true };
}

/** Convenience wrapper over {@link resolveBrandDetailed} for callers that only need the id. */
export async function resolveBrand(
  projectId: string,
  name: string | null,
  websiteUrl?: string | null
): Promise<string | null> {
  const resolved = await resolveBrandDetailed(projectId, name, websiteUrl);
  return resolved?.id ?? null;
}

async function ensureBrandVisible(projectId: string, brandId: string) {
  const supabase = getSupabaseAdmin();
  await supabase
    .from("project_brands")
    .upsert({ project_id: projectId, brand_id: brandId }, { onConflict: "project_id,brand_id", ignoreDuplicates: true });
}

async function ensureProductVisible(projectId: string, productId: string) {
  const supabase = getSupabaseAdmin();
  await supabase
    .from("project_products")
    .upsert(
      { project_id: projectId, product_id: productId },
      { onConflict: "project_id,product_id", ignoreDuplicates: true }
    );
}

/** Designers are shared reference data (not client-specific), same as categories - no project scoping. */
export async function resolveDesigner(name: string | null): Promise<string | null> {
  if (!name || !name.trim()) return null;
  const supabase = getSupabaseAdmin();
  const trimmed = name.trim();
  const slug = slugify(trimmed);

  const { data: existing } = await supabase
    .from("designers")
    .select("id")
    .eq("slug", slug)
    .maybeSingle();
  if (existing) return existing.id as string;

  const { data: created, error } = await supabase
    .from("designers")
    .insert({ name: trimmed, slug })
    .select("id")
    .single();
  if (error) {
    const { data: retry } = await supabase
      .from("designers")
      .select("id")
      .eq("slug", slug)
      .maybeSingle();
    return (retry?.id as string) ?? null;
  }
  return created.id as string;
}

export async function resolveCategoryDetails(slugOrName: string | null): Promise<{ id: string; name: string } | null> {
  if (!slugOrName) return null;
  const supabase = getSupabaseAdmin();
  const slug = slugify(slugOrName);
  const { data, error: lookupError } = await supabase
    .from("categories")
    .select("id, name")
    .eq("slug", slug)
    .maybeSingle();
  if (lookupError) throw new Error(lookupError.message);
  if (data) return { id: data.id as string, name: data.name as string };

  const name = slugOrName.trim().replace(/[-_]+/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
  const { data: created, error: createError } = await supabase
    .from("categories")
    .insert({ name, slug })
    .select("id, name")
    .single();
  if (!createError && created) return { id: created.id as string, name: created.name as string };

  const { data: raced, error: retryError } = await supabase
    .from("categories")
    .select("id, name")
    .eq("slug", slug)
    .maybeSingle();
  if (retryError) throw new Error(retryError.message);
  if (raced) return { id: raced.id as string, name: raced.name as string };
  throw new Error(createError?.message ?? "Could not create product category.");
}

export async function resolveCategory(slugOrName: string | null): Promise<string | null> {
  const category = await resolveCategoryDetails(slugOrName);
  return category?.id ?? null;
}

export interface DuplicateMatch {
  productId: string;
  decision: "auto_merge" | "review" | "related_variant";
  reason: string;
  confidence: number;
  evidence: string[];
  resolution: ProductIdentityResolution;
}

/**
 * Resolves a newly extracted product against every product visible to this
 * project. The index proposes candidates; only strong identity evidence
 * returns an auto-merge decision. Ambiguous candidates are returned for review.
 */
export async function findDuplicateProduct(opts: {
  projectId: string;
  sourceUrl: string;
  canonicalUrl: string | null;
  name: string;
  brandId: string | null;
  brandName: string | null;
  designerName: string | null;
  categoryName: string | null;
  description: string | null;
  materials: string | null;
  dimensions: string | null;
  identityAttributes: ProductIdentityAttributes;
  imageUrls: string[];
}): Promise<DuplicateMatch | null> {
  const supabase = getSupabaseAdmin();
  const [visibleResult, ownedResult] = await Promise.all([
    supabase.from("project_products").select("product_id").eq("project_id", opts.projectId),
    supabase.from("products").select("id").eq("project_id", opts.projectId),
  ]);
  if (visibleResult.error) throw new Error(visibleResult.error.message);
  if (ownedResult.error) throw new Error(ownedResult.error.message);
  const visibleIds = new Set<string>([
    ...(visibleResult.data ?? []).map((row) => row.product_id as string),
    ...(ownedResult.data ?? []).map((row) => row.id as string),
  ]);
  if (visibleIds.size === 0) return null;

  const { data: rows, error: productsError } = await supabase
    .from("products")
    .select("*")
    .in("id", [...visibleIds]);
  if (productsError) throw new Error(productsError.message);
  const products = rows ?? [];
  if (!products.length) return null;

  const brandIds = [...new Set(products.map((row) => row.brand_id as string | null).filter((value): value is string => Boolean(value)))];
  const designerIds = [...new Set(products.map((row) => row.designer_id as string | null).filter((value): value is string => Boolean(value)))];
  const categoryIds = [...new Set(products.map((row) => row.category_id as string | null).filter((value): value is string => Boolean(value)))];
  const [imagesResult, brandsResult, designersResult, categoriesResult] = await Promise.all([
    supabase.from("product_images").select("product_id, original_url, perceptual_hash").in("product_id", [...visibleIds]),
    brandIds.length ? supabase.from("brands").select("id, name").in("id", brandIds) : Promise.resolve({ data: [], error: null }),
    designerIds.length ? supabase.from("designers").select("id, name").in("id", designerIds) : Promise.resolve({ data: [], error: null }),
    categoryIds.length ? supabase.from("categories").select("id, name").in("id", categoryIds) : Promise.resolve({ data: [], error: null }),
  ]);
  for (const result of [imagesResult, brandsResult, designersResult, categoriesResult]) {
    if (result.error) throw new Error(result.error.message);
  }
  const brandNames = new Map((brandsResult.data ?? []).map((row) => [row.id as string, row.name as string]));
  const designerNames = new Map((designersResult.data ?? []).map((row) => [row.id as string, row.name as string]));
  const categoryNames = new Map((categoriesResult.data ?? []).map((row) => [row.id as string, row.name as string]));
  const imageUrls = new Map<string, string[]>();
  const imageHashes = new Map<string, string[]>();
  for (const image of imagesResult.data ?? []) {
    const productId = image.product_id as string;
    if (typeof image.original_url === "string") {
      const list = imageUrls.get(productId) ?? [];
      list.push(image.original_url);
      imageUrls.set(productId, list);
    }
    if (typeof image.perceptual_hash === "string") {
      const list = imageHashes.get(productId) ?? [];
      list.push(image.perceptual_hash);
      imageHashes.set(productId, list);
    }
  }

  const candidates: ProductIdentityRecord[] = products.map((row) => {
    const attributes = row.identity_attributes as ProductIdentityAttributes | null;
    return {
      id: row.id as string,
      brand_id: row.brand_id as string | null,
      brand_name: brandNames.get(row.brand_id as string) ?? null,
      designer_name: designerNames.get(row.designer_id as string) ?? null,
      name: row.name as string,
      category_name: categoryNames.get(row.category_id as string) ?? null,
      source_url: row.source_url as string | null,
      canonical_url: row.canonical_url as string | null,
      description: row.description as string | null,
      materials: row.materials as string | null,
      dimensions: row.dimensions as string | null,
      images: imageUrls.get(row.id as string) ?? [],
      identity_attributes: {
        ...(attributes ?? {}),
        imageHashes: [...new Set([...(attributes?.imageHashes ?? []), ...(imageHashes.get(row.id as string) ?? [])])],
      },
    };
  });
  const incoming: ProductIdentityRecord = {
    brand_id: opts.brandId,
    brand_name: opts.brandName,
    designer_name: opts.designerName,
    name: opts.name,
    category_name: opts.categoryName,
    source_url: opts.sourceUrl,
    canonical_url: opts.canonicalUrl,
    description: opts.description,
    materials: opts.materials,
    dimensions: opts.dimensions,
    images: opts.imageUrls,
    identity_attributes: opts.identityAttributes,
  };
  const index = createProductIdentityIndex(candidates);
  const first = index.findCandidates(incoming).find(({ resolution }) => resolution.decision !== "distinct");
  if (!first || first.resolution.decision === "distinct") return null;
  return {
    productId: first.product.id as string,
    decision: first.resolution.decision,
    reason: first.resolution.reason,
    confidence: first.resolution.confidence,
    evidence: first.resolution.evidence,
    resolution: first.resolution,
  };
}

export { ensureProductVisible };
