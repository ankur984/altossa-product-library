import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const Module = require("node:module");
const typescript = require("typescript");
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;

Module._resolveFilename = function (request, parent, isMain, options) {
  if (request.startsWith("@/")) request = path.join(root, request.slice(2));
  if (path.isAbsolute(request) && !path.extname(request) && require("node:fs").existsSync(`${request}.ts`)) {
    request += ".ts";
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

Module._load = function (request, parent, isMain) {
  if (request === "@/lib/bulk/discoverLinks") {
    return {
      isProductListingPage: () => false,
      isProductPageUrl: (url) => /\/products?\/.+/i.test(new URL(url).pathname),
    };
  }
  return originalLoad.call(this, request, parent, isMain);
};

require.extensions[".ts"] = (module, filename) => {
  const source = require("node:fs").readFileSync(filename, "utf8");
  const output = typescript.transpileModule(source, {
    compilerOptions: {
      module: typescript.ModuleKind.CommonJS,
      target: typescript.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;
  module._compile(output, filename);
};

const {
  buildBatchTransferPreview,
  calculateBatchEntityReviewTotals,
  calculateBatchReviewTotals,
  commitApprovedBatchItems,
  parseBatchInput,
  productIdentityKey,
  resolveBatchTransferRoute,
  sortBatchBrandJobs,
} = require("../lib/bulk/batchIntakeCore.ts");

test("entity review totals stay accurate when uncertain records are classified", () => {
  assert.deepEqual(calculateBatchEntityReviewTotals([
    { status: "extracted", entity_type: "association", approved: false },
    { status: "extracted", entity_type: "designer", approved: true, reviewed_at: "2026-12-01T10:00:00Z" },
    { status: "uncertain", entity_type: "unknown", approved: false },
    { status: "committed", entity_type: "workshop", approved: true, reviewed_at: "2026-12-01T10:00:00Z" },
    { status: "failed", entity_type: "unknown", approved: false },
    { status: "ignored", entity_type: "unknown", approved: false },
    { status: "extracted", entity_type: "gallery_curator", approved: true },
    { status: "extracted", entity_type: "individual_product_work", approved: true, reviewed_at: "2026-12-01T10:00:00Z" },
  ]), {
    extracted: 5,
    uncertain: 1,
    approved: 2,
    unapproved: 2,
    ignored: 1,
    committed: 1,
  });
});

test("transfer preview requires explicit review and excludes failed, uncertain, ignored, and unknown entities", () => {
  assert.deepEqual(buildBatchTransferPreview([
    { status: "extracted", approved: true, reviewed_at: "2026-12-01T10:00:00Z", transfer_route: "brand_import" },
    { status: "duplicate", approved: true, reviewed_at: "2026-12-01T10:00:00Z", transfer_route: "global_catalogue" },
    { status: "extracted", approved: true, reviewed_at: null, transfer_route: "global_catalogue" },
    { status: "failed", approved: true, reviewed_at: "2026-12-01T10:00:00Z" },
  ], [
    { status: "extracted", entity_type: "association", approved: true, reviewed_at: "2026-12-01T10:00:00Z", source_url: "https://example.test/association", parent_source_url: null },
    { status: "extracted", entity_type: "workshop", approved: true, reviewed_at: "2026-12-01T10:00:00Z", source_url: "https://example.test/workshop", parent_source_url: "https://example.test/association", relationship_type: "member_of" },
    { status: "uncertain", entity_type: "unknown", approved: false, reviewed_at: null, source_url: "https://example.test/uncertain" },
    { status: "ignored", entity_type: "unknown", approved: false, reviewed_at: null, source_url: "https://example.test/policy" },
    { status: "failed", entity_type: "workshop", approved: true, reviewed_at: "2026-12-01T10:00:00Z", source_url: "https://example.test/failure" },
    { status: "extracted", entity_type: "directory", approved: true, reviewed_at: null, source_url: "https://example.test/unreviewed-parent" },
    { status: "extracted", entity_type: "individual_product_work", approved: true, reviewed_at: "2026-12-01T10:00:00Z", source_url: "https://example.test/unsupported" },
  ]), {
      products: 1,
      duplicateProducts: 1,
      brandImportProducts: 1,
      globalLibraryProducts: 1,
      entities: 2,
      duplicateEntities: 0,
      relationships: 1,
      unapprovedProducts: 1,
      unapprovedEntities: 1,
      unsupportedEntities: 1,
      unsupportedEntityTypes: { individual_product_work: 1 },
      uncertainEntities: 1,
      ignoredEntities: 1,
      failedEntities: 1,
      failedProducts: 1,
    },
  );
});

test("parses mixed URL kinds, normalizes duplicates, and groups smaller brand jobs first", () => {
  const plan = parseBatchInput(`
    https://www.example.com/
    https://example.com/products/modern-chair
    https://example.com/collections/seating
    https://www.example.com/products/modern-chair?utm_source=mail
    https://small-brand.test/
    not-a-valid-url
  `);

  assert.deepEqual(plan.sourceLinks.map(({ kind }) => kind), ["brand", "product", "collection", "brand"]);
  assert.equal(plan.duplicateCount, 1);
  assert.equal(plan.invalidCount, 1);
  assert.equal(plan.inputCount, 6);
  assert.deepEqual(plan.brandGroups.map(({ key }) => key), ["small-brand.test", "example.com"]);
  assert.deepEqual(plan.brandGroups[1].sourceLinks.map(({ kind }) => kind), ["product", "collection", "brand"]);
  assert.equal(parseBatchInput("http://127.0.0.1/products/chair\nhttps://localhost/product").invalidCount, 2);
});

test("product identity drops category filters but preserves variant identifiers", () => {
  assert.equal(
    productIdentityKey("https://example.com/products/chair?c=3&variant=oak"),
    productIdentityKey("https://www.example.com/en/products/chair?c=8&variant=oak"),
  );
  assert.notEqual(
    productIdentityKey("https://example.com/products/chair?variant=oak"),
    productIdentityKey("https://example.com/products/chair?variant=walnut"),
  );
});

test("transfer routing preserves manufacturer imports without inventing brands for other sources", () => {
  assert.equal(resolveBatchTransferRoute({
    sourceType: "category_collection",
    groupSourceType: "manufacturer_brand",
  }), "brand_import");
  assert.equal(resolveBatchTransferRoute({
    sourceType: "individual_product_work",
    groupSourceType: "gallery_curator",
  }), "global_catalogue");
  assert.equal(resolveBatchTransferRoute({
    sourceType: "artist_artisan",
    groupSourceType: "association",
  }), "global_catalogue");
  assert.equal(resolveBatchTransferRoute({
    sourceType: "manufacturer_brand",
    needsReview: true,
  }), "global_catalogue");
});

test("review totals report overlapping source buckets and partial failures", () => {
  const totals = calculateBatchReviewTotals([
    { status: "extracted", source_kinds: ["product", "collection"] },
    { status: "duplicate", source_kinds: ["brand"] },
    { status: "failed", source_kinds: ["collection"] },
    { status: "extracted", source_kinds: ["brand"], needs_attention: true },
  ], [{ status: "complete" }, { status: "failed" }]);

  assert.deepEqual(totals, {
    brandsDiscovered: 2,
    brandsImported: 1,
    productsExtracted: 3,
    directProductProducts: 1,
    categoryDiscoveredProducts: 1,
    brandImportProducts: 2,
    sourceOverlaps: 1,
    duplicates: 1,
    failed: 2,
    needsAttention: 1,
  });
});

test("brand jobs are processed by ascending size with stable brand ordering", () => {
  assert.deepEqual(
    sortBatchBrandJobs([
      { brand_key: "z.example", estimated_size: 4 },
      { brand_key: "b.example", estimated_size: 1 },
      { brand_key: "a.example", estimated_size: 1 },
    ]).map(({ brand_key }) => brand_key),
    ["a.example", "b.example", "z.example"],
  );
});

test("handoff sends only approved products and skips empty brands", async () => {
  const imported = [];
  const results = await commitApprovedBatchItems([
    {
      id: "brand-a",
      name: "Brand A",
      websiteUrl: "https://brand-a.example/",
      items: [
        { id: "one", approved: true, sourceUrl: "https://brand-a.example/p/one", categoryHints: [] },
        { id: "two", approved: false, sourceUrl: "https://brand-a.example/p/two", categoryHints: [] },
      ],
    },
    {
      id: "brand-b",
      name: "Brand B",
      websiteUrl: "https://brand-b.example/",
      items: [{ id: "three", approved: false, sourceUrl: "https://brand-b.example/p/three", categoryHints: [] }],
    },
  ], {
    async importBrand(input) {
      imported.push(input);
      return { imported: input.items.length };
    },
  });

  assert.deepEqual(imported.map((brand) => brand.items.map((item) => item.id)), [["one"]]);
  assert.deepEqual(results, [{ brandId: "brand-a", result: { imported: 1 } }]);
});
