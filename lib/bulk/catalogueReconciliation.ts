import {
  createProductIdentityIndex,
  matchProductIdentity,
} from "./productDuplicateIdentity.ts";

export interface ReconciliationProduct {
  id: string;
  brand_id: string;
  name: string;
  category_name: string | null;
  source_url: string;
  images: unknown;
  primary_image_url?: string | null;
  duplicate_of_id?: string | null;
}

export interface CategoryCorrection {
  id: string;
  name: string;
  sourceUrl: string;
  currentCategory: string | null;
  proposedCategory: string;
}

export interface DuplicateCandidate {
  id: string;
  brandId: string;
  name: string;
  category: string;
  productIds: string[];
  products: Array<Pick<ReconciliationProduct, "id" | "name" | "category_name" | "source_url">>;
  confidence: number;
  reason: string;
}

export interface IdentityReviewCandidate {
  id: string;
  brandId: string;
  confidence: number;
  decision: "review" | "related_variant";
  reason: string;
  evidence: string[];
  products: Array<Pick<ReconciliationProduct, "id" | "name" | "category_name" | "source_url">>;
}

export interface CatalogueReconciliationPreview {
  categoryCorrections: CategoryCorrection[];
  duplicateCandidates: DuplicateCandidate[];
  identityReviews: IdentityReviewCandidate[];
}

function duplicateComponents(
  products: ReconciliationProduct[],
  resolveCategory: (url: string) => string | null,
): ReconciliationProduct[][] {
  const activeProducts = products.filter((product) => !product.duplicate_of_id);
  const identityIndex = createProductIdentityIndex<ReconciliationProduct>([], resolveCategory);
  const groups: ReconciliationProduct[][] = [];

  const orderedProducts = [...activeProducts].sort((left, right) =>
    right.name.trim().length - left.name.trim().length || left.source_url.localeCompare(right.source_url));

  for (const product of orderedProducts) {
    const matchedIds = new Set(identityIndex.findMatches(product).map(({ product: candidate }) => candidate.id));
    const candidateGroups = groups.filter((group) => group.some((member) => matchedIds.has(member.id)));
    const completeGroups = candidateGroups.filter((group) => group.every((member) => matchedIds.has(member.id)));

    if (completeGroups.length === 1) {
      completeGroups[0].push(product);
    } else if (completeGroups.length > 1) {
      const members = completeGroups.flat();
      const pairwiseMatches = members.every((left, index) =>
        members.slice(index + 1).every((right) => matchProductIdentity(left, right, resolveCategory)));

      if (pairwiseMatches) {
        const mergedGroup = [...members, product];
        for (const group of completeGroups) groups.splice(groups.indexOf(group), 1);
        groups.push(mergedGroup);
      } else {
        groups.push([product]);
      }
    } else {
      groups.push([product]);
    }
    identityIndex.add(product);
  }

  return groups.filter((group) => group.length > 1);
}

export function buildCatalogueReconciliationPreview(
  products: ReconciliationProduct[],
  resolveCategory: (url: string) => string | null,
): CatalogueReconciliationPreview {
  const activeProducts = products.filter((product) => !product.duplicate_of_id);
  const categoryCorrections = activeProducts.flatMap((product) => {
    const proposedCategory = resolveCategory(product.source_url);
    if (!proposedCategory || product.category_name?.trim().toLocaleLowerCase() === proposedCategory) return [];
    return [{
      id: product.id,
      name: product.name,
      sourceUrl: product.source_url,
      currentCategory: product.category_name,
      proposedCategory,
    }];
  });

  const duplicateCandidates = duplicateComponents(activeProducts, resolveCategory).map((group) => {
    const category = group[0].category_name ?? resolveCategory(group[0].source_url) ?? "Uncategorized";
    const productIds = group.map((product) => product.id);
    return {
      id: [...productIds].sort().join(":"),
      brandId: group[0].brand_id,
      name: group[0].name,
      category,
      productIds,
      confidence: Math.min(
        ...group.slice(1).map((product) => matchProductIdentity(group[0], product, resolveCategory)?.confidence ?? 0),
      ),
      reason: "High-confidence product identity evidence supports a duplicate record.",
      products: group.map(({ id, name, category_name, source_url }) => ({
        id,
        name,
        category_name,
        source_url,
      })),
    };
  }).filter((candidate): candidate is DuplicateCandidate => candidate !== null);

  const identityReviews: IdentityReviewCandidate[] = [];
  const reviewIndex = createProductIdentityIndex(activeProducts, resolveCategory);
  for (const left of activeProducts) {
    for (const { product: right, resolution } of reviewIndex.findCandidates(left)) {
      if (left.id.localeCompare(right.id) >= 0) continue;
      if (resolution.decision !== "review" && resolution.decision !== "related_variant") continue;
      identityReviews.push({
        id: [left.id, right.id].sort().join(":"),
        brandId: left.brand_id,
        confidence: resolution.confidence,
        decision: resolution.decision,
        reason: resolution.reason,
        evidence: resolution.evidence,
        products: [left, right].map(({ id, name, category_name, source_url }) => ({
          id,
          name,
          category_name,
          source_url,
        })),
      });
    }
  }

  return { categoryCorrections, duplicateCandidates, identityReviews };
}
