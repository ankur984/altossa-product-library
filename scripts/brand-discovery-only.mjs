import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const { loadEnvConfig } = require("@next/env");
loadEnvConfig(root);

const Module = require("node:module");
const typescript = require("typescript");
const originalResolveFilename = Module._resolveFilename;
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

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const { fetchPageSignals } = require("../lib/pageSignals.ts");
const { crawlBrandCatalogue } = require("../lib/bulk/brandCrawl.ts");
const { renderCatalogueListings } = require("../lib/bulk/renderedListing.ts");

async function probeUrls(urls, concurrency = 4) {
  const outcomes = [];
  let next = 0;
  async function worker() {
    while (true) {
      const index = next++;
      if (index >= urls.length) return;
      const url = urls[index];
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 12_000);
      try {
        const response = await fetch(url, {
          method: "GET",
          redirect: "follow",
          signal: controller.signal,
          headers: { Range: "bytes=0-0" },
        });
        await response.body?.cancel();
        outcomes.push({
          url,
          status: response.status,
          finalUrl: response.url,
          redirected: response.redirected,
          outcome: response.status === 404 || response.status === 410
            ? "stale"
            : response.redirected ? "redirected"
            : response.ok ? "reachable" : "http_error",
        });
      } catch (error) {
        outcomes.push({
          url,
          outcome: controller.signal.aborted ? "timeout" : "network_error",
          reason: error instanceof Error ? error.message : String(error),
        });
      } finally {
        clearTimeout(timer);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, urls.length) }, () => worker()));
  return outcomes.sort((left, right) => left.url.localeCompare(right.url));
}

const probeFile = arg("probe-file");
if (probeFile) {
  const sourcePath = path.resolve(probeFile);
  const source = JSON.parse(await readFile(sourcePath, "utf8"));
  if (!Array.isArray(source.productUrls) || source.productUrls.some((url) => typeof url !== "string")) {
    throw new Error("The probe input must be a discovery summary containing a productUrls array.");
  }
  const outcomes = await probeUrls(source.productUrls);
  const reportPath = sourcePath.replace(/\.json$/i, ".reachability.json");
  const report = {
    sourceSummary: sourcePath,
    checkedAt: new Date().toISOString(),
    testedCount: outcomes.length,
    reachable: outcomes.filter((item) => item.outcome === "reachable").length,
    redirected: outcomes.filter((item) => item.outcome === "redirected").length,
    stale: outcomes.filter((item) => item.outcome === "stale").length,
    httpErrors: outcomes.filter((item) => item.outcome === "http_error").length,
    timeouts: outcomes.filter((item) => item.outcome === "timeout").length,
    networkErrors: outcomes.filter((item) => item.outcome === "network_error").length,
    outcomes,
  };
  await writeFile(reportPath, JSON.stringify(report, null, 2), "utf8");
  console.log(JSON.stringify({ reportPath, ...report }, null, 2));
  process.exit(0);
}

const brandUrl = arg("url");
if (!brandUrl) {
  console.error("Usage: node scripts/brand-discovery-only.mjs --url https://brand.example [--max-products 1500] [--max-collections 80]\n       node scripts/brand-discovery-only.mjs --probe-file <discovery-summary.json>");
  process.exit(2);
}

const maxProducts = Number(arg("max-products", "1500"));
const maxCollections = Number(arg("max-collections", "80"));
if (!Number.isInteger(maxProducts) || maxProducts < 1 || !Number.isInteger(maxCollections) || maxCollections < 1) {
  throw new Error("max-products and max-collections must be positive integers.");
}

const runId = randomUUID();
const outputDirectory = path.join(root, "diagnostics");
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const safeHost = new URL(brandUrl).hostname.replace(/[^a-z0-9.-]+/gi, "-");
const eventFile = path.join(outputDirectory, `${stamp}_${safeHost}_discovery-${runId}.jsonl`);
const summaryFile = path.join(outputDirectory, `${stamp}_${safeHost}_discovery-${runId}.summary.json`);
await mkdir(outputDirectory, { recursive: true });

console.log(`Starting discovery-only crawl for ${brandUrl}`);
console.log("Product extraction and database writes are disabled.");
const homepageSignals = await fetchPageSignals(brandUrl);
const events = [];
const result = await crawlBrandCatalogue(brandUrl, homepageSignals, (message) => {
  console.log(message);
}, {
  maxProducts,
  maxCollections,
  renderedListingFetcher: renderCatalogueListings,
  onDiagnostic: (event) => events.push({ timestamp: new Date().toISOString(), event }),
});

const categorySummary = result.categoryCoverage.map((category) => ({
  ...category,
  productUrlCount: category.productUrls.length,
  countMatches: category.displayedProductCount == null
    ? null
    : category.displayedProductCount === category.renderedProductCount,
  sampleProductUrls: category.productUrls.slice(0, 12),
}));
const renderedValidation = events
  .map(({ event }) => event)
  .filter((event) => event.stage === "browser_render" || event.stage === "browser_subtype")
  .map((event) => ({
    stage: event.stage,
    outcome: event.outcome,
    categoryName: event.categoryName ?? null,
    sourceCategoryName: event.sourceCategoryName ?? null,
    sourceSubtypeName: event.sourceSubtypeName ?? null,
    categoryEvidence: event.categoryEvidence ?? null,
    url: event.url ?? null,
    pageTitle: event.pageTitle ?? null,
    textSnippet: event.textSnippet ?? null,
    counts: event.counts ?? {},
    reason: event.reason ?? null,
    products: event.products ?? [],
  }));
const categoryResolutions = events
  .map(({ event }) => event)
  .filter((event) => event.stage === "browser_category_resolution")
  .map((event) => ({
    url: event.url ?? null,
    parentListingUrl: event.canonicalUrl ?? null,
    categoryName: event.categoryName ?? null,
    sourceSubtypeName: event.sourceSubtypeName ?? null,
    categoryRouteHint: event.categoryRouteHint ?? null,
    counts: event.counts ?? {},
    reason: event.reason ?? null,
    productUrls: event.urls ?? [],
  }));
const summary = {
  runId,
  startedAt: events[0]?.timestamp ?? new Date().toISOString(),
  finishedAt: new Date().toISOString(),
  brandUrl,
  mode: "discovery-only",
  productExtractionPerformed: false,
  databaseWrites: 0,
  productUrlCount: result.productUrls.length,
  duplicateCount: result.stats.duplicateProductUrls,
  stats: result.stats,
  categories: categorySummary,
  categoryResolutions,
  renderedValidation,
  unverifiedCategories: categorySummary.filter((category) => !category.verifiedByPage).map((category) => category.name),
  reachability: "Not tested; run this script separately with --probe-file <summary.json>.",
  productUrls: result.productUrls,
  eventFile,
  summaryFile,
};

await appendFile(eventFile, events.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
await writeFile(summaryFile, JSON.stringify(summary, null, 2), "utf8");
console.log(JSON.stringify({
  runId,
  productUrlCount: summary.productUrlCount,
  duplicateCount: summary.duplicateCount,
  categoriesDiscovered: result.stats.categoriesDiscovered,
  unverifiedCategories: summary.unverifiedCategories,
  renderedValidation: summary.renderedValidation.map((item) => ({
    stage: item.stage,
    outcome: item.outcome,
    categoryName: item.categoryName,
    pageTitle: item.pageTitle,
    counts: item.counts,
    reason: item.reason,
  })),
  truncated: result.stats.truncated,
  reachability: summary.reachability,
  eventFile,
  summaryFile,
}, null, 2));
