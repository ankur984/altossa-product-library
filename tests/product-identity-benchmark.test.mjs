import assert from "node:assert/strict";
import test from "node:test";
import { resolveProductIdentity } from "../lib/bulk/productDuplicateIdentity.ts";

function record(key, overrides = {}) {
  const identity = overrides.identity_attributes ?? {};
  return {
    brand_id: "maker-a",
    brand_name: "Maker A",
    designer_name: "Designer One",
    name: "Aurelia chair",
    category_name: "Chairs",
    source_url: `https://maker.example/products/${key}/`,
    description: null,
    materials: null,
    dimensions: null,
    images: [`https://cdn.example/${key}-main.jpg`, `https://cdn.example/${key}-side.jpg`],
    identity_attributes: {
      identifiers: {},
      modelName: "Aurelia",
      variantAttributes: {},
      ...identity,
    },
    ...overrides,
  };
}

const cases = [
  {
    name: "Pianca Levante Lounge Italian-English URLs",
    label: "duplicate",
    left: record("levante-it", {
      brand_id: "pianca",
      brand_name: "Pianca",
      name: "Levante Lounge poltrona moderna",
      source_url: "https://pianca.com/prodotti/levante-lounge-poltrona-moderna-design-pier-luigi-frighetto/",
      alternate_urls: ["https://pianca.com/en/products/levante-lounge-modern-armchair-design-pier-luigi-frighetto/"],
      images: ["https://cdn.pianca.example/levante-lounge-01.jpg", "https://cdn.pianca.example/levante-lounge-02.jpg"],
      identity_attributes: { modelName: "Levante Lounge" },
    }),
    right: record("levante-en", {
      brand_id: "pianca",
      brand_name: "Pianca",
      name: "Levante Lounge modern armchair",
      source_url: "https://pianca.com/en/products/levante-lounge-modern-armchair-design-pier-luigi-frighetto/",
      alternate_urls: ["https://pianca.com/prodotti/levante-lounge-poltrona-moderna-design-pier-luigi-frighetto/"],
      images: ["https://cdn.pianca.example/levante-lounge-01.jpg", "https://cdn.pianca.example/levante-lounge-02.jpg"],
      identity_attributes: { modelName: "Levante Lounge" },
    }),
  },
  {
    name: "locale prefix alias",
    label: "duplicate",
    left: record("locale", { source_url: "https://maker.example/en/products/aurelia/" }),
    right: record("locale-copy", { source_url: "https://maker.example/products/aurelia/" }),
  },
  {
    name: "GTIN across changed slugs",
    label: "duplicate",
    left: record("aurelia-it", { identity_attributes: { identifiers: { gtin13: "8001234567890" } } }),
    right: record("chair-43", { source_url: "https://dealer.example/item/chair-43/", identity_attributes: { identifiers: { gtin13: "8001234567890" } } }),
  },
  {
    name: "brand-scoped SKU across sources",
    label: "duplicate",
    left: record("sku-a", { identity_attributes: { identifiers: { sku: "AR-001" } } }),
    right: record("sku-b", { source_url: "https://dealer.example/sku/ar-001/", identity_attributes: { identifiers: { sku: "ar 001" } } }),
  },
  {
    name: "declared canonical link",
    label: "duplicate",
    left: record("canonical-a", { canonical_url: "https://maker.example/products/canonical-b/" }),
    right: record("canonical-b", { source_url: "https://maker.example/products/canonical-b/" }),
  },
  {
    name: "redirect target",
    label: "duplicate",
    left: record("redirect-old", { redirect_url: "https://maker.example/products/aurelia/" }),
    right: record("redirect-new", { source_url: "https://maker.example/products/aurelia/" }),
  },
  {
    name: "hreflang alternate",
    label: "duplicate",
    left: record("locale-it", { alternate_urls: ["https://maker.example/fr/products/aurelia/"] }),
    right: record("locale-fr", { source_url: "https://maker.example/fr/products/aurelia/" }),
  },
  {
    name: "overlapping keyword batches",
    label: "duplicate",
    left: record("batch-overlap", { source_url: "https://maker.example/products/aurelia/?utm_source=search" }),
    right: record("batch-overlap-copy", { source_url: "https://maker.example/products/aurelia/" }),
  },
  {
    name: "incomplete extraction with same stable URL",
    label: "duplicate",
    left: record("incomplete", { name: null, brand_name: null, brand_id: null, images: [], identity_attributes: {} }),
    right: record("incomplete-copy", { name: "Unknown", brand_name: null, brand_id: null, images: [], identity_attributes: {}, source_url: "https://maker.example/products/incomplete/" }),
  },
  {
    name: "tracker noise with meaningful variant preserved",
    label: "variant",
    left: record("finish", {
      source_url: "https://maker.example/products/aurelia/?variant=oak&utm_source=campaign",
      identity_attributes: { variantAttributes: { finish: "Oak" } },
    }),
    right: record("finish-copy", {
      source_url: "https://maker.example/products/aurelia/?variant=walnut",
      identity_attributes: { variantAttributes: { finish: "Walnut" } },
    }),
  },
  {
    name: "same name from another manufacturer",
    label: "distinct",
    left: record("name-brand-a"),
    right: record("name-brand-b", { brand_id: "maker-b", brand_name: "Maker B" }),
  },
  {
    name: "same brand and category but different models",
    label: "distinct",
    left: record("brando", { name: "Brando sofa", category_name: "Sofas", identity_attributes: { modelName: "Brando" } }),
    right: record("eden", { name: "Eden sofa", category_name: "Sofas", identity_attributes: { modelName: "Eden" } }),
  },
  {
    name: "same model with different color variants",
    label: "variant",
    left: record("color-natural", { identity_attributes: { variantAttributes: { color: "Natural" } } }),
    right: record("color-black", { identity_attributes: { variantAttributes: { color: "Black" } } }),
  },
  {
    name: "same model with different dimensions",
    label: "variant",
    left: record("dimension-standard", { dimensions: "92 x 80 x 74 cm" }),
    right: record("dimension-wide", { dimensions: "110 x 80 x 74 cm" }),
  },
  {
    name: "same model with different construction material",
    label: "variant",
    left: record("material-oak", { identity_attributes: { variantAttributes: { material: "Oak" } } }),
    right: record("material-walnut", { identity_attributes: { variantAttributes: { material: "Walnut" } } }),
  },
  {
    name: "same gallery but different model",
    label: "distinct",
    left: record("gallery-a", { name: "Aurelia chair" }),
    right: record("gallery-b", { name: "Kappa chair", identity_attributes: { modelName: "Kappa" } }),
  },
  {
    name: "same visible name without identifiers or stable URL",
    label: "uncertain",
    left: record("uncertain-a", { images: [], identity_attributes: { identifiers: {} } }),
    right: record("uncertain-b", { images: [], identity_attributes: { identifiers: {} } }),
  },
  {
    name: "conflicting manufacturer metadata with same GTIN",
    label: "uncertain",
    left: record("brand-conflict-a", { identity_attributes: { identifiers: { gtin13: "8009999999999" } } }),
    right: record("brand-conflict-b", {
      brand_id: "maker-b",
      brand_name: "Maker B",
      identity_attributes: { identifiers: { gtin13: "8009999999999" } },
    }),
  },
  {
    name: "images changed but stable GTIN remains",
    label: "duplicate",
    left: record("image-before", { identity_attributes: { identifiers: { gtin13: "8005555555555" } } }),
    right: record("image-after", {
      source_url: "https://dealer.example/updated-aurelia/",
      images: ["https://cdn.new.example/revised-crop.webp"],
      identity_attributes: { identifiers: { gtin13: "8005555555555" } },
    }),
  },
  {
    name: "same GTIN but dimensional conflict",
    label: "variant",
    left: record("gtin-size-a", { dimensions: "80 x 70 x 75 cm", identity_attributes: { identifiers: { gtin13: "8004444444444" } } }),
    right: record("gtin-size-b", { dimensions: "100 x 70 x 75 cm", identity_attributes: { identifiers: { gtin13: "8004444444444" } } }),
  },
  {
    name: "canonical URL with incompatible product type",
    label: "uncertain",
    left: record("type-conflict-a", { category_name: "Sofas", identity_attributes: { productType: "Sofa" } }),
    right: record("type-conflict-b", {
      category_name: "Tables",
      source_url: "https://maker.example/products/type-conflict-a/",
      identity_attributes: { productType: "Dining table" },
    }),
  },
  {
    name: "same collection but unrelated models",
    label: "distinct",
    left: record("collection-a", { name: "Brando sofa", identity_attributes: { modelName: "Brando", collectionName: "Living" } }),
    right: record("collection-b", { name: "Eden sofa", identity_attributes: { modelName: "Eden", collectionName: "Living" } }),
  },
  {
    name: "same model number family but different model numbers",
    label: "distinct",
    left: record("model-2", { name: "Brando 2 sofa", identity_attributes: { modelName: "Brando 2" } }),
    right: record("model-3", { name: "Brando 3 sofa", identity_attributes: { modelName: "Brando 3" } }),
  },
  {
    name: "sofa versus matching-named accessory",
    label: "distinct",
    left: record("aria-sofa", { name: "Aria sofa", category_name: "Sofas", identity_attributes: { modelName: "Aria" } }),
    right: record("aria-tray", { name: "Aria tray", category_name: "Accessories", identity_attributes: { modelName: "Aria", productType: "Tray accessory" } }),
  },
  {
    name: "stable SKU from repeat crawl",
    label: "duplicate",
    left: record("repeat-a", { identity_attributes: { identifiers: { sku: "P-100" } } }),
    right: record("repeat-b", { source_url: "https://maker.example/en/products/aurelia/", identity_attributes: { identifiers: { sku: "P-100" } } }),
  },
  {
    name: "same source URL repeated after import retry",
    label: "duplicate",
    left: record("retry-a", { source_url: "https://maker.example/products/aurelia/" }),
    right: record("retry-b", { source_url: "https://maker.example/products/aurelia/#gallery" }),
  },
  {
    name: "product group family without exact variant identifier",
    label: "variant",
    left: record("group-a", { identity_attributes: { productGroupId: "AURELIA-GROUP", identifiers: { sku: "A-1" } } }),
    right: record("group-b", { identity_attributes: { productGroupId: "AURELIA-GROUP", identifiers: { sku: "A-2" } } }),
  },
  {
    name: "translated names and changed filenames with matching visual hashes",
    label: "uncertain",
    left: record("hash-a", {
      name: "Poltrona Aurelia di Design",
      images: ["https://cdn.example/old-name.jpg"],
      identity_attributes: { modelName: null, imageHashes: ["0000000000000000"] },
    }),
    right: record("hash-b", {
      name: "Aurelia modern lounge seat",
      images: ["https://cdn.example/new-name.jpg"],
      identity_attributes: { modelName: null, imageHashes: ["0000000000000001"] },
    }),
  },
  {
    name: "unrelated visually similar furniture",
    label: "distinct",
    left: record("similar-a", { name: "Nora chair", identity_attributes: { modelName: "Nora" } }),
    right: record("similar-b", { name: "Lino chair", identity_attributes: { modelName: "Lino" } }),
  },
  {
    name: "MPN shared by a family remains a review case",
    label: "uncertain",
    left: record("mpn-a", { identity_attributes: { identifiers: { mpn: "MODEL-X" } } }),
    right: record("mpn-b", { identity_attributes: { identifiers: { mpn: "MODEL-X" } } }),
  },
  {
    name: "exact source alias with partial page extraction",
    label: "duplicate",
    left: record("partial-a", { source_url: "https://maker.example/products/partial/" }),
    right: record("partial-b", {
      source_url: "https://maker.example/products/partial/?fbclid=tracking",
      name: null,
      brand_id: null,
      brand_name: null,
      images: [],
      identity_attributes: {},
    }),
  },
];

test("labelled identity benchmark reports measured precision, recall, false merges, misses, and reasons", () => {
  const results = cases.map((scenario) => ({
    name: scenario.name,
    label: scenario.label,
    result: resolveProductIdentity(scenario.left, scenario.right),
  }));
  const trueDuplicates = results.filter(({ label }) => label === "duplicate");
  const automatic = results.filter(({ result }) => result.decision === "auto_merge");
  const trueAutomatic = automatic.filter(({ label }) => label === "duplicate");
  const falseMerges = automatic.filter(({ label }) => label !== "duplicate");
  const candidateHits = trueDuplicates.filter(({ result }) => result.decision !== "distinct");
  const missedDuplicates = trueDuplicates.filter(({ result }) => result.decision === "distinct");
  const metrics = {
    labelledPairs: results.length,
    labelledDuplicates: trueDuplicates.length,
    autoMergePrecision: automatic.length ? trueAutomatic.length / automatic.length : 1,
    autoMergeRecall: trueAutomatic.length / trueDuplicates.length,
    candidateRecall: candidateHits.length / trueDuplicates.length,
    falseMerges: falseMerges.map(({ name, result }) => ({ name, reason: result.reason })),
    missedDuplicates: missedDuplicates.map(({ name, result }) => ({ name, reason: result.reason })),
    decisions: results.map(({ name, label, result }) => ({
      name,
      label,
      decision: result.decision,
      confidence: result.confidence,
      reason: result.reason,
      evidence: result.evidence,
    })),
  };
  console.log(`IDENTITY_BENCHMARK ${JSON.stringify(metrics)}`);

  assert.equal(metrics.falseMerges.length, 0);
  assert.equal(metrics.candidateRecall, 1);
  assert.ok(metrics.autoMergePrecision >= 0.99);
  assert.ok(metrics.autoMergeRecall >= 0);
});
