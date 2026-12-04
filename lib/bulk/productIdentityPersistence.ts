import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizedIdentityUrl } from "@/lib/bulk/canonicalSourceUrl";
import { createProductIdentityIndex, type ProductIdentityRecord } from "@/lib/bulk/productDuplicateIdentity";
import type {
  ProductIdentityAttributes,
  ProductIdentityResolution,
} from "@/lib/bulk/productIdentityResolution";

type EntityKind = "catalogue" | "project";

interface IdentityAlias {
  sourceUrl: string;
  normalizedUrl: string;
  sourceKind: "source" | "canonical" | "redirect" | "alternate";
  variantKey: string;
  metadata: Record<string, unknown>;
}

export interface ProductIdentityRegistration {
  conflictEntityId: string | null;
  conflictKind: EntityKind | null;
  reason: string | null;
}

export async function loadCatalogueIdentityIndex(
  supabase: SupabaseClient,
  brandId?: string,
): Promise<ReturnType<typeof createProductIdentityIndex>> {
  const pageSize = 500;
  const records: ProductIdentityRecord[] = [];
  for (let offset = 0; ; offset += pageSize) {
    let query = supabase
      .from("brand_catalogue_products")
      .select("id, brand_id, brand_name, designer_name, name, category_name, source_url, canonical_url, identity_attributes, description, materials, dimensions, images, primary_image_url, duplicate_of_id")
      .is("duplicate_of_id", null)
      .order("id")
      .range(offset, offset + pageSize - 1);
    if (brandId) query = query.eq("brand_id", brandId);
    const { data, error } = await query;
    if (error) throw new Error(error.message);
    records.push(...((data ?? []) as ProductIdentityRecord[]));
    if (!data || data.length < pageSize) return createProductIdentityIndex(records);
  }
}

function normalizedValue(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function variantKey(identity: ProductIdentityAttributes | null | undefined): string {
  const entries = Object.entries(identity?.variantAttributes ?? {})
    .map(([key, value]) => [normalizedValue(key), normalizedValue(Array.isArray(value) ? value.join("|") : String(value ?? ""))] as const)
    .filter(([key, value]) => key && value)
    .sort(([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue));
  const dimensions = identity?.dimensions;
  if (typeof dimensions === "string" && dimensions.trim()) {
    entries.push(["dimensions", normalizedValue(dimensions)]);
  } else if (dimensions && typeof dimensions === "object") {
    entries.push(["dimensions", normalizedValue(JSON.stringify(dimensions))]);
  }
  return entries.length ? JSON.stringify(entries) : "";
}

function aliasesFor(
  product: ProductIdentityRecord,
  originalSourceUrl: string,
  canonicalUrl: string | null,
): IdentityAlias[] {
  const urls: Array<{ url: string | null | undefined; sourceKind: IdentityAlias["sourceKind"] }> = [
    { url: originalSourceUrl, sourceKind: "source" },
    { url: canonicalUrl, sourceKind: "canonical" },
    { url: product.redirect_url, sourceKind: "redirect" },
    { url: product.identity_attributes?.redirectUrl, sourceKind: "redirect" },
    ...(product.alternate_urls ?? []).map((url) => ({ url, sourceKind: "alternate" as const })),
    ...(product.identity_attributes?.alternateUrls ?? []).map((url) => ({ url, sourceKind: "alternate" as const })),
  ];
  const variant = variantKey(product.identity_attributes);
  const deduplicated = new Map<string, IdentityAlias>();
  for (const candidate of urls) {
    if (!candidate.url) continue;
    const normalizedUrl = normalizedIdentityUrl(candidate.url);
    if (!normalizedUrl) continue;
    const key = `${normalizedUrl}\u0000${variant}`;
    if (!deduplicated.has(key)) {
      deduplicated.set(key, {
        sourceUrl: candidate.url,
        normalizedUrl,
        sourceKind: candidate.sourceKind,
        variantKey: variant,
        metadata: { productName: product.name ?? null },
      });
    }
  }
  return [...deduplicated.values()].sort((left, right) =>
    left.normalizedUrl.localeCompare(right.normalizedUrl) ||
    left.variantKey.localeCompare(right.variantKey));
}

function exactIdentityKeys(
  identity: ProductIdentityAttributes | null | undefined,
  brandId: string | null,
  scopeId: string | null,
  entityKind: EntityKind,
): Array<{ type: string; value: string; scope: string; metadata: Record<string, string> }> {
  const keys: Array<{ type: string; value: string; scope: string; metadata: Record<string, string> }> = [];
  for (const [rawType, rawValue] of Object.entries(identity?.identifiers ?? {})) {
    const type = normalizedValue(rawType).replace(/\s/g, "");
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const rawValueItem of values) {
      if (typeof rawValueItem !== "string" || !rawValueItem.trim()) continue;
      const value = rawValueItem.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!value) continue;
      if (/^(?:gtin|gtin8|gtin12|gtin13|gtin14|ean|upc)$/.test(type)) {
        keys.push({
          type: "gtin",
          value,
          scope: entityKind === "catalogue" ? "global" : scopeId ?? "global",
          metadata: { originalType: type },
        });
      } else if (/^(?:sku|productid|manufacturerid)$/.test(type)) {
        keys.push({
          type,
          value,
          scope: `${scopeId ?? "global"}:${brandId ?? normalizedValue(identity?.brandName ?? "unknown-brand")}`,
          metadata: { originalType: type },
        });
      }
    }
  }
  return keys.sort((left, right) =>
    left.type.localeCompare(right.type) ||
    left.scope.localeCompare(right.scope) ||
    left.value.localeCompare(right.value));
}

export function mergeProductIdentityAttributes(
  existing: ProductIdentityAttributes | null | undefined,
  incoming: ProductIdentityAttributes | null | undefined,
): ProductIdentityAttributes {
  const merged: ProductIdentityAttributes = { ...(existing ?? {}) };
  for (const [key, value] of Object.entries(incoming ?? {})) {
    if (value === null || value === undefined || value === "") continue;
    if (key === "identifiers" || key === "variantAttributes") continue;
    const current = merged[key as keyof ProductIdentityAttributes];
    if (current === null || current === undefined || current === "") {
      (merged as Record<string, unknown>)[key] = value;
    } else if (key === "alternateUrls" && Array.isArray(current) && Array.isArray(value)) {
      merged.alternateUrls = [...new Set([...current, ...value])];
    }
  }

  const existingIdentifiers = existing?.identifiers ?? {};
  const incomingIdentifiers = incoming?.identifiers ?? {};
  merged.identifiers = { ...existingIdentifiers };
  for (const [key, value] of Object.entries(incomingIdentifiers)) {
    if (value === null || value === undefined || value === "") continue;
    if (merged.identifiers[key] === undefined) merged.identifiers[key] = value;
  }

  const existingVariants = existing?.variantAttributes ?? {};
  merged.variantAttributes = { ...existingVariants };
  for (const [key, value] of Object.entries(incoming?.variantAttributes ?? {})) {
    if (value === null || value === undefined || value === "") continue;
    if (merged.variantAttributes[key] === undefined) merged.variantAttributes[key] = value;
  }
  return merged;
}

export async function registerProductIdentity(
  supabase: SupabaseClient,
  input: {
    entityKind: EntityKind;
    entityId: string;
    brandId: string | null;
    scopeId: string | null;
    product: ProductIdentityRecord;
    sourceUrl: string;
    canonicalUrl: string | null;
  },
): Promise<ProductIdentityRegistration> {
  const { data, error } = await supabase.rpc("register_product_identity_sources", {
    p_entity_kind: input.entityKind,
    p_entity_id: input.entityId,
    p_brand_id: input.brandId,
    p_scope_id: input.scopeId,
    p_aliases: aliasesFor(input.product, input.sourceUrl, input.canonicalUrl),
    p_keys: exactIdentityKeys(input.product.identity_attributes, input.brandId, input.scopeId, input.entityKind),
  });
  if (error) throw new Error(`Could not register product identity sources: ${error.message}`);
  const result = data as {
    conflictEntityId?: string | null;
    conflictKind?: EntityKind | null;
    reason?: string | null;
  } | null;
  return {
    conflictEntityId: result?.conflictEntityId ?? null,
    conflictKind: result?.conflictKind ?? null,
    reason: result?.reason ?? null,
  };
}

export async function recordProductIdentityDecision(
  supabase: SupabaseClient,
  input: {
    brandId: string | null;
    entityKind: EntityKind;
    entityId: string;
    candidateEntityKind: EntityKind;
    candidateEntityId: string;
    resolution: ProductIdentityResolution;
    sourceContext?: Record<string, unknown>;
  },
): Promise<void> {
  const { data: audit, error: auditError } = await supabase
    .from("product_identity_audit_log")
    .insert({
      brand_id: input.brandId,
      decision: input.resolution.decision,
      entity_kind: input.entityKind,
      entity_id: input.entityId,
      candidate_entity_kind: input.candidateEntityKind,
      candidate_entity_id: input.candidateEntityId,
      confidence: input.resolution.confidence,
      reason: input.resolution.reason,
      evidence: input.resolution.evidence,
      source_context: input.sourceContext ?? {},
    })
    .select("id")
    .single();
  if (auditError || !audit) throw new Error(`Could not write product identity audit: ${auditError?.message ?? "No audit record returned."}`);

  if (input.resolution.decision === "review" || input.resolution.decision === "related_variant") {
    const { error } = await supabase
      .from("product_identity_review_queue")
      .insert({
        brand_id: input.brandId,
        entity_kind: input.entityKind,
        entity_id: input.entityId,
        candidate_entity_kind: input.candidateEntityKind,
        candidate_entity_id: input.candidateEntityId,
        confidence: input.resolution.confidence,
        decision: input.resolution.decision,
        reason: input.resolution.reason,
        evidence: input.resolution.evidence,
      });
    if (error && error.code !== "23505") {
      throw new Error(`Could not add product identity review: ${error.message}`);
    }
  }
}
