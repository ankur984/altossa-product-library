import assert from "node:assert/strict";
import test from "node:test";
import { buildCatalogueReconciliationPreview } from "../lib/bulk/catalogueReconciliation.ts";
import { categoryFromProductUrl } from "../lib/productCategory.ts";

function product(id, name, category, sourceUrl, imagePaths, duplicateOfId = null) {
  return {
    id,
    brand_id: "brand-1",
    name,
    category_name: category,
    source_url: sourceUrl,
    images: imagePaths.map((path) => `https://cdn.example.com/${path}`),
    duplicate_of_id: duplicateOfId,
  };
}

test("previews only route-obvious category corrections for active products", () => {
  const preview = buildCatalogueReconciliationPreview([
    product("sofa", "Daily", "sofas", "https://example.com/products/armchairs/daily/", []),
    product("archived", "Daily", "sofas", "https://example.com/products/armchairs/daily-copy/", [], "sofa"),
    product("mixed", "Table", "sofas", "https://example.com/products/tables-and-chairs/table/", []),
  ], categoryFromProductUrl);

  assert.deepEqual(preview.categoryCorrections.map(({ id, proposedCategory }) => ({ id, proposedCategory })), [
    { id: "sofa", proposedCategory: "armchairs" },
  ]);
});

test("sends probable localized aliases to review instead of auto-merging by image overlap", () => {
  const sharedImages = ["daily-1.jpg", "daily-2.jpg", "daily-3.jpg"];
  const preview = buildCatalogueReconciliationPreview([
    product("alias-a", "Daily sofa design Luca", "sofas", "https://example.com/products/sofas/daily/", [...sharedImages, "a.jpg"]),
    product("alias-b", "Daily, modern couch by Luca", "sofas", "https://example.com/en/products/modern-couch/daily/", [...sharedImages, "b.jpg"]),
    product("low-overlap", "Sunny armchair by Luca", "armchairs", "https://example.com/products/armchairs/sunny/", ["daily-1.jpg", "daily-2.jpg", "c.jpg"]),
    product("armchair", "Daily sofa design Luca", "armchairs", "https://example.com/products/armchairs/daily/", [...sharedImages, "d.jpg"]),
  ], categoryFromProductUrl);

  assert.equal(preview.duplicateCandidates.length, 0);
  assert.ok(preview.identityReviews.some((candidate) =>
    new Set(candidate.products.map(({ id }) => id)).has("alias-a") &&
    new Set(candidate.products.map(({ id }) => id)).has("alias-b")));
});

test("does not merge a generic family title into two distinct typed products", () => {
  const sharedImages = ["levante-1.jpg", "levante-2.jpg", "levante-3.jpg"];
  const preview = buildCatalogueReconciliationPreview([
    product("sofa", "Daily sofa design Luca", "Living", "https://example.com/products/daily-sofa-luca/", sharedImages),
    product("generic", "Daily by Luca", "Living", "https://example.com/products/daily-luca/", sharedImages),
    product("armchair", "Daily armchair by Luca", "Living", "https://example.com/products/daily-armchair-luca/", sharedImages),
  ], categoryFromProductUrl);

  assert.deepEqual(preview.duplicateCandidates, []);
});
