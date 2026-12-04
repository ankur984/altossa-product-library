import assert from "node:assert/strict";
import test from "node:test";
import { resolveProductIdentity, matchProductIdentity } from "../lib/bulk/productDuplicateIdentity.ts";

function product(overrides = {}) {
  return {
    brand_id: "brand-pianca",
    brand_name: "Pianca",
    name: "Levante Lounge modern armchair by Pier Luigi Frighetto",
    category_name: "Armchairs",
    source_url: "https://pianca.com/prodotti/levante-lounge-poltrona-moderna-design-pier-luigi-frighetto/",
    images: [
      "https://cdn.example.com/levante-lounge-main.jpg",
      "https://cdn.example.com/levante-lounge-side.jpg",
      "https://cdn.example.com/levante-lounge-detail.jpg",
    ],
    identity_attributes: {
      designerName: "Pier Luigi Frighetto",
      modelName: "Levante Lounge",
      identifiers: {},
      variantAttributes: {},
    },
    ...overrides,
  };
}

test("Pianca Levante Lounge Italian and English source URLs are one high-confidence identity", () => {
  const italianUrl = "https://pianca.com/prodotti/levante-lounge-poltrona-moderna-design-pier-luigi-frighetto/";
  const englishUrl = "https://pianca.com/en/products/levante-lounge-modern-armchair-design-pier-luigi-frighetto/";
  const resolution = resolveProductIdentity(
    product({
      source_url: italianUrl,
      alternate_urls: [englishUrl],
      identity_attributes: {
        ...product().identity_attributes,
        alternateUrls: [englishUrl],
      },
    }),
    product({
      name: "Levante Lounge contemporary armchair by Pier Luigi Frighetto",
      source_url: englishUrl,
      alternate_urls: [italianUrl],
      identity_attributes: {
        ...product().identity_attributes,
        alternateUrls: [italianUrl],
      },
    }),
  );

  assert.equal(resolution.decision, "auto_merge");
  assert.equal(resolution.relation, "same_product");
  assert.match(resolution.reason, /alternate-language URL/i);
});

test("a GTIN remains a strong identity signal when image URLs change", () => {
  const resolution = resolveProductIdentity(
    product({
      identity_attributes: { identifiers: { gtin13: "8001234567890" } },
    }),
    product({
      source_url: "https://retailer.example/products/levante-lounge/",
      images: ["https://retailer-cdn.example/new-crop.webp"],
      identity_attributes: { identifiers: { gtin13: "8001234567890" } },
    }),
  );

  assert.equal(resolution.decision, "auto_merge");
  assert.ok(resolution.evidence.some((item) => item.includes("gtin13:8001234567890")));
});

test("same model with different explicit variant values remains a related variant", () => {
  const resolution = resolveProductIdentity(
    product({
      identity_attributes: {
        ...product().identity_attributes,
        variantAttributes: { material: "walnut", color: "natural" },
      },
    }),
    product({
      source_url: "https://pianca.com/en/products/levante-lounge-walnut/",
      identity_attributes: {
        ...product().identity_attributes,
        variantAttributes: { material: "oak", color: "black" },
      },
    }),
  );

  assert.equal(resolution.decision, "related_variant");
  assert.equal(resolution.relation, "variant");
  assert.match(resolution.reason, /variant/i);
});

test("matching name and category alone never auto-merges separate source records", () => {
  const left = product({
    identity_attributes: { identifiers: {} },
    images: [],
  });
  const right = product({
    source_url: "https://pianca.com/en/products/levante-lounge-copy/",
    identity_attributes: { identifiers: {} },
    images: [],
  });

  assert.notEqual(matchProductIdentity(left, right)?.decision, "auto_merge");
  assert.equal(resolveProductIdentity(left, right).decision, "review");
});

test("identical names from different brands are kept separate", () => {
  const resolution = resolveProductIdentity(
    product(),
    product({
      brand_id: "brand-other",
      brand_name: "Other Manufacturer",
      source_url: "https://other.example/products/levante-lounge/",
    }),
  );

  assert.equal(resolution.decision, "distinct");
  assert.match(resolution.reason, /conflicting manufacturer brands/i);
});

test("same-brand products in one category but with different model names remain distinct", () => {
  const resolution = resolveProductIdentity(
    product({
      name: "Brando sofa",
      source_url: "https://pianca.com/products/brando/",
      identity_attributes: { identifiers: {}, modelName: "Brando" },
    }),
    product({
      name: "Eden sofa",
      source_url: "https://pianca.com/products/eden/",
      identity_attributes: { identifiers: {}, modelName: "Eden" },
      images: ["https://cdn.example.com/eden-main.jpg"],
    }),
  );

  assert.equal(resolution.decision, "distinct");
});

test("matching manufacturer part numbers route possible variant conflicts to review", () => {
  const resolution = resolveProductIdentity(
    product({
      identity_attributes: {
        identifiers: { mpn: "LEVANTE-01" },
        modelName: "Levante Lounge",
      },
    }),
    product({
      source_url: "https://pianca.com/products/levante-lounge-variant/",
      identity_attributes: {
        identifiers: { mpn: "LEVANTE-01" },
        modelName: "Levante Lounge",
        variantAttributes: { color: "black" },
      },
    }),
  );

  assert.equal(resolution.decision, "review");
  assert.equal(resolution.relation, "related");
});

test("a matching SKU does not merge records with explicit dimensional differences", () => {
  const resolution = resolveProductIdentity(
    product({
      dimensions: "100 x 80 x 75 cm",
      identity_attributes: { identifiers: { sku: "CH-001" }, modelName: "Levante Lounge" },
    }),
    product({
      dimensions: "120 x 80 x 75 cm",
      source_url: "https://retailer.example/products/levante-lounge-large/",
      identity_attributes: { identifiers: { sku: "CH-001" }, modelName: "Levante Lounge" },
    }),
  );

  assert.equal(resolution.decision, "related_variant");
});

test("shared gallery assets alone do not prove identity", () => {
  const gallery = [
    "https://cdn.example.com/shared-main.jpg",
    "https://cdn.example.com/shared-side.jpg",
    "https://cdn.example.com/shared-detail.jpg",
  ];
  const resolution = resolveProductIdentity(
    product({ name: "Aurelia chair", images: gallery, identity_attributes: { identifiers: {} } }),
    product({
      name: "Kappa chair",
      source_url: "https://pianca.com/products/kappa/",
      images: gallery,
      identity_attributes: { identifiers: {} },
    }),
  );

  assert.notEqual(resolution.decision, "auto_merge");
});

test("perceptual image hashes provide corroborating evidence but never merge by themselves", () => {
  const resolution = resolveProductIdentity(
    product({
      name: "Aria chair",
      source_url: "https://brand.example/products/aria-a/",
      images: [],
      identity_attributes: { identifiers: {}, imageHashes: ["0000000000000000"] },
    }),
    product({
      name: "Aria chair",
      source_url: "https://brand.example/products/aria-b/",
      images: [],
      identity_attributes: { identifiers: {}, imageHashes: ["0000000000000003"] },
    }),
  );

  assert.equal(resolution.decision, "review");
  assert.ok(resolution.evidence.some((item) => item.includes("perceptual_image_hashes")));
});

test("locale prefixes and tracking parameters normalize while meaningful variant parameters remain", async () => {
  const { normalizedIdentityUrl } = await import("../lib/bulk/canonicalSourceUrl.ts");
  assert.equal(
    normalizedIdentityUrl("https://www.example.com/en/products/chair/?utm_source=nav&color=oak#gallery"),
    "https://example.com/products/chair?color=oak",
  );
  assert.notEqual(
    normalizedIdentityUrl("https://example.com/products/chair?variant=oak"),
    normalizedIdentityUrl("https://example.com/products/chair?variant=walnut"),
  );
});
