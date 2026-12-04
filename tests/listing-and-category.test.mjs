import assert from "node:assert/strict";
import test from "node:test";
import { isListingPage } from "../lib/listingPage.ts";

const page = (types, gallery = 0) => ({ jsonLd: types.map((type) => ({ "@type": type })), galleryImages: Array(gallery).fill({}) });

test("category pages are told apart from product pages", () => {
  assert.equal(isListingPage(page(["BreadcrumbList"]), 22), true);
  assert.equal(isListingPage(page(["CollectionPage"]), 0), true);
  assert.equal(isListingPage(page([["WebPage", "CollectionPage"]], 18), 9), false);
  assert.equal(isListingPage(page(["Product", "BreadcrumbList"]), 30), false);
  assert.equal(isListingPage(page(["WebPage"], 20), 0), false);
});
