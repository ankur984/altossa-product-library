const LOCALE_SEGMENTS = new Set([
  "ar", "bg", "ca", "cs", "da", "de", "el", "en", "es", "et", "fa", "fi",
  "fr", "he", "hi", "hr", "hu", "id", "is", "it", "ja", "ko", "lt", "lv",
  "ms", "nb", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sr", "sv", "th",
  "tr", "uk", "vi", "zh",
]);

function normalizedIdentityUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const segments = parsed.pathname.split("/").filter(Boolean);
    let normalizedSegments = segments;
    if (segments.length > 1) {
      const locale = segments[0].toLowerCase();
      if (LOCALE_SEGMENTS.has(locale.split("-")[0]) && /^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(locale)) {
        normalizedSegments = segments.slice(1);
      }
    }
    parsed.pathname = normalizedSegments.length ? `/${normalizedSegments.join("/")}` : "/";
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    const kept = [...parsed.searchParams.entries()]
      .filter(([name]) => !/^utm_/i.test(name) && !/^(?:fbclid|gclid|dclid|msclkid|ref)$/i.test(name))
      .sort(([leftName, leftValue], [rightName, rightValue]) =>
        leftName.localeCompare(rightName) || leftValue.localeCompare(rightValue));
    parsed.search = "";
    for (const [name, value] of kept) parsed.searchParams.append(name, value);
    return parsed.toString();
  } catch {
    return null;
  }
}

export interface ProductIdentityAttributes {
  identifiers?: Record<string, string | string[] | null | undefined>;
  modelName?: string | null;
  productGroupId?: string | null;
  collectionName?: string | null;
  brandName?: string | null;
  designerName?: string | null;
  productType?: string | null;
  dimensions?: string | Record<string, string | number | null | undefined> | null;
  materials?: string | string[] | null;
  variantAttributes?: Record<string, string | string[] | null | undefined>;
  imageHashes?: string[];
  alternateUrls?: string[];
  redirectUrl?: string | null;
  brandImportQa?: {
    imageLowConfidence?: boolean;
    extractedBrandName?: string | null;
    extractedCategory?: string | null;
  };
}

function modelSimilarity(a: string, b: string): number {
  const left = new Set(normalizeText(a).split(" ").filter((part) => part.length > 1 || /^\d+$/.test(part)));
  const right = new Set(normalizeText(b).split(" ").filter((part) => part.length > 1 || /^\d+$/.test(part)));
  if (!left.size || !right.size) return 0;
  let overlap = 0;
  for (const part of left) if (right.has(part)) overlap++;
  return overlap / (left.size + right.size - overlap);
}

export interface ProductIdentityRecord {
  id?: string;
  brand_id?: string | null;
  brand_name?: string | null;
  designer_name?: string | null;
  name?: string | null;
  category_name?: string | null;
  source_url?: string | null;
  canonical_url?: string | null;
  alternate_urls?: string[];
  redirect_url?: string | null;
  description?: string | null;
  materials?: string | null;
  dimensions?: string | null;
  images?: unknown;
  primary_image_url?: unknown;
  identity_attributes?: ProductIdentityAttributes | null;
}

export type IdentityDecision = "auto_merge" | "review" | "related_variant" | "distinct";

export interface ProductIdentityResolution {
  decision: IdentityDecision;
  confidence: number;
  reason: string;
  evidence: string[];
  sharedImages: number;
  relation: "same_product" | "variant" | "related" | "separate";
}

export interface ProductIdentityMatch extends ProductIdentityResolution {
  decision: "auto_merge";
}

export interface ProductIdentityCandidate<T extends ProductIdentityRecord = ProductIdentityRecord> {
  product: T;
  resolution: ProductIdentityResolution;
}

const GENERIC_TOKENS = new Set([
  "a", "an", "and", "by", "collection", "contemporary", "design", "designed",
  "for", "from", "furniture", "modern", "of", "the", "with", "new",
  "sofa", "sofas", "couch", "couches", "armchair", "armchairs", "chair", "chairs",
  "poltrona", "poltrone", "divano", "divani", "tavolo", "tavoli", "table", "tables",
  "letto", "letti", "bed", "beds", "lounge", "outdoor", "indoor", "moderno", "moderna",
  "moderne", "moderne", "modernes", "moderna", "moderno", "sedia", "sedie", "stool",
  "stools", "pouf", "design", "de", "di", "da", "la", "le", "il", "un", "una",
]);

const IDENTIFIER_WEIGHT: Record<string, number> = {
  gtin: 0.995,
  gtin8: 0.995,
  gtin12: 0.995,
  gtin13: 0.995,
  gtin14: 0.995,
  ean: 0.995,
  upc: 0.995,
  sku: 0.99,
  manufacturerid: 0.985,
  productid: 0.985,
  mpn: 0.94,
};

function text(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim();
}

function normalizeText(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ");
}

function tokens(value: string): string[] {
  return normalizeText(value)
    .split(" ")
    .filter((token) => token.length > 1 && !GENERIC_TOKENS.has(token));
}

function similarity(a: string, b: string): number {
  const left = new Set(tokens(a));
  const right = new Set(tokens(b));
  if (left.size === 0 || right.size === 0) return 0;
  let overlap = 0;
  for (const token of left) if (right.has(token)) overlap += 1;
  return overlap / (left.size + right.size - overlap);
}

function normalizedIdentifierValues(
  identity: ProductIdentityAttributes | null | undefined,
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const [rawType, rawValue] of Object.entries(identity?.identifiers ?? {})) {
    const type = normalizeText(rawType).replace(/\s/g, "");
    const values = Array.isArray(rawValue) ? rawValue : [rawValue];
    for (const value of values) {
      if (typeof value !== "string" && typeof value !== "number") continue;
      const normalized = String(value).toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (!normalized) continue;
      const set = result.get(type) ?? new Set<string>();
      set.add(normalized);
      result.set(type, set);
    }
  }
  return result;
}

function intersect<T>(left: Set<T>, right: Set<T>): T[] {
  return [...left].filter((value) => right.has(value));
}

function brandKey(product: ProductIdentityRecord): string {
  const source = text(product.identity_attributes?.brandName) || text(product.brand_name);
  return normalizeText(source) || text(product.brand_id).toLowerCase();
}

function modelKey(product: ProductIdentityRecord): string {
  const explicit = text(product.identity_attributes?.modelName);
  if (explicit) return normalizeText(explicit);
  const parts = normalizeText(text(product.name)).split(" ").filter(Boolean);
  const modelIndex = parts.findIndex((part) => part.length > 1 && !GENERIC_TOKENS.has(part));
  if (modelIndex < 0) return "";
  const modelParts = [parts[modelIndex]];
  const followingNumber = parts[modelIndex + 1];
  if (followingNumber && /^\d+[a-z]?$/.test(followingNumber)) modelParts.push(followingNumber);
  return modelParts.join(" ");
}

function collectionKey(product: ProductIdentityRecord): string {
  return normalizeText(text(product.identity_attributes?.collectionName));
}

function productTypeFamily(product: ProductIdentityRecord): string {
  const raw = normalizeText(
    text(product.identity_attributes?.productType) || text(product.category_name),
  );
  const families: Array<[string, RegExp]> = [
    ["bundle", /\b(bundle|set|pack|kit|composizione|complementi)\b/],
    ["accessory", /\b(accessory|accessories|accessories|accessoire|accessorio|accessori|tray|vassoio|cuscino|cushion)\b/],
    ["sofa", /\b(sofa|sofas|couch|couches|divano|divani|canape|canape)\b/],
    ["chair", /\b(chair|chairs|armchair|armchairs|poltrona|poltrone|sedia|sedie|stool|stools|sgabello|sgabelli)\b/],
    ["table", /\b(table|tables|tavolo|tavoli|desk|desks|scrivania|scrivanie|console|consoles|coffee table|side table)\b/],
    ["bed", /\b(bed|beds|letto|letti)\b/],
    ["lighting", /\b(light|lighting|lamp|lamps|lampada|lampade|luminaire|luminaires)\b/],
    ["storage", /\b(storage|cabinet|cabinets|wardrobe|wardrobes|madia|madie|credenza|credenze)\b/],
    ["rug", /\b(rug|rugs|carpet|carpets|tappeto|tappeti)\b/],
    ["mirror", /\b(mirror|mirrors|specchio|specchi)\b/],
  ];
  return families.find(([, pattern]) => pattern.test(raw))?.[0] ?? "";
}

function designerKey(product: ProductIdentityRecord): string {
  return normalizeText(text(product.identity_attributes?.designerName) || text(product.designer_name));
}

function identityUrls(product: ProductIdentityRecord): Set<string> {
  const candidates = [
    product.source_url,
    product.canonical_url,
    product.redirect_url,
    product.identity_attributes?.redirectUrl,
    ...(product.alternate_urls ?? []),
    ...(product.identity_attributes?.alternateUrls ?? []),
  ];
  return new Set(candidates.map(normalizedIdentityUrl).filter((value): value is string => Boolean(value)));
}

function imageAssets(product: ProductIdentityRecord): Set<string> {
  const imageValues = Array.isArray(product.images) ? product.images : [];
  const urls = [...imageValues, product.primary_image_url].filter(
    (value): value is string => typeof value === "string" && Boolean(value),
  );
  const keys = new Set<string>();
  for (const value of urls) {
    try {
      const parsed = new URL(value);
      const filename = decodeURIComponent(parsed.pathname.split("/").pop() ?? "");
      const stem = filename
        .replace(/\.(?:avif|gif|jpe?g|png|svg|webp)$/i, "")
        .replace(/-\d+x\d+$/i, "")
        .replace(/(?:[-_](?:thumb|thumbnail|small|medium|large|zoom|detail|main))$/i, "")
        .toLowerCase();
      const key = normalizeText(stem);
      if (key.length >= 5) keys.add(key);
    } catch {
      continue;
    }
  }
  return keys;
}

function perceptualImageMatches(left: ProductIdentityRecord, right: ProductIdentityRecord): number {
  const leftHashes = left.identity_attributes?.imageHashes ?? [];
  const rightHashes = right.identity_attributes?.imageHashes ?? [];
  let matches = 0;
  const used = new Set<number>();
  for (const leftHash of leftHashes) {
    if (!/^[a-f0-9]{16}$/i.test(leftHash)) continue;
    let bestIndex = -1;
    let bestDistance = Number.POSITIVE_INFINITY;
    for (let index = 0; index < rightHashes.length; index++) {
      if (used.has(index) || !/^[a-f0-9]{16}$/i.test(rightHashes[index])) continue;
      let distance = 0;
      for (let charIndex = 0; charIndex < 16; charIndex++) {
        let bits = parseInt(leftHash[charIndex], 16) ^ parseInt(rightHashes[index][charIndex], 16);
        while (bits) {
          distance += bits & 1;
          bits >>= 1;
        }
      }
      if (distance < bestDistance) {
        bestDistance = distance;
        bestIndex = index;
      }
    }
    if (bestIndex >= 0 && bestDistance <= 8) {
      used.add(bestIndex);
      matches++;
    }
  }
  return matches;
}

function identifierEvidence(
  left: ProductIdentityRecord,
  right: ProductIdentityRecord,
): { matching: string[]; conflicting: string[]; score: number } {
  const leftIds = normalizedIdentifierValues(left.identity_attributes);
  const rightIds = normalizedIdentifierValues(right.identity_attributes);
  const matching: string[] = [];
  const conflicting: string[] = [];
  let score = 0;
  for (const [type, leftValues] of leftIds) {
    const rightValues = rightIds.get(type);
    if (!rightValues) continue;
    const shared = intersect(leftValues, rightValues);
    if (shared.length) {
      matching.push(`${type}:${shared[0]}`);
      score = Math.max(score, IDENTIFIER_WEIGHT[type] ?? 0.93);
    } else {
      conflicting.push(type);
    }
  }
  return { matching, conflicting, score };
}

function structuredVariantValues(product: ProductIdentityRecord): Map<string, Set<string>> {
  const values = new Map<string, Set<string>>();
  for (const [rawKey, rawValue] of Object.entries(product.identity_attributes?.variantAttributes ?? {})) {
    const key = normalizeText(rawKey).replace(/\s/g, "");
    const items = Array.isArray(rawValue) ? rawValue : [rawValue];
    const normalized = new Set(
      items
        .filter((item): item is string => typeof item === "string")
        .map(normalizeText)
        .filter(Boolean),
    );
    if (normalized.size) values.set(key, normalized);
  }
  return values;
}

function hasVariantConflict(
  left: ProductIdentityRecord,
  right: ProductIdentityRecord,
): { conflict: boolean; details: string[] } {
  const leftValues = structuredVariantValues(left);
  const rightValues = structuredVariantValues(right);
  const details: string[] = [];
  for (const [key, a] of leftValues) {
    const b = rightValues.get(key);
    if (b && !intersect(a, b).length) details.push(key);
  }

  const leftDimensions = left.identity_attributes?.dimensions ?? left.dimensions;
  const rightDimensions = right.identity_attributes?.dimensions ?? right.dimensions;
  if (typeof leftDimensions === "string" && typeof rightDimensions === "string") {
    const a = leftDimensions.match(/\d+(?:[.,]\d+)?/g)?.map((value) => Number(value.replace(",", "."))) ?? [];
    const b = rightDimensions.match(/\d+(?:[.,]\d+)?/g)?.map((value) => Number(value.replace(",", "."))) ?? [];
    if (a.length > 0 && a.length === b.length && a.some((value, index) => Math.abs(value - b[index]) > 0.01)) {
      details.push("dimensions");
    }
  }
  return { conflict: details.length > 0, details };
}

export function resolveProductIdentity(
  left: ProductIdentityRecord,
  right: ProductIdentityRecord,
): ProductIdentityResolution {
  const evidence: string[] = [];
  const leftBrand = brandKey(left);
  const rightBrand = brandKey(right);
  const brandConflict = Boolean(leftBrand && rightBrand && leftBrand !== rightBrand);
  const identifier = identifierEvidence(left, right);
  const sameUrls = intersect(identityUrls(left), identityUrls(right));
  const sameBrand = Boolean(leftBrand && rightBrand && leftBrand === rightBrand);
  const leftModel = modelKey(left);
  const rightModel = modelKey(right);
  const modelSimilarityScore = leftModel && rightModel ? modelSimilarity(leftModel, rightModel) : 0;
  const nameSimilarity = similarity(text(left.name), text(right.name));
  const leftImages = imageAssets(left);
  const rightImages = imageAssets(right);
  const sharedAssets = intersect(leftImages, rightImages).length;
  const similarVisualImages = perceptualImageMatches(left, right);
  const sharedImages = Math.max(sharedAssets, similarVisualImages);
  const imageRatio = sharedImages / Math.max(
    1,
    Math.min(
      leftImages.size + (left.identity_attributes?.imageHashes?.length ?? 0),
      rightImages.size + (right.identity_attributes?.imageHashes?.length ?? 0),
    ),
  );
  const sameDesigner = Boolean(designerKey(left) && designerKey(left) === designerKey(right));
  const sameCollection = Boolean(collectionKey(left) && collectionKey(left) === collectionKey(right));
  const variant = hasVariantConflict(left, right);
  const sameProductGroup = Boolean(
    text(left.identity_attributes?.productGroupId) &&
    normalizeText(text(left.identity_attributes?.productGroupId)) ===
      normalizeText(text(right.identity_attributes?.productGroupId)),
  );
  const sameModel = Boolean(leftModel && rightModel && modelSimilarityScore >= 0.8);
  const leftType = productTypeFamily(left);
  const rightType = productTypeFamily(right);
  const productTypeConflict = Boolean(leftType && rightType && leftType !== rightType);

  if (sameBrand) evidence.push("brand_matches");
  if (sameModel) evidence.push("model_name_matches");
  if (nameSimilarity >= 0.8) evidence.push("product_names_are_similar");
  if (sameDesigner) evidence.push("designer_matches");
  if (sameCollection) evidence.push("collection_matches");
  if (sharedImages > 0) evidence.push(`${sharedImages}_image_asset_names_match`);
  if (similarVisualImages > 0) evidence.push(`${similarVisualImages}_perceptual_image_hashes_match`);
  if (sameProductGroup) evidence.push("product_group_identifier_matches");
  if (sameUrls.length) evidence.push("normalized_source_or_alternate_url_matches");
  if (identifier.matching.length) evidence.push(`identifier_matches:${identifier.matching.join(",")}`);
  if (identifier.conflicting.length) evidence.push(`identifiers_conflict:${identifier.conflicting.join(",")}`);
  if (variant.conflict) evidence.push(`variant_attributes_differ:${variant.details.join(",")}`);
  if (brandConflict) evidence.push("brand_identity_conflicts");
  if (productTypeConflict) evidence.push(`product_type_conflicts:${leftType}/${rightType}`);

  const variantRelation = (reason: string): ProductIdentityResolution => ({
    decision: "related_variant",
    confidence: Math.max(0.9, Math.min(0.99, identifier.score || (sameModel ? 0.93 : 0.9))),
    reason,
    evidence,
    sharedImages,
    relation: "variant",
  });

  if (variant.conflict && (sameModel || sameProductGroup || identifier.matching.length > 0)) {
    return variantRelation("The records share a model or identifier but have different explicit variant or dimension values.");
  }

  const hasSharedGtin = identifier.matching.some((item) => /^(?:gtin(?:8|12|13|14)?|ean|upc):/.test(item));
  const hasSharedSku = identifier.matching.some((item) => item.startsWith("sku:"));
  const hasSharedScopedId = identifier.matching.some((item) => /^(?:manufacturerid|productid):/.test(item));
  if (productTypeConflict && identifier.matching.length > 0) {
    return {
      decision: "review",
      confidence: Math.max(0.85, identifier.score),
      reason: "A stable identifier agrees but the product types conflict; retain both records pending review.",
      evidence,
      sharedImages,
      relation: "related",
    };
  }
  if ((hasSharedGtin || hasSharedSku || hasSharedScopedId) && !brandConflict) {
    return {
      decision: "auto_merge",
      confidence: identifier.score,
      reason: "A stable product identifier matches and no explicit variant conflict was found.",
      evidence,
      sharedImages,
      relation: "same_product",
    };
  }

  if (sameUrls.length && !brandConflict) {
    if (productTypeConflict) {
      return {
        decision: "review",
        confidence: 0.85,
        reason: "A source URL agrees but extracted product types conflict; the records need review before merging.",
        evidence,
        sharedImages,
        relation: "related",
      };
    }
    return {
      decision: "auto_merge",
      confidence: 0.995,
      reason: "A normalized source, canonical, redirect, or declared alternate-language URL is shared.",
      evidence,
      sharedImages,
      relation: "same_product",
    };
  }

  if (brandConflict && !hasSharedGtin) {
    return {
      decision: "distinct",
      confidence: 0.99,
      reason: "The records have conflicting manufacturer brands and no globally strong identifier agrees.",
      evidence,
      sharedImages,
      relation: "separate",
    };
  }

  if (productTypeConflict && !identifier.matching.length) {
    return {
      decision: "distinct",
      confidence: 0.97,
      reason: "The records identify different product types; category or name overlap is not enough to treat them as one item.",
      evidence,
      sharedImages,
      relation: "separate",
    };
  }

  if (sameProductGroup || (identifier.matching.length > 0 && identifier.matching.every((item) => item.startsWith("mpn:")))) {
    return {
      decision: "review",
      confidence: Math.max(0.72, identifier.score),
      reason: "A model-family identifier matches, but it may identify a family rather than one purchasable variant.",
      evidence,
      sharedImages,
      relation: "related",
    };
  }

  const categorySimilarity = similarity(text(left.category_name), text(right.category_name));
  const confidence = Math.min(
    0.94,
    (sameBrand ? 0.12 : 0) +
      (sameModel ? 0.27 : modelSimilarityScore * 0.18) +
      Math.min(0.2, nameSimilarity * 0.2) +
      (sameDesigner ? 0.08 : 0) +
      (sameCollection ? 0.05 : 0) +
      Math.min(0.19, imageRatio * 0.19) +
      (categorySimilarity >= 0.8 ? 0.02 : 0),
  );
  const strongEvidenceCount = [
    sameBrand,
    sameModel,
    nameSimilarity >= 0.8,
    sameDesigner,
    sameCollection,
    imageRatio >= 0.75 && sharedImages >= 2,
  ].filter(Boolean).length;

  if (!brandConflict && confidence >= 0.4) {
    return {
      decision: "review",
      confidence,
      reason: "Supporting product attributes overlap, but there is not enough independent identity evidence to merge automatically.",
      evidence,
      sharedImages,
      relation: "related",
    };
  }

  if (!brandConflict && confidence >= 0.94 && strongEvidenceCount >= 4) {
    return {
      decision: "auto_merge",
      confidence,
      reason: "Multiple independent product attributes corroborate the same identity.",
      evidence,
      sharedImages,
      relation: "same_product",
    };
  }

  return {
    decision: "distinct",
    confidence,
    reason: "No sufficiently strong identity evidence connects the records.",
    evidence,
    sharedImages,
    relation: "separate",
  };
}

export function matchProductIdentity(
  left: ProductIdentityRecord,
  right: ProductIdentityRecord,
): ProductIdentityMatch | null {
  const resolution = resolveProductIdentity(left, right);
  return resolution.decision === "auto_merge" ? { ...resolution, decision: "auto_merge" } : null;
}

function candidateKeys(product: ProductIdentityRecord): Set<string> {
  const keys = new Set<string>();
  const brand = brandKey(product);
  for (const url of identityUrls(product)) keys.add(`url:${url}`);
  for (const [type, values] of normalizedIdentifierValues(product.identity_attributes)) {
    for (const value of values) keys.add(`identifier:${type}:${value}`);
  }
  const model = modelKey(product);
  if (model) keys.add(`model:${brand}:${model}`);
  for (const token of tokens(text(product.name))) {
    if (token.length >= 4) keys.add(`name:${brand}:${token}`);
  }
  const groupId = normalizeText(text(product.identity_attributes?.productGroupId));
  if (groupId) keys.add(`group:${groupId}`);
  for (const image of imageAssets(product)) keys.add(`image:${image}`);
  for (const hash of product.identity_attributes?.imageHashes ?? []) {
    if (!/^[a-f0-9]{16}$/i.test(hash)) continue;
    const binary = hash.toLowerCase().split("").map((char) => parseInt(char, 16).toString(2).padStart(4, "0")).join("");
    for (let offset = 0; offset < 64; offset += 2) {
      keys.add(`phash:${offset / 2}:${binary.slice(offset, offset + 2)}`);
    }
  }
  return keys;
}

export class ProductIdentityIndex<T extends ProductIdentityRecord = ProductIdentityRecord> {
  private readonly products: T[] = [];
  private readonly postings = new Map<string, Set<number>>();
  private readonly positionsById = new Map<string, number>();

  constructor(products: T[] = []) {
    for (const product of products) this.add(product);
  }

  add(product: T): void {
    const existingPosition = product.id ? this.positionsById.get(product.id) : undefined;
    if (existingPosition !== undefined) {
      this.products[existingPosition] = product;
      for (const key of candidateKeys(product)) {
        const entries = this.postings.get(key) ?? new Set<number>();
        entries.add(existingPosition);
        this.postings.set(key, entries);
      }
      return;
    }

    const index = this.products.length;
    this.products.push(product);
    if (product.id) this.positionsById.set(product.id, index);
    for (const key of candidateKeys(product)) {
      const entries = this.postings.get(key) ?? new Set<number>();
      entries.add(index);
      this.postings.set(key, entries);
    }
  }

  findCandidates(product: ProductIdentityRecord): ProductIdentityCandidate<T>[] {
    const indices = new Set<number>();
    for (const key of candidateKeys(product)) {
      for (const index of this.postings.get(key) ?? []) indices.add(index);
    }
    return [...indices]
      .map((index) => this.products[index])
      .filter((candidate) => candidate.id !== product.id)
      .map((candidate) => ({ product: candidate, resolution: resolveProductIdentity(product, candidate) }))
      .filter(({ resolution }) => resolution.decision !== "distinct")
      .sort((a, b) => b.resolution.confidence - a.resolution.confidence);
  }

  findMatches(product: ProductIdentityRecord): Array<{
    product: T;
    match: ProductIdentityMatch;
  }> {
    return this.findCandidates(product)
      .filter(
        (candidate): candidate is ProductIdentityCandidate<T> & { resolution: ProductIdentityMatch } =>
          candidate.resolution.decision === "auto_merge",
      )
      .map(({ product: candidate, resolution }) => ({ product: candidate, match: resolution }));
  }

  all(): T[] {
    return [...this.products];
  }
}
