export {
  ProductIdentityIndex,
  resolveProductIdentity,
  type IdentityDecision,
  type ProductIdentityAttributes,
  type ProductIdentityCandidate,
  type ProductIdentityMatch,
  type ProductIdentityRecord,
  type ProductIdentityResolution,
} from "./productIdentityResolution.ts";

import {
  ProductIdentityIndex,
  matchProductIdentity as resolveMatch,
  type ProductIdentityRecord,
} from "./productIdentityResolution.ts";

export function createProductIdentityIndex<T extends ProductIdentityRecord>(
  products: T[] = [],
  _resolveCategory?: (url: string) => string | null,
): ProductIdentityIndex<T> {
  return new ProductIdentityIndex(products);
}

export function matchProductIdentity(
  left: ProductIdentityRecord,
  right: ProductIdentityRecord,
  _resolveCategory?: (url: string) => string | null,
) {
  return resolveMatch(left, right);
}
