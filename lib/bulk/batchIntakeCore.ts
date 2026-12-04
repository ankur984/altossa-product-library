import { isIP } from "node:net";
import { classifyFromPath } from "@/lib/bulk/classify";
import { normalizedIdentityUrl } from "@/lib/bulk/canonicalSourceUrl";

export type BatchSourceKind = "brand" | "collection" | "product";
export type BatchTransferRoute = "brand_import" | "global_catalogue";

export interface BatchSourceLink {
  url: string;
  kind: BatchSourceKind;
}

export function resolveBatchTransferRoute(input: {
  sourceType: string;
  groupSourceType?: string | null;
  needsReview?: boolean;
}): BatchTransferRoute {
  if (!input.needsReview &&
    (input.sourceType === "manufacturer_brand" || input.groupSourceType === "manufacturer_brand")) {
    return "brand_import";
  }
  return "global_catalogue";
}

export interface BatchBrandGroup {
  key: string;
  name: string;
  websiteUrl: string;
  sourceLinks: BatchSourceLink[];
  estimatedSize: number;
  order: number;
}

export interface ParsedBatchInput {
  sourceLinks: BatchSourceLink[];
  brandGroups: BatchBrandGroup[];
  inputCount: number;
  duplicateCount: number;
  invalidCount: number;
  invalidLines: string[];
}

const PRIVATE_IPV4 = /^(?:0|10|127|169\.254|192\.168)\./;
const CATEGORY_QUERY_KEYS = new Set([
  "c",
  "category",
  "category_id",
  "collection",
  "filter",
  "page",
  "product_type",
  "type",
  "tipologia",
]);

function isPrivateHost(host: string): boolean {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, "");
  const ipVersion = isIP(lower);
  if (ipVersion === 4) {
    return PRIVATE_IPV4.test(lower) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(lower);
  }
  if (ipVersion === 6) {
    return lower === "::1" || lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:");
  }
  return lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local");
}

export function normalizeBatchUrl(value: string): string | null {
  const input = value.trim().replace(/^[<("'`]+|[>),.;'"`]+$/g, "");
  if (!input) return null;
  try {
    const url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(input) ? input : `https://${input}`);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || isPrivateHost(url.hostname)) {
      return null;
    }
    if (isIP(url.hostname.replace(/^\[|\]$/g, "")) === 0 && !url.hostname.includes(".")) return null;
    url.hash = "";
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    if ((url.protocol === "https:" && url.port === "443") || (url.protocol === "http:" && url.port === "80")) {
      url.port = "";
    }
    if (url.pathname.length > 1) url.pathname = url.pathname.replace(/\/+$/, "");
    const query = [...url.searchParams.entries()]
      .filter(([name]) => !/^utm_/i.test(name) && !["fbclid", "gclid", "ref"].includes(name.toLowerCase()))
      .sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv));
    url.search = "";
    for (const [name, value] of query) url.searchParams.append(name, value);
    return url.toString();
  } catch {
    return null;
  }
}

function classifySource(url: string): BatchSourceKind {
  const pathKind = classifyFromPath(url);
  if (pathKind === "product") return "product";
  if (pathKind === "collection") return "collection";
  if (pathKind === "brand") return "brand";

  const parsed = new URL(url);
  const segments = parsed.pathname.split("/").filter(Boolean);
  const isLanguageHome = segments.length === 1 && /^[a-z]{2}(?:-[a-z]{2})?$/i.test(segments[0]);
  if (segments.length === 0 || isLanguageHome) return "brand";
  return "collection";
}

function sourceKey(source: BatchSourceLink): string {
  return `${source.kind}\u0000${source.url}`;
}

function brandDisplayName(host: string): string {
  const stem = host.split(".")[0].replace(/[-_]+/g, " ");
  return stem.replace(/\b\p{L}/gu, (letter) => letter.toLocaleUpperCase());
}

function groupByBrand(sourceLinks: BatchSourceLink[]): BatchBrandGroup[] {
  const groups = new Map<string, BatchBrandGroup>();
  for (const link of sourceLinks) {
    const url = new URL(link.url);
    const host = url.hostname.replace(/^www\./, "").toLowerCase();
    const current = groups.get(host);
    if (current) {
      current.sourceLinks.push(link);
      if (link.kind === "brand") current.websiteUrl = link.url;
    } else {
      groups.set(host, {
        key: host,
        name: brandDisplayName(host),
        websiteUrl: link.kind === "brand" ? link.url : `${url.origin}/`,
        sourceLinks: [link],
        estimatedSize: 0,
        order: 0,
      });
    }
  }

  return [...groups.values()]
    .map((group) => {
      const sourceLinks = [...group.sourceLinks].sort((left, right) =>
        ({ product: 0, collection: 1, brand: 2 }[left.kind] -
          { product: 0, collection: 1, brand: 2 }[right.kind]));
      const estimatedSize = sourceLinks.reduce((size, source) =>
        size + (source.kind === "product" ? 1 : source.kind === "collection" ? 100 : 1_000), 0);
      return { ...group, sourceLinks, estimatedSize };
    })
    .sort((left, right) => left.estimatedSize - right.estimatedSize || left.key.localeCompare(right.key))
    .map((group, order) => ({ ...group, order }));
}

export function parseBatchInput(text: string): ParsedBatchInput {
  const tokens = text.split(/[\s,;]+/).filter(Boolean);
  const sourceLinks: BatchSourceLink[] = [];
  const seen = new Set<string>();
  const invalidLines: string[] = [];
  let duplicateCount = 0;

  for (const token of tokens) {
    const url = normalizeBatchUrl(token);
    if (!url) {
      invalidLines.push(token.slice(0, 200));
      continue;
    }
    const source = { url, kind: classifySource(url) };
    const key = sourceKey(source);
    if (seen.has(key)) {
      duplicateCount++;
      continue;
    }
    seen.add(key);
    sourceLinks.push(source);
  }

  return {
    sourceLinks,
    brandGroups: groupByBrand(sourceLinks),
    inputCount: tokens.length,
    duplicateCount,
    invalidCount: invalidLines.length,
    invalidLines: invalidLines.slice(0, 20),
  };
}

export function productIdentityKey(url: string): string {
  const normalized = normalizedIdentityUrl(url) ?? normalizeBatchUrl(url) ?? url;
  try {
    const parsed = new URL(normalized);
    const kept = [...parsed.searchParams.entries()]
      .filter(([name]) => !CATEGORY_QUERY_KEYS.has(name.toLowerCase()))
      .sort(([ak, av], [bk, bv]) => ak.localeCompare(bk) || av.localeCompare(bv));
    parsed.search = "";
    for (const [name, value] of kept) parsed.searchParams.append(name, value);
    return parsed.toString();
  } catch {
    return normalized;
  }
}

export function sortBatchBrandJobs<T extends { estimated_size: number; brand_key: string }>(jobs: T[]): T[] {
  return [...jobs].sort((left, right) =>
    left.estimated_size - right.estimated_size || left.brand_key.localeCompare(right.brand_key));
}

export interface BatchReviewItem {
  status: string;
  source_kinds?: string[] | null;
  needs_attention?: boolean | null;
}

export interface BatchReviewJob {
  status: string;
}

export interface BatchReviewEntity {
  status: string;
  entity_type: string;
  approved: boolean;
  reviewed_at?: string | null;
}

export function calculateBatchEntityReviewTotals(entities: BatchReviewEntity[]) {
  const isReviewed = (entity: BatchReviewEntity) =>
    entity.approved && isSupportedBatchEntityType(entity.entity_type) && Boolean(entity.reviewed_at) &&
    ["extracted", "duplicate", "committed"].includes(entity.status);
  return {
    extracted: entities.filter((entity) =>
      ["extracted", "duplicate", "committed"].includes(entity.status),
    ).length,
    uncertain: entities.filter((entity) =>
      entity.status === "uncertain" ||
      (entity.entity_type === "unknown" &&
        !["ignored", "failed", "committed"].includes(entity.status)),
    ).length,
    approved: entities.filter(isReviewed).length,
    unapproved: entities.filter((entity) =>
      ["extracted", "duplicate"].includes(entity.status) &&
      isSupportedBatchEntityType(entity.entity_type) &&
      !isReviewed(entity),
    ).length,
    ignored: entities.filter((entity) => entity.status === "ignored").length,
    committed: entities.filter((entity) => entity.status === "committed").length,
  };
}

export interface BatchTransferPreviewItem {
  status: string;
  approved: boolean;
  reviewed_at: string | null;
  transfer_route?: string | null;
}

export interface BatchTransferPreviewEntity {
  status: string;
  entity_type: string;
  approved: boolean;
  reviewed_at: string | null;
  source_url: string;
  parent_source_url?: string | null;
  relationship_type?: string | null;
}

export const SUPPORTED_BATCH_ENTITY_TYPES = [
  "designer",
  "artist_artisan",
  "workshop",
  "association",
  "directory",
  "gallery_curator",
  "marketplace",
] as const;

const supportedBatchEntityTypes = new Set<string>(SUPPORTED_BATCH_ENTITY_TYPES);

export function isSupportedBatchEntityType(entityType: string): boolean {
  return supportedBatchEntityTypes.has(entityType);
}

export function buildBatchTransferPreview(
  items: BatchTransferPreviewItem[],
  entities: BatchTransferPreviewEntity[],
) {
  const eligibleItems = items.filter((item) =>
    item.approved && Boolean(item.reviewed_at) &&
    ["extracted", "duplicate"].includes(item.status),
  );
  const eligibleEntities = entities.filter((entity) =>
    entity.approved && Boolean(entity.reviewed_at) &&
    ["extracted", "duplicate"].includes(entity.status) &&
    isSupportedBatchEntityType(entity.entity_type),
  );
  const unsupportedEntityRows = entities.filter((entity) =>
    ["extracted", "duplicate"].includes(entity.status) &&
    entity.entity_type !== "unknown" &&
    !isSupportedBatchEntityType(entity.entity_type),
  );
  const unsupportedEntityTypes = unsupportedEntityRows.reduce<Record<string, number>>((counts, entity) => {
    counts[entity.entity_type] = (counts[entity.entity_type] ?? 0) + 1;
    return counts;
  }, {});
  const eligibleSources = new Set(eligibleEntities.map((entity) => entity.source_url));
  const relationships = eligibleEntities.filter((entity) =>
    Boolean(entity.parent_source_url && entity.relationship_type &&
      eligibleSources.has(entity.parent_source_url)),
  ).length;
  return {
    products: eligibleItems.filter((item) => item.status === "extracted").length,
    duplicateProducts: eligibleItems.filter((item) => item.status === "duplicate").length,
    brandImportProducts: eligibleItems.filter((item) =>
      item.transfer_route === "brand_import",
    ).length,
    globalLibraryProducts: eligibleItems.filter((item) =>
      item.transfer_route !== "brand_import",
    ).length,
    entities: eligibleEntities.filter((entity) => entity.status === "extracted").length,
    duplicateEntities: eligibleEntities.filter((entity) => entity.status === "duplicate").length,
    relationships,
    unapprovedProducts: items.filter((item) =>
      ["extracted", "duplicate"].includes(item.status) &&
      !(item.approved && item.reviewed_at),
    ).length,
    unapprovedEntities: entities.filter((entity) =>
      ["extracted", "duplicate"].includes(entity.status) &&
      !(entity.approved && entity.reviewed_at) &&
      isSupportedBatchEntityType(entity.entity_type),
    ).length,
    unsupportedEntities: unsupportedEntityRows.length,
    unsupportedEntityTypes,
    uncertainEntities: entities.filter((entity) =>
      entity.status === "uncertain" ||
      (entity.entity_type === "unknown" &&
        !["ignored", "failed", "committed"].includes(entity.status)),
    ).length,
    ignoredEntities: entities.filter((entity) => entity.status === "ignored").length,
    failedEntities: entities.filter((entity) => entity.status === "failed").length,
    failedProducts: items.filter((item) => item.status === "failed").length,
  };
}

export function calculateBatchReviewTotals(items: BatchReviewItem[], jobs: BatchReviewJob[]) {
  const reviewed = items.filter((item) => ["extracted", "duplicate", "committed"].includes(item.status));
  const hasSource = (kind: BatchSourceKind) => reviewed.filter((item) => item.source_kinds?.includes(kind)).length;
  return {
    brandsDiscovered: jobs.length,
    brandsImported: jobs.filter((job) => job.status === "complete").length,
    productsExtracted: reviewed.length,
    directProductProducts: hasSource("product"),
    categoryDiscoveredProducts: hasSource("collection"),
    brandImportProducts: hasSource("brand"),
    sourceOverlaps: reviewed.filter((item) => (item.source_kinds?.length ?? 0) > 1).length,
    duplicates: items.filter((item) => item.status === "duplicate").length,
    failed: items.filter((item) => item.status === "failed").length +
      jobs.filter((job) => job.status === "failed" || job.status === "partial").length,
    needsAttention: items.filter((item) => item.needs_attention === true).length,
  };
}

export interface BatchCommitItem {
  id: string;
  approved: boolean;
  sourceUrl: string;
  categoryHints: unknown;
}

export interface BatchCommitBrand {
  id: string;
  name: string;
  websiteUrl: string;
  items: BatchCommitItem[];
}

export interface BatchCommitAdapter<Result> {
  importBrand(input: BatchCommitBrand): Promise<Result>;
}

export async function commitApprovedBatchItems<Result>(
  brands: BatchCommitBrand[],
  adapter: BatchCommitAdapter<Result>,
): Promise<Array<{ brandId: string; result: Result }>> {
  const results: Array<{ brandId: string; result: Result }> = [];
  for (const brand of brands) {
    const approvedItems = brand.items.filter((item) => item.approved);
    if (approvedItems.length === 0) continue;
    results.push({
      brandId: brand.id,
      result: await adapter.importBrand({ ...brand, items: approvedItems }),
    });
  }
  return results;
}
