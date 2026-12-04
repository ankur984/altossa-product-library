import assert from "node:assert/strict";
import test from "node:test";
import {
  mergeBrandCatalogueQaReports,
  validateBrandQaSuggestion,
} from "../lib/bulk/brandCatalogueQaCore.ts";

const issue = (overrides = {}) => ({
  id: "product-1:category",
  type: "category",
  productId: "product-1",
  productName: "Aurelia",
  existingValue: "Sofas",
  suggestedValue: "Sectional Sofas",
  evidence: "Official breadcrumb: Sectional Sofas",
  evidenceUrl: "https://brand.example/products/sectional-sofas/aurelia",
  confidence: 0.94,
  status: "pending",
  ...overrides,
});

test("keeps approved QA decisions when merging a later batch report", () => {
  const merged = mergeBrandCatalogueQaReports(
    {
      checkedProductIds: ["product-1"],
      issues: [issue({ status: "approved" })],
    },
    {
      checkedProductIds: ["product-2"],
      issues: [issue(), issue({ id: "product-2:image", productId: "product-2", type: "image" })],
    },
  );

  assert.deepEqual(merged.checkedProductIds, ["product-1", "product-2"]);
  assert.equal(merged.issues.find(({ id }) => id === "product-1:category")?.status, "approved");
  assert.equal(merged.issues.length, 2);
});

test("accepts only source-grounded exact suggestions", () => {
  const sourceCategories = ["Sofas", "Sectional Sofas"];
  assert.equal(validateBrandQaSuggestion("category", "Sectional Sofas", sourceCategories), true);
  assert.equal(validateBrandQaSuggestion("category", "Sofas", sourceCategories), true);
  assert.equal(validateBrandQaSuggestion("category", "Luxury Sectional Sofa", sourceCategories), false);
  assert.equal(validateBrandQaSuggestion("image", "https://brand.example/product.webp", ["https://brand.example/product.webp"]), true);
  assert.equal(validateBrandQaSuggestion("image", "https://invented.example/image.webp", ["https://brand.example/product.webp"]), false);
});
