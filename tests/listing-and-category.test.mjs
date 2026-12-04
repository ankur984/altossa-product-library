import assert from "node:assert/strict";
import test from "node:test";
import { isListingCopy, isListingPage } from "../lib/listingPage.ts";

const page = (types, gallery = 0) => ({ jsonLd: types.map((type) => ({ "@type": type })), galleryImages: Array(gallery).fill({}) });

test("category pages are told apart from product pages", () => {
  assert.equal(isListingPage(page(["BreadcrumbList"]), 22), true);
  assert.equal(isListingPage(page(["CollectionPage"]), 0), true);
  assert.equal(isListingPage(page([["WebPage", "CollectionPage"]], 18), 9), false);
  assert.equal(isListingPage(page(["Product", "BreadcrumbList"]), 30), false);
  assert.equal(isListingPage(page(["WebPage"], 20), 0), false);
});

test("a text copy of a category page is not a product", () => {
  const item = (n) => `- ## Sofa ${n}\n\n  ### By Maker\n\n  €${n}.000\n`;
  assert.equal(isListingCopy(Array.from({ length: 9 }, (_, n) => item(n + 1)).join("")), true);
  assert.equal(isListingCopy("## Tusa Bed\n\n€4.000\n\n## Details\n\n## Shipping"), false);
});
