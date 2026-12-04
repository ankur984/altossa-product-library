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

const { extractRenderedListing, renderCatalogueListings } = require("../lib/bulk/renderedListing.ts");
const { crawlBrandCatalogue } = require("../lib/bulk/brandCrawl.ts");

function listingHtml({
  cardNames = ["Sofa One", "Armchair One", "Sofa Two"],
  includeFilters = true,
  cardTypeIds = true,
} = {}) {
  const cards = cardNames.map((name, index) => {
    const category = name.toLowerCase().includes("armchair") ? "Armchairs" : "Sofas";
    const typeId = category === "Armchairs" ? "116" : "115";
    return `
      <article class="product-card" data-product-type="${category}" data-tipologia="${cardTypeIds ? `109,${typeId}` : "109"}" data-model="model-${index + 1}">
        <a href="en/products/${name.toLowerCase().replace(/\s+/g, "-")}?c=109">
          <img data-src="/images/${index + 1}.jpg" alt="${name}">
          <h2>${name}</h2>
        </a>
      </article>
    `;
  }).join("");
  return `
    <html>
      <head><base href="https://rendered-listing.example/"><title>Modern seating</title></head>
      <body>
        <div class="overlayCookie">This website uses cookies</div>
        <main>
          <h1>Modern seating</h1>
          <div class="product-count">Sofas - Armchairs (${cardNames.length})</div>
          ${includeFilters ? `
            <div class="rowFilter">
              <span data-tipologia="115" onclick='filtraTipologia(115, "sofas")'>Sofas</span>
              <span data-tipologia="116" onclick='filtraTipologia(116, "armchairs")'>Armchairs</span>
              <span data-tipologia="118" onclick='filtraTipologia(118, "cushions")'>Cushions</span>
            </div>
          ` : ""}
          ${cards}
        </main>
      </body>
    </html>
  `;
}

function mockBrowser(html, url) {
  const clickedIndexes = [];
  const page = {
    goto: async () => ({ status: () => 200 }),
    url: () => url,
    isClosed: () => false,
    waitForTimeout: async () => {},
    waitForFunction: async () => {},
    content: async () => html,
    close: async () => {},
    locator(selector) {
      return {
        first: () => ({ waitFor: async () => {} }),
        evaluateAll: async () => {
          if (selector.includes("[data-tipologia]")) {
            return [
              { index: 0, label: "Sofas" },
              { index: 1, label: "Armchairs" },
              { index: 2, label: "Cushions" },
            ];
          }
          return -1;
        },
        nth(index) {
          return { click: async () => { clickedIndexes.push(index); } };
        },
      };
    },
  };
  return {
    clickedIndexes,
    browser: {
      isConnected: () => true,
      newPage: async () => page,
      close: async () => {},
    },
  };
}

test("extracts rendered product cards, metadata, explicit type filters, and count", () => {
  const url = "https://rendered-listing.example/en/products?c=109";
  const listing = extractRenderedListing(listingHtml(), url);

  assert.equal(listing.displayedProductCount, 3);
  assert.deepEqual(listing.products.map((product) => product.title), [
    "Sofa One",
    "Armchair One",
    "Sofa Two",
  ]);
  assert.equal(
    listing.products[0].url,
    "https://rendered-listing.example/en/products/sofa-one?c=109",
  );
  assert.equal(listing.products[0].imageUrl, "https://rendered-listing.example/images/1.jpg");
  assert.deepEqual(listing.products[0].categoryLabels, ["Sofas"]);
  assert.equal(listing.products[0].metadata["data-model"], "model-1");
  assert.equal(listing.products[0].metadata["data-tipologia"], "109,115");
  assert.deepEqual(listing.categoryFilters.map((filter) => filter.label), [
    "Sofas",
    "Armchairs",
    "Cushions",
  ]);
  assert.equal(listing.cookieOverlayDetected, true);
});

test("matches subtype filters against product-card taxonomy IDs without treating IDs as labels", async () => {
  const url = "https://rendered-listing.example/en/products?c=109";
  const html = listingHtml().replace(
    'data-tipologia="109,115" data-model="model-1"',
    'data-tipologia="109,115,116" data-model="model-1"',
  );
  const { browser, clickedIndexes } = mockBrowser(html, url);
  const [listing] = await renderCatalogueListings([url], {
    browserProvider: async () => browser,
  });

  assert.deepEqual(listing.categoryFilters.map((filter) => filter.label), [
    "Sofas",
    "Armchairs",
    "Cushions",
  ]);
  assert.deepEqual(listing.subtypeListings.map((filter) => [
    filter.label,
    filter.products.length,
    filter.evidence,
    filter.verified,
    filter.clicked,
  ]), [
    ["Sofas", 2, "product_card_attribute", true, false],
    ["Armchairs", 2, "product_card_attribute", true, false],
    ["Cushions", 3, "interactive_filter", false, true],
  ]);
  assert.deepEqual(clickedIndexes, [2]);
});

test("does not verify an interactive subtype when clicking leaves product cards unchanged", async () => {
  const url = "https://rendered-listing.example/en/products?c=109";
  const { browser } = mockBrowser(listingHtml({ cardTypeIds: false }), url);
  const [listing] = await renderCatalogueListings([url], {
    browserProvider: async () => browser,
  });

  assert.equal(listing.subtypeListings[0].clicked, true);
  assert.equal(listing.subtypeListings[0].verified, false);
  assert.equal(listing.subtypeListings[0].failure, "The filter did not change the rendered product cards.");
});

test("reads displayed counts from nested markup with multiple children", () => {
  const listing = extractRenderedListing(
    "<html><body><div class='count'>Sofas - Armchairs (<span>27</span>)<b></b><i></i></div></body></html>",
    "https://rendered-listing.example/en/products",
  );

  assert.equal(listing.displayedProductCount, 27);
});

test("separates product-card taxonomy attributes from interactive type filters", () => {
  const listing = extractRenderedListing(
    `<html><head><base href="https://rendered-listing.example/"></head><body>
      <div class="title col-xs-2">Sofas - Armchairs 27</div>
      <a data-category="2" href="/en/products?c=2">Tables</a>
      <a data-category="109">Sofas - Armchairs</a>
      <div class="filters"><span data-tipologia="115" onclick="filterType(115)">Sofas</span></div>
      <div class="boxProdotto" data-tipologia="109,115" onclick="backScroll()">
        <a href="/en/products/sofa-one"><img src="/sofa.jpg" alt="Sofa One"><h2>Sofa One</h2></a>
      </div>
    </body></html>`,
    "https://rendered-listing.example/en/products?c=109",
  );

  assert.equal(listing.displayedProductCount, 27);
  assert.equal(listing.categoryFilters.length, 1);
  assert.equal(listing.categoryFilters[0].label, "Sofas");
  assert.equal(listing.products.length, 1);
  assert.equal(listing.products[0].metadata["data-tipologia"], "109,115");
  assert.deepEqual(listing.products[0].categoryLabels, []);
});

test("does not mistake product-card type metadata for filter controls", () => {
  const listing = extractRenderedListing(
    listingHtml({ includeFilters: false }),
    "https://rendered-listing.example/en/products?c=109",
  );

  assert.equal(listing.categoryFilters.length, 0);
  assert.equal(listing.products.length, 3);
});

test("reports a rendered page with no product cards instead of inventing URLs", () => {
  const listing = extractRenderedListing(
    "<html><body><h1>Products</h1><p>No items available</p></body></html>",
    "https://empty-listing.example/products",
  );

  assert.deepEqual(listing.products, []);
  assert.equal(listing.displayedProductCount, null);
});

test("reports each rendered catalogue page as it starts and completes", async () => {
  const url = "https://rendered-listing.example/en/products?c=109";
  const { browser } = mockBrowser(listingHtml(), url);
  const progress = [];

  const [listing] = await renderCatalogueListings([url], {
    browserProvider: async () => browser,
    onPageProgress: (event) => progress.push(event),
  });

  assert.equal(listing.products.length, 3);
  assert.deepEqual(progress.map(({ url: pageUrl, index, total, stage }) => ({
    url: pageUrl,
    index,
    total,
    stage,
  })), [
    { url, index: 0, total: 1, stage: "starting" },
    { url, index: 1, total: 1, stage: "started" },
    { url, index: 1, total: 1, stage: "completed" },
  ]);
  assert.equal(progress[2].productCount, 3);
  assert.equal(progress[2].httpStatus, 200);
  assert.ok(progress[2].durationMs >= 0);
});

test("reports browser launch failures for every requested rendered page", async () => {
  const results = await renderCatalogueListings(
    ["https://unavailable-browser.example/products", "https://unavailable-browser.example/seating"],
    { browserProvider: async () => { throw new Error("Browser session unavailable"); } },
  );

  assert.equal(results.length, 2);
  assert.ok(results.every((result) => result.error === "Browser session unavailable"));
});

test("adds rendered subtype products and replaces broad category hints", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://rendered-brand-fixture.example";
  const categoryUrl = `${origin}/en/products?c=109`;
  const sourceProducts = ["Sofa One", "Armchair One", "Sofa Two"];
  const staticHtml = "<html><head><title>Seating</title></head><body><h1>Seating</h1></body></html>";
  const staticSitemap = `<urlset><url><loc>${categoryUrl}</loc></url></urlset>`;
  const rendered = extractRenderedListing(
    listingHtml().replace("https://rendered-listing.example/", `${origin}/`),
    categoryUrl,
  );
  assert.equal(rendered.products.length, 3);

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) return new Response(staticSitemap, { status: 200 });
    if (url === categoryUrl) {
      return new Response(staticHtml, { status: 200, headers: { "content-type": "text/html" } });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    const homepage = {
      ...extractRenderedListing(
        `<html><body><nav><a href="${categoryUrl}">Seating</a></nav></body></html>`,
        `${origin}/en/`,
      ).signals,
      title: "Rendered Brand",
      links: [{ href: categoryUrl, text: "Seating", isNavigation: true }],
    };
    const diagnostics = [];
    const result = await crawlBrandCatalogue(
      `${origin}/en/`,
      homepage,
      undefined,
      {
        maxProducts: 10,
        maxCollections: 5,
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
        renderedListingFetcher: async (urls) => urls.map((url) => ({
          ...rendered,
          url,
          httpStatus: 200,
          subtypeListings: [
            {
              label: "Sofas",
              evidence: "product_card_attribute",
              displayedProductCount: 2,
              products: [rendered.products[0], rendered.products[2]],
              clicked: true,
              verified: true,
            },
            {
              label: "Armchairs",
              evidence: "product_card_attribute",
              displayedProductCount: 2,
              products: [rendered.products[1], rendered.products[0]],
              clicked: true,
              verified: true,
            },
            {
              label: "Cushions",
              evidence: "product_card_attribute",
              displayedProductCount: 0,
              products: [],
              clicked: true,
              verified: true,
            },
            {
              label: "With Armrests",
              evidence: "interactive_filter",
              displayedProductCount: null,
              products: rendered.products,
              clicked: true,
              verified: false,
              failure: "The filter did not change the rendered product cards.",
            },
          ],
        })),
      },
    );

    assert.equal(result.productUrls.length, 3);
    assert.deepEqual(result.categoryHintsByProduct[rendered.products[0].url], [
      { slug: "sofas", name: "Sofas" },
      { slug: "armchairs", name: "Armchairs" },
    ]);
    assert.deepEqual(result.categoryHintsByProduct[rendered.products[1].url], [
      { slug: "armchairs", name: "Armchairs" },
    ]);
    assert.equal(
      result.categoryCoverage.find((category) => category.slug === "sofas")?.renderedProductCount,
      2,
    );
    assert.equal(
      result.categoryCoverage.find((category) => category.slug === "armchairs")?.renderedProductCount,
      2,
    );
    assert.equal(
      result.categoryCoverage.some((category) => category.name === "With Armrests"),
      false,
    );
    assert.ok(diagnostics.some((item) =>
      item.stage === "browser_subtype" &&
      item.categoryName === "With Armrests" &&
      item.outcome === "ignored",
    ));
    assert.ok(diagnostics.some((item) =>
      item.stage === "browser_subtype" &&
      item.categoryName === "Sofas" &&
      item.counts.displayedProducts === 2 &&
      item.counts.renderedProducts === 2,
    ));
    assert.equal(result.stats.browserRenderFailures, 0);
    assert.equal(result.stats.renderedPagesCrawled, 1);
    assert.deepEqual(sourceProducts, ["Sofa One", "Armchair One", "Sofa Two"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("resolves empty category routes from verified parent taxonomy filters", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://taxonomy-route-fixture.example";
  const parentUrl = `${origin}/en/products?c=5`;
  const loungeUrl = `${origin}/en/products?c=16`;
  const emptyTypeUrl = `${origin}/en/products?c=17`;
  const products = [{
    url: `${origin}/en/products/lounge-chair?c=5`,
    title: "Lounge Chair",
    imageUrl: null,
    categoryLabels: [],
    metadata: {},
  }];
  const staticHtml = "<html><head><title>Products</title></head><body><h1>Products</h1></body></html>";
  const sitemap = `<urlset>${[parentUrl, loungeUrl, emptyTypeUrl].map((url) => `<url><loc>${url}</loc></url>`).join("")}</urlset>`;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) return new Response(sitemap, { status: 200 });
    if ([parentUrl, loungeUrl, emptyTypeUrl].includes(url)) return new Response(staticHtml, { status: 200 });
    return new Response("Not found", { status: 404 });
  };

  try {
    const homepageSignals = {
      ...extractRenderedListing(
        `<html><body><nav>
          <a href="${parentUrl}">Seating</a>
          <a href="${loungeUrl}">Lounge Chairs</a>
          <a href="${emptyTypeUrl}">Armchairs</a>
        </nav></body></html>`,
        `${origin}/en/`,
      ).signals,
      title: "Taxonomy Fixture",
      links: [
        { href: parentUrl, text: "Seating", isNavigation: true },
        { href: loungeUrl, text: "Lounge Chairs", isNavigation: true },
        { href: emptyTypeUrl, text: "Armchairs", isNavigation: true },
      ],
    };
    const parentListing = extractRenderedListing(
      `<html><body><h1>Seating</h1>
        <article class="product-card" data-tipologia="5,16">
          <a href="/en/products/lounge-chair?c=5"><h2>Lounge Chair</h2></a>
        </article>
      </body></html>`,
      parentUrl,
    );
    const result = await crawlBrandCatalogue(
      `${origin}/en/`,
      homepageSignals,
      undefined,
      {
        maxProducts: 20,
        maxCollections: 10,
        renderedListingFetcher: async (urls) => urls.map((url) => {
          if (url === parentUrl) {
            return {
              ...parentListing,
              url,
              httpStatus: 200,
              subtypeListings: [
                {
                  label: "Lounge Chairs",
                  evidence: "product_card_attribute",
                  filterAttribute: "data-tipologia",
                  filterValue: "16",
                  displayedProductCount: null,
                  products,
                  clicked: false,
                  verified: true,
                },
                {
                  label: "Armchairs",
                  evidence: "interactive_filter",
                  filterAttribute: "data-tipologia",
                  filterValue: "17",
                  displayedProductCount: 0,
                  products: [],
                  clicked: true,
                  verified: true,
                },
              ],
            };
          }
          return {
            ...extractRenderedListing("<html><body><h1>Empty category</h1></body></html>", url),
            url,
            httpStatus: 200,
            subtypeListings: [],
          };
        }),
      },
    );

    const loungeCategory = result.categoryCoverage.find((category) => category.slug === "lounge-chairs");
    const emptyCategory = result.categoryCoverage.find((category) => category.slug === "armchairs");
    assert.equal(loungeCategory?.verificationMethod, "parent_filter_taxonomy", JSON.stringify(result.categoryCoverage));
    assert.equal(loungeCategory?.discoveryStatus, "verified");
    assert.equal(loungeCategory?.productUrls.length, 1);
    assert.equal(loungeCategory?.sourceSubtypeName, "Lounge Chairs");
    assert.equal(loungeCategory?.sourceFilters?.[0]?.productUrlCount, 1);
    assert.equal(emptyCategory?.verificationMethod, "parent_filter_taxonomy");
    assert.equal(emptyCategory?.verifiedByPage, true);
    assert.equal(emptyCategory?.displayedProductCount, 0);
    assert.equal(emptyCategory?.sourceSubtypeName, "Armchairs");
    assert.equal(result.stats.categoryFallbackSearches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("records failed browser rendering and keeps category coverage incomplete", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://render-failure-fixture.example";
  const categoryUrl = `${origin}/en/products/seating/`;
  const staticHtml = "<html><head><title>Seating</title></head><body><h1>Seating</h1></body></html>";
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) return new Response("<urlset></urlset>", { status: 200 });
    if (url === categoryUrl) return new Response(staticHtml, { status: 200 });
    return new Response("Not found", { status: 404 });
  };

  try {
    const homepage = {
      ...extractRenderedListing(
        `<html><body><nav><a href="${categoryUrl}">Seating</a></nav></body></html>`,
        `${origin}/en/`,
      ).signals,
      title: "Render Failure Brand",
      links: [{ href: categoryUrl, text: "Seating", isNavigation: true }],
    };
    const diagnostics = [];
    const result = await crawlBrandCatalogue(
      `${origin}/en/`,
      homepage,
      undefined,
      {
        maxProducts: 10,
        maxCollections: 5,
        onDiagnostic: (diagnostic) => diagnostics.push(diagnostic),
        renderedListingFetcher: async (urls) => urls.map((url) => ({
          ...extractRenderedListing("<html><body>Browser error</body></html>", url),
          httpStatus: null,
          subtypeListings: [],
          cookieOverlayDismissed: false,
          error: "Browser session unavailable",
        })),
      },
    );

    assert.equal(result.stats.browserRenderFailures, 1);
    assert.equal(result.stats.truncated, true);
    assert.equal(result.categoryCoverage.find((category) => category.name === "Seating")?.verifiedByPage, false);
    assert.ok(diagnostics.some((item) =>
      item.stage === "browser_render" && item.outcome === "failed" && /session unavailable/.test(item.reason),
    ));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
