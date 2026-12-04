import assert from "node:assert/strict";
import test from "node:test";
import {
  isProductCatalogueIndexUrl,
  isProductPageUrl,
} from "../lib/bulk/urlClassification.ts";

test("classifies localized product-category roots as listings", () => {
  assert.equal(isProductPageUrl("https://www.ditreitalia.com/en/products/sofas-en/"), false);
  assert.equal(isProductPageUrl("https://www.ditreitalia.com/en/products/armchairs/"), false);
  assert.equal(isProductPageUrl("https://www.ditreitalia.com/en/products/sofas-en/daily/"), true);
});

test("continues to recognize direct product routes on other catalogue shapes", () => {
  assert.equal(isProductPageUrl("https://pianca.com/en/prodotti/esse-petit-fauteuil/"), true);
  assert.equal(isProductPageUrl("https://example.com/products/daily/"), true);
});

test("recognizes gallery artwork detail pages while keeping artwork indexes as listings", () => {
  for (const url of [
    "https://gallery.example/oeuvre/fragment-dune-ile-3/",
    "https://gallery.example/works/blue-vessel/",
    "https://gallery.example/artworks/blue-vessel/",
  ]) {
    assert.equal(isProductPageUrl(url), true);
  }
  assert.equal(isProductPageUrl("https://gallery.example/oeuvres/"), false);
  assert.equal(isProductPageUrl("https://gallery.example/artworks/"), false);
});

test("recognizes query-filtered product indexes and derives their product category listing", () => {
  const categoryUrl = "https://www.cattelanitalia.com/it/products?c=25";
  const productUrl = "https://www.cattelanitalia.com/it/products/C00C97A1-FD7B-48FA-928B-3DE12E0AB6B7?c=25";

  assert.equal(isProductCatalogueIndexUrl(categoryUrl), true);
  assert.equal(isProductPageUrl(categoryUrl), false);
  assert.equal(isProductPageUrl(productUrl), true);
  assert.equal(isProductPageUrl("https://www.cattelanitalia.com/it/products/configurator?c=25"), false);
  assert.equal(isProductCatalogueIndexUrl(categoryUrl), true);
});
