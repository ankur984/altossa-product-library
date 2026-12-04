import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const Module = require("node:module");
const typescript = require("typescript");
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;
const state = {
  run: null,
  products: [],
  crawlUrls: [],
  failingUrls: new Set(),
  attempts: new Map(),
  blockExtraction: false,
  extractionDelayMs: 0,
  extractionStartedCount: 0,
  signalSeen: null,
  notifyExtractionStarted: null,
};

class SupabaseQuery {
  constructor(table) {
    this.table = table;
    this.operation = "select";
    this.payload = null;
    this.filters = [];
    this.offset = 0;
    this.limit = Infinity;
  }

  select() { return this; }
  eq(column, value) { this.filters.push((row) => row[column] === value); return this; }
  in(column, values) { this.filters.push((row) => values.includes(row[column])); return this; }
  order() { return this; }
  range(from, to) { this.offset = from; this.limit = to - from + 1; return this; }
  insert(payload) { this.operation = "insert"; this.payload = payload; return this; }
  update(payload) { this.operation = "update"; this.payload = payload; return this; }
  upsert(payload) { this.operation = "upsert"; this.payload = payload; return this; }
  maybeSingle() { return Promise.resolve(this.execute(true)); }
  single() { return Promise.resolve(this.execute(true)); }
  then(resolve, reject) { return Promise.resolve(this.execute(false)).then(resolve, reject); }

  execute(single) {
    if (this.table === "library_import_runs") {
      if (this.operation === "insert") {
        state.run = {
          ...this.payload,
          control_state: this.payload.control_state ?? "running",
          failed_urls: [],
          failure_details: {},
          retry_urls: [],
          retry_cursor: 0,
          next_index: 0,
          processed_count: 0,
          added_count: 0,
          duplicate_count: 0,
          failed_count: 0,
          created_at: new Date().toISOString(),
        };
        return { data: { ...state.run }, error: null };
      }
      if (this.operation === "update") {
        Object.assign(state.run, this.payload);
        return { data: { ...state.run }, error: null };
      }
      return { data: state.run ? { ...state.run } : null, error: null };
    }

    if (this.table === "brands") {
      return { data: { id: "brand-1", name: "Test Brand" }, error: null };
    }

    if (this.table === "brand_catalogue_products") {
      if (this.operation === "upsert") {
        const existing = state.products.find((product) => product.source_url === this.payload.source_url);
        if (existing) return { data: null, error: null };
        const product = { ...this.payload, id: `product-${state.products.length + 1}` };
        state.products.push(product);
        return { data: product, error: null };
      }
      const rows = state.products.filter((row) => this.filters.every((filter) => filter(row)));
      const data = rows.slice(this.offset, this.offset + this.limit);
      return { data: single ? data[0] ?? null : data, error: null };
    }

    return { data: null, error: null };
  }
}

Module._resolveFilename = function (request, parent, isMain, options) {
  if (request.startsWith("@/")) request = path.join(root, request.slice(2));
  if (path.isAbsolute(request) && !path.extname(request) && require("node:fs").existsSync(`${request}.ts`)) {
    request += ".ts";
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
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

const mocks = new Map([
  ["@/lib/supabase/server", { getSupabaseAdmin: () => ({ from: (table) => new SupabaseQuery(table) }) }],
  ["@/lib/pageSignals", {
    fetchPageSignals: async (url) => ({
      html: "<html><title>Test Brand</title></html>",
      finalUrl: url,
      title: "Test Brand",
      metaDescription: null,
      canonicalUrl: url,
      alternateUrls: [],
      ogImages: [],
      galleryImages: [],
      jsonLd: [],
      jsonLdTypes: [],
      links: [],
      textSnippet: "Test Brand",
      byline: { brandName: null, designerName: null },
    }),
    hasUsableSignal: () => true,
  }],
  ["@/lib/extraction", {
    extractProductFromUrl: async (url, _preloaded, signal) => {
      state.attempts.set(url, (state.attempts.get(url) ?? 0) + 1);
      state.extractionStartedCount++;
      if (state.extractionDelayMs > 0) {
        state.notifyExtractionStarted?.();
        await new Promise((resolve) => setTimeout(resolve, state.extractionDelayMs));
      }
      if (state.blockExtraction) {
        state.signalSeen = signal;
        state.notifyExtractionStarted?.();
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => {
            const error = new Error("Brand import was cancelled.");
            error.name = "AbortError";
            reject(error);
          }, { once: true });
        });
      }
      if (state.failingUrls.has(url)) {
        throw new Error(url.includes("/stale-")
          ? "Page not found (404) - skipping Tavily escalation."
          : "Product extraction timed out after 45 seconds.");
      }
      return {
        name: new URL(url).pathname.split("/").filter(Boolean).at(-1),
        brandName: "Test Brand",
        designerName: null,
        categoryHint: null,
        description: null,
        materials: null,
        dimensions: null,
        priceText: null,
        imageUrls: [],
        imagesLowConfidence: false,
        canonicalUrl: url,
        sourceDomain: "test-brand.example",
        resolvedUrl: url,
        alternateUrls: [],
        identityAttributes: { identifiers: {}, alternateUrls: [] },
      };
    },
  }],
  ["@/lib/bulk/brandCrawl", {
    crawlBrandCatalogue: async () => ({
      productUrls: state.crawlUrls,
      categoryHintsByProduct: {},
      stats: { sitemapUsed: true, collectionsCrawled: 1, tavilyFallback: false, totalDiscovered: state.crawlUrls.length, truncated: false },
    }),
  }],
  ["@/lib/catalog", {
    resolveBrandDetailed: async () => ({ id: "brand-1", created: false }),
    resolveDesigner: async () => null,
    resolveCategory: async () => null,
  }],
  ["@/lib/slug", { slugify: (value) => String(value).toLowerCase().replace(/[^a-z0-9]+/g, "-") }],
  ["nanoid", { nanoid: () => "unique" }],
  ["@/lib/productImages", {
    getBrandCatalogueImageCandidates: () => [],
    getStoredBrandCatalogueImage: () => null,
  }],
  ["@/lib/bulk/canonicalSourceUrl", { normalizedIdentityUrl: (url) => url?.toLowerCase() ?? null }],
  ["@/lib/bulk/productDuplicateIdentity", {
    createProductIdentityIndex: () => ({ findCandidates: () => [], add: () => {} }),
    resolveProductIdentity: () => ({ decision: "distinct" }),
  }],
  ["@/lib/bulk/productIdentityPersistence", {
    recordProductIdentityDecision: async () => {},
    registerProductIdentity: async () => ({}),
  }],
  ["@/lib/bulk/brandImportDiagnostics", { recordBrandImportDiagnostic: async () => {} }],
  ["@/lib/brandIdentity", { resolveCanonicalBrandName: async () => "Test Brand" }],
  ["@/lib/productCategory", {
    categoryFromProductUrl: () => null,
    parseProductCategoryHints: (value) => value ?? {},
    resolveProductCategoryHint: () => null,
    savedCategory: (hint) => hint,
  }],
]);

Module._load = function (request, parent, isMain) {
  if (mocks.has(request)) return mocks.get(request);
  return originalLoad.call(this, request, parent, isMain);
};

const { extractBrandCatalogue } = require("../lib/bulk/brandCatalogueService.ts");

function reset(urls, failingUrls) {
  state.run = null;
  state.products = [];
  state.crawlUrls = urls;
  state.failingUrls = new Set(failingUrls);
  state.attempts = new Map();
  state.blockExtraction = false;
  state.extractionDelayMs = 0;
  state.extractionStartedCount = 0;
  state.signalSeen = null;
  state.notifyExtractionStarted = null;
}

async function extract(options = {}) {
  const events = [];
  await extractBrandCatalogue(
    "project-1",
    "https://test-brand.example/",
    (event) => events.push(event),
    options,
  );
  const result = events.findLast((event) => event.type === "done" || event.type === "controlled");
  assert.ok(result, JSON.stringify(events.at(-1)));
  return result;
}

test("persists accurate partial counts and retries large failed queues in distinct batches", async () => {
  const one = "https://test-brand.example/products/one";
  const two = "https://test-brand.example/products/two";
  const three = "https://test-brand.example/products/three";
  reset([one, two, three], [two]);

  const partial = await extract();
  assert.deepEqual(
    { processed: partial.processed, added: partial.added, failed: partial.failed },
    { processed: 2, added: 2, failed: 1 },
  );
  assert.equal(state.run.status, "partial");
  assert.equal(state.run.next_index, 3);

  const manyUrls = Array.from({ length: 25 }, (_, index) =>
    `https://test-brand.example/products/model-${index + 1}`,
  );
  reset(manyUrls, manyUrls);
  let batch = await extract();
  const runId = batch.runId;
  assert.equal(batch.hasMore, true);
  batch = await extract({ runId });
  assert.deepEqual(
    { processed: batch.processed, failed: batch.failed, hasMore: batch.hasMore },
    { processed: 0, failed: 25, hasMore: false },
  );
  assert.equal(state.run.status, "partial");

  state.failingUrls.clear();
  batch = await extract({ runId, retryFailed: true });
  assert.deepEqual(
    { processed: batch.processed, failed: batch.failed, hasMore: batch.hasMore },
    { processed: 20, failed: 5, hasMore: true },
  );
  assert.equal(state.run.retry_cursor, 20);
  batch = await extract({ runId, retryFailed: true });
  assert.deepEqual(
    { processed: batch.processed, added: batch.added, failed: batch.failed, hasMore: batch.hasMore },
    { processed: 25, added: 25, failed: 0, hasMore: false },
  );
  assert.equal(state.run.status, "complete");
  assert.equal(state.run.retry_cursor, 0);
  assert.equal(state.attempts.get(manyUrls[0]), 2);
  assert.equal(state.attempts.get(manyUrls[24]), 2);

  const staleUrl = "https://test-brand.example/products/stale-sitemap-entry";
  const transientUrl = "https://test-brand.example/products/transient-timeout";
  reset([staleUrl, transientUrl], [staleUrl, transientUrl]);
  batch = await extract();
  assert.equal(batch.failed, 2);
  state.failingUrls.delete(transientUrl);
  batch = await extract({ runId: batch.runId, retryFailed: true });
  assert.deepEqual(
    { processed: batch.processed, added: batch.added, failed: batch.failed, hasMore: batch.hasMore },
    { processed: 1, added: 1, failed: 1, hasMore: false },
  );
  assert.equal(state.attempts.get(staleUrl), 1);
  assert.equal(state.attempts.get(transientUrl), 2);
  assert.equal(state.run.status, "partial");

  const stagedUrl = "https://test-brand.example/products/staged-chair";
  reset([stagedUrl], []);
  state.run = {
    id: "run-staged",
    source_url: "https://test-brand.example/",
    brand_id: "brand-1",
    brand_name: "Test Brand",
    project_id: "project-1",
    product_urls: [stagedUrl],
    product_category_hints: {},
    failed_urls: [],
    failure_details: {},
    retry_urls: [],
    retry_cursor: 0,
    discovery_truncated: false,
    next_index: 0,
    processed_count: 0,
    added_count: 0,
    duplicate_count: 0,
    failed_count: 0,
    batch_intake_id: "batch-1",
    batch_intake_name: "Client shortlist",
    staged_product_data: {
      [stagedUrl]: {
        name: "Staged Chair",
        brandName: "Test Brand",
        designerName: null,
        categoryHint: null,
        description: "Staged product data",
        materials: null,
        dimensions: null,
        priceText: null,
        imageUrls: ["https://test-brand.example/chair.jpg"],
        imagesLowConfidence: false,
        canonicalUrl: stagedUrl,
        sourceDomain: "test-brand.example",
        resolvedUrl: stagedUrl,
        alternateUrls: [],
        identityAttributes: { identifiers: {}, alternateUrls: [] },
      },
    },
  };
  const staged = await extract({ runId: "run-staged" });
  assert.equal(staged.added, 1);
  assert.equal(state.products[0].name, "Staged Chair");
  assert.equal(state.products[0].batch_intake_id, "batch-1");
  assert.equal(state.products[0].batch_intake_name, "Client shortlist");
  assert.equal(state.attempts.has(stagedUrl), false, "handoff should use staged extraction without fetching the product again");

  Module._load = originalLoad;
  Module._resolveFilename = originalResolveFilename;
});

test("cancelling an active brand import aborts product extraction without saving a false failure", async () => {
  const url = "https://test-brand.example/products/sofa";
  reset([url], []);
  state.blockExtraction = true;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  state.notifyExtractionStarted = () => markStarted();
  const controller = new AbortController();
  const events = [];
  const running = extractBrandCatalogue(
    "project-1",
    "https://test-brand.example/",
    (event) => events.push(event),
    { signal: controller.signal },
  );
  await started;
  assert.ok(state.signalSeen);
  controller.abort();
  await running;

  assert.ok(events.some((event) => event.type === "error" && /cancelled/i.test(event.message)));
  assert.equal(state.products.length, 0);
  assert.equal(state.run.status, "ready");
});

test("pausing checkpoints completed product pages and resumes from the saved index", async () => {
  const urls = Array.from({ length: 8 }, (_, index) =>
    `https://test-brand.example/products/pause-${index + 1}`,
  );
  reset(urls, []);
  state.extractionDelayMs = 80;
  let requestedPause = false;
  state.notifyExtractionStarted = () => {
    if (requestedPause) return;
    requestedPause = true;
    setTimeout(() => { state.run.control_state = "pause_requested"; }, 10);
  };

  const paused = await extract();
  assert.equal(paused.type, "controlled");
  assert.equal(paused.state, "paused");
  assert.equal(state.run.control_state, "paused");
  assert.equal(state.run.next_index, 4);
  assert.equal(state.products.length, 4);
  assert.equal(paused.hasMore, true);

  state.run.control_state = "running";
  state.extractionDelayMs = 0;
  const resumed = await extract({ runId: state.run.id });
  assert.equal(resumed.type, "done");
  assert.equal(resumed.added, 8);
  assert.equal(resumed.hasMore, false);
  assert.equal(state.products.length, 8);
});

test("stopping preserves completed pages and does not schedule remaining products", async () => {
  const urls = Array.from({ length: 8 }, (_, index) =>
    `https://test-brand.example/products/stop-${index + 1}`,
  );
  reset(urls, []);
  state.extractionDelayMs = 80;
  let requestedStop = false;
  state.notifyExtractionStarted = () => {
    if (requestedStop) return;
    requestedStop = true;
    setTimeout(() => { state.run.control_state = "stop_requested"; }, 10);
  };

  const stopped = await extract();
  assert.equal(stopped.type, "controlled");
  assert.equal(stopped.state, "stopped");
  assert.equal(state.run.control_state, "stopped");
  assert.equal(state.run.next_index, 4);
  assert.equal(state.products.length, 4);
  assert.equal(stopped.hasMore, true);
});
