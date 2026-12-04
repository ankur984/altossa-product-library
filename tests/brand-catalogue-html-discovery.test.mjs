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

const {
  collectionAncestorsFromProductUrl,
  discoverPotentialCollectionLinks,
  discoverProductLinks,
  discoverPaginationLinks,
  discoverFromSitemap,
  hasUnlinkedLoadMoreControl,
  isProductListingPage,
} = require("../lib/bulk/discoverLinks.ts");
const { fetchPageSignals } = require("../lib/pageSignals.ts");
const { classifyFromSignals } = require("../lib/bulk/classify.ts");
const { crawlBrandCatalogue } = require("../lib/bulk/brandCrawl.ts");
const tavilyModule = require("../lib/tavily.ts");

function signals(url, html) {
  return {
    html,
    finalUrl: url,
    title: null,
    metaDescription: null,
    canonicalUrl: null,
    ogImages: [],
    galleryImages: [],
    jsonLd: [],
    jsonLdTypes: [],
    links: [],
    textSnippet: "",
    byline: { brandName: null, designerName: null },
  };
}

test("resolves relative catalogue links against the document base URL", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://base-url-fixture.example";
  globalThis.fetch = async () => new Response(`
    <html><head><base href="${origin}/"></head>
      <body><nav><a href="en/products?c=5">Seating</a></nav></body>
    </html>
  `, { status: 200, headers: { "content-type": "text/html" } });

  try {
    const parsed = await fetchPageSignals(`${origin}/en/`);
    assert.deepEqual(parsed.links, [{
      href: `${origin}/en/products?c=5`,
      text: "Seating",
      isNavigation: true,
    }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("discovers generic data-url product cards on unknown category routes", () => {
  const url = "https://example.com/en/products/sommier/";
  const page = signals(url, `
    <body><main>
      <div class="product-card" data-url="/en/products/sommier/bed-one/"><img src="/one.jpg"></div>
      <div class="product-card" data-url="/en/products/sommier/bed-two/"><img src="/two.jpg"></div>
      <div class="product-card" data-url="/en/products/sommier/bed-three/"><img src="/three.jpg"></div>
    </main></body>
  `);

  assert.equal(isProductListingPage(page), true);
  assert.equal(classifyFromSignals(url, page), "collection");
  assert.deepEqual(discoverProductLinks(page, 10), [
    "https://example.com/en/products/sommier/bed-one/",
    "https://example.com/en/products/sommier/bed-two/",
    "https://example.com/en/products/sommier/bed-three/",
  ]);
});

test("discovers individual artwork pages from gallery work cards", () => {
  const url = "https://gallery.example/oeuvres/";
  const page = signals(url, `
    <body><main>
      <article class="artwork-card"><a href="/oeuvre/fragment-dune-ile-1/"><h2>Fragment d'une île #1</h2></a></article>
      <article class="artwork-card"><a href="/oeuvre/fragment-dune-ile-2/"><h2>Fragment d'une île #2</h2></a></article>
      <article class="artwork-card"><a href="/oeuvre/fragment-dune-ile-3/"><h2>Fragment d'une île #3</h2></a></article>
    </main></body>
  `);

  assert.deepEqual(discoverProductLinks(page, 10), [
    "https://gallery.example/oeuvre/fragment-dune-ile-1/",
    "https://gallery.example/oeuvre/fragment-dune-ile-2/",
    "https://gallery.example/oeuvre/fragment-dune-ile-3/",
  ]);
});

test("does not mistake product galleries and related product cards for category pages", () => {
  const url = "https://example.com/en/products/beds/bed-one/";
  const page = signals(url, `
    <body><main class="single-product">
      <div class="product-gallery">
        <img src="/one.jpg"><img src="/two.jpg">
      </div>
      <div class="related-products">
        <a class="product-card" href="/en/products/beds/bed-two/"><img src="/related.jpg"></a>
        <a class="product-card" href="/en/products/beds/bed-three/"><img src="/related-2.jpg"></a>
        <a class="product-card" href="/en/products/beds/bed-four/"><img src="/related-3.jpg"></a>
      </div>
    </main></body>
  `);

  assert.equal(isProductListingPage(page), false);
  assert.equal(classifyFromSignals(url, page), "product");
});

test("ignores site navigation product links while discovering cards", () => {
  const url = "https://example.com/en/products/sommier/";
  const page = signals(url, `
    <body>
      <div class="sub-menu-products"><a href="/en/products/sommier/nav-item/">Navigation item</a></div>
      <main>
        <a class="full-link" href="/en/products/sommier/card-item/"><img src="/card.jpg"></a>
      </main>
    </body>
  `);

  assert.deepEqual(discoverProductLinks(page, 10), [
    "https://example.com/en/products/sommier/card-item/",
  ]);
});

test("infers category ancestors from product URLs without known category names", () => {
  assert.deepEqual(
    collectionAncestorsFromProductUrl("https://example.com/en/products/sommier/bed-one/"),
    ["https://example.com/en/products/sommier/"],
  );
});

test("queues unrecognized catalogue routes for page-content classification", () => {
  const url = "https://example.com/en/";
  const page = signals(url, `<nav><a href="/en/products/sommier/">Sommier</a></nav>`);
  page.links = [
    { href: "https://example.com/en/products/sommier/", text: "Sommier" },
    { href: "https://example.com/en/products/armchairs/", text: "Armchairs" },
  ];

  assert.deepEqual(discoverPotentialCollectionLinks(page, 10), [
    "https://example.com/en/products/sommier/",
  ]);
});

test("follows numbered pages only inside pagination controls", () => {
  const url = "https://example.com/en/products/sommier/";
  const page = signals(url, `
    <body>
      <div class="pagination">
        <a href="?page=2">2</a>
        <a href="?page=3">3</a>
      </div>
      <a href="/en/products/sommier/unrelated/">3</a>
    </body>
  `);

  assert.deepEqual(discoverPaginationLinks(page, 5), [
    "https://example.com/en/products/sommier/?page=2",
    "https://example.com/en/products/sommier/?page=3",
  ]);
});

test("flags unlinked load-more controls rather than implying full discovery", () => {
  const url = "https://example.com/en/products/sommier/";
  const page = signals(url, `<button type="button">Load more products</button>`);

  assert.equal(hasUnlinkedLoadMoreControl(page), true);
  assert.deepEqual(discoverPaginationLinks(page, 5), []);
});

test("retains product category provenance discovered from a collection page", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://pianca-fixture.example";
  const collectionUrl = `${origin}/it/prodotti/madie/`;
  const productUrls = [1, 2, 3].map((index) => `${origin}/it/prodotti/madie/modello-${index}/`);
  const collectionHtml = `
    <html><head><title>Madie | Pianca</title></head><body>
      <main><h1>Madie</h1>
        ${productUrls.map((url, index) => `<a class="product-card" href="${url}"><img src="/${index}.jpg"></a>`).join("")}
      </main>
    </body></html>
  `;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === collectionUrl) {
      return new Response(collectionHtml, {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    const homepage = signals(`${origin}/it/`, `
      <html><body><nav><a href="${collectionUrl}">Madie</a></nav></body></html>
    `);
    homepage.links = [{ href: collectionUrl, text: "Madie", isNavigation: true }];
    const result = await crawlBrandCatalogue(
      `${origin}/it/`,
      homepage,
      undefined,
      { maxProducts: 10, maxCollections: 5 },
    );

    assert.deepEqual(result.productUrls, productUrls);
    for (const url of productUrls) {
      assert.deepEqual(result.categoryHintsByProduct[url], [
        { slug: "sideboards", name: "Sideboards" },
      ]);
    }
    assert.equal(result.categoryCoverage[0].verifiedByPage, true);
    assert.equal(result.categoryCoverage[0].directProductLinks, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not assign a brand homepage title as the category for featured products", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://homepage-fixture.example";
  const productUrls = [1, 2, 3].map((index) => `${origin}/products/model-${index}/`);
  globalThis.fetch = async () => new Response("Not found", { status: 404 });

  try {
    const homepage = signals(`${origin}/en/`, `
      <html><head><title>Example Brand</title></head><body><main>
        ${productUrls.map((url) => `<a class="product-card" href="${url}"><img src="/product.jpg"></a>`).join("")}
      </main></body></html>
    `);
    homepage.title = "Example Brand";
    const result = await crawlBrandCatalogue(
      `${origin}/en/`,
      homepage,
      undefined,
      { maxProducts: 10, maxCollections: 5 },
    );

    assert.deepEqual(result.productUrls, productUrls);
    assert.deepEqual(result.categoryHintsByProduct, {});
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not treat a generic products navigation link as a category named after the brand", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://generic-nav-fixture.example";
  const indexUrl = `${origin}/en/products`;
  const noveltiesUrl = `${origin}/en/products?c=new`;
  const products = [1, 2, 3].map((index) => `${origin}/en/products/model-${index}`);
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) return new Response("", { status: 404 });
    if (url === indexUrl || url === noveltiesUrl) {
      return new Response("<html><title>Example Brand</title><h1>Example Brand</h1></html>", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    const homepage = signals(`${origin}/en/`, `
      <html><head><title>Example Brand</title></head><body>
        <nav>
          <a href="${indexUrl}">Products</a>
          <a href="${noveltiesUrl}">Novelties</a>
          <a href="${origin}/en/catalogues">Catalogues</a>
        </nav>
        ${products.map((url) => `<a class="product-card" href="${url}"><img src="/product.jpg"></a>`).join("")}
      </body></html>
    `);
    homepage.title = "Example Brand";
    homepage.links = [
      { href: indexUrl, text: "Products", isNavigation: true },
      { href: noveltiesUrl, text: "Novelties", isNavigation: true },
      { href: `${origin}/en/catalogues`, text: "Catalogues", isNavigation: true },
      ...products.map((href) => ({ href, text: "Product" })),
    ];
    const result = await crawlBrandCatalogue(
      `${origin}/en/`,
      homepage,
      undefined,
      { maxProducts: 10, maxCollections: 5 },
    );

    assert.equal(result.stats.categoriesDiscovered, 0);
    assert.deepEqual(result.categoryCoverage, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("discovers query-based catalogue pages and links their source category to sitemap products", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://cattelan-fixture.example";
  const categoryUrl = `${origin}/it/products?c=25`;
  const productUrl = `${origin}/it/products/C00C97A1-FD7B-48FA-928B-3DE12E0AB6B7?c=25`;
  const sitemap = `<?xml version="1.0"?><urlset>
    <url><loc>${categoryUrl}</loc></url>
    <url><loc>${productUrl}</loc></url>
  </urlset>`;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) return new Response(sitemap, { status: 200 });
    if (url === categoryUrl) {
      return new Response("<html><head><title>tavolini | Cattelan Italia</title></head><body><h1>Tavolini</h1></body></html>", {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    assert.deepEqual(collectionAncestorsFromProductUrl(productUrl), [categoryUrl]);
    const result = await crawlBrandCatalogue(
      `${origin}/it/`,
      signals(`${origin}/it/`, "<html><body></body></html>"),
      undefined,
      { maxProducts: 10, maxCollections: 5 },
    );

    assert.deepEqual(result.productUrls, [productUrl]);
    assert.deepEqual(result.categoryHintsByProduct[productUrl], [
      { slug: "coffee-tables", name: "Coffee Tables" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not promote non-navigation facets into catalogue categories", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://facet-fixture.example";
  const seatingUrl = `${origin}/en/products?c=5`;
  const fixedUrl = `${origin}/en/products?c=8`;
  const sitemap = `<urlset>
    <url><loc>${seatingUrl}</loc></url><url><loc>${fixedUrl}</loc></url>
    <url><loc>${origin}/en/products/seat-one?c=5</loc></url>
  </urlset>`;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) return new Response(sitemap, { status: 200 });
    if (url === seatingUrl) return new Response("<html><title>Seating</title><h1>Seating</h1></html>", { status: 200 });
    if (url === fixedUrl) return new Response("<html><title>Fixed</title><h1>Fixed</h1></html>", { status: 200 });
    return new Response("Not found", { status: 404 });
  };

  try {
    const homepage = signals(`${origin}/en/`, "<html><nav></nav></html>");
    homepage.links = [
      { href: seatingUrl, text: "Seating", isNavigation: true },
      { href: fixedUrl, text: "Fixed", isNavigation: false },
    ];
    const result = await crawlBrandCatalogue(
      `${origin}/en/`,
      homepage,
      undefined,
      { maxProducts: 10, maxCollections: 5 },
    );

    assert.deepEqual(result.categoryCoverage.map((category) => category.name), ["Seating"]);
    assert.equal(result.categoryCoverage[0].sitemapFilterMatches, 1);
    assert.equal(result.categoryCoverage[0].verifiedByPage, false);
    assert.equal(result.categoryCoverage[0].truncated, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("deduplicates product URLs across category query variants while retaining both source categories", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://mixed-types-fixture.example";
  const coffeeUrl = `${origin}/en/products?c=25`;
  const seatingUrl = `${origin}/en/products?c=5`;
  const sharedCoffee = `${origin}/en/products/model-one?c=25`;
  const sharedSeating = `${origin}/en/products/model-one?c=5`;
  const products = [
    sharedCoffee,
    sharedSeating,
    `${origin}/en/products/model-two?c=25`,
    `${origin}/en/products/model-three?c=5`,
  ];
  const sitemap = `<urlset>
    <url><loc>${coffeeUrl}</loc></url><url><loc>${seatingUrl}</loc></url>
    ${products.map((url) => `<url><loc>${url}</loc></url>`).join("")}
  </urlset>`;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) return new Response(sitemap, { status: 200 });
    if (url === coffeeUrl) {
      return new Response("<html><title>Coffee Tables</title><h1>Coffee Tables</h1></html>", { status: 200 });
    }
    if (url === seatingUrl) {
      return new Response("<html><title>Seating</title><h1>Seating</h1></html>", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    const homepage = signals(`${origin}/en/`, "<html><nav></nav></html>");
    homepage.links = [
      { href: coffeeUrl, text: "Coffee Tables", isNavigation: true },
      { href: seatingUrl, text: "Seating", isNavigation: true },
    ];
    const diagnostics = [];
    const result = await crawlBrandCatalogue(
      `${origin}/en/`,
      homepage,
      undefined,
      { maxProducts: 10, maxCollections: 5, onDiagnostic: (item) => diagnostics.push(item) },
    );

    assert.equal(result.productUrls.length, 3, JSON.stringify({ result, diagnostics }));
    assert.equal(result.stats.duplicateProductUrls, 1);
    assert.deepEqual(result.categoryHintsByProduct[sharedCoffee], [
      { slug: "coffee-tables", name: "Coffee Tables" },
      { slug: "seating", name: "Seating" },
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("searches a dynamic source category when sitemap and HTML provide no product pages", async () => {
  const originalFetch = globalThis.fetch;
  const originalTavilySearch = tavilyModule.tavilySearch;
  const origin = "https://dynamic-listing-fixture.example";
  const categoryUrl = `${origin}/en/products?c=109`;
  const discoveredProducts = [1, 2, 3].map((index) => `${origin}/en/products/sofa-model-${index}`);
  const sitemap = `<urlset><url><loc>${categoryUrl}</loc></url></urlset>`;
  const searches = [];
  tavilyModule.tavilySearch = async (query) => {
    searches.push(query);
    return {
      query,
      results: discoveredProducts.map((url) => ({ title: "Sofa product", url, content: "Official product page", score: 0.9 })),
    };
  };
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) return new Response(sitemap, { status: 200 });
    if (url === categoryUrl) {
      return new Response("<html><title>Sofas - Armchairs | Brand</title><h1>Sofas - Armchairs</h1></html>", { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    const homepage = signals(`${origin}/en/`, `<html><nav><a href="${categoryUrl}">Sofas - Armchairs</a></nav></html>`);
    homepage.links = [{ href: categoryUrl, text: "Sofas - Armchairs", isNavigation: true }];
    const result = await crawlBrandCatalogue(
      `${origin}/en/`,
      homepage,
      undefined,
      { maxProducts: 10, maxCollections: 5 },
    );

    assert.deepEqual(result.productUrls, discoveredProducts);
    assert.equal(result.stats.categoriesDiscovered, 1);
    assert.equal(result.stats.categoryFallbackSearches, 1);
    assert.equal(searches.length, 3);
    assert.match(searches[0], /Sofas Armchairs/);
    assert.deepEqual(
      new Set(result.categoryHintsByProduct[discoveredProducts[0]].map((hint) => hint.slug)),
      new Set(["sofas-armchairs", "sofas"]),
    );
    assert.deepEqual(result.categoryCoverage.find((item) => item.name === "Sofas Armchairs"), {
      name: "Sofas Armchairs",
      slug: "sofas-armchairs",
      url: categoryUrl,
      discoveryStatus: "unverified",
      verificationMethod: "search_fallback",
      reason: "Search fallback returned candidate URLs but category coverage was not verified.",
      productUrls: discoveredProducts,
      directProductLinks: 0,
      sitemapFilterMatches: 0,
      fallbackResults: 9,
      verifiedByPage: false,
      truncated: true,
    });
    assert.equal(result.categoryCoverage.find((item) => item.name === "Armchairs").productUrls.length, 0);
    assert.equal(result.categoryCoverage.find((item) => item.name === "Sofas").productUrls.length, 3);
  } finally {
    tavilyModule.tavilySearch = originalTavilySearch;
    globalThis.fetch = originalFetch;
  }
});

test("deduplicates sitemap category URLs and excludes product PDF utility routes", async () => {
  const originalFetch = globalThis.fetch;
  const origin = "https://cattelan-sitemap-fixture.example";
  const categoryUrl = `${origin}/it/products?c=25`;
  const productUrl = `${origin}/it/products/C00C97A1-FD7B-48FA-928B-3DE12E0AB6B7?c=25`;
  const sitemap = `<?xml version="1.0"?><urlset>
    <url><loc>${categoryUrl}</loc></url>
    <url><loc>${categoryUrl}#product-info</loc></url>
    <url><loc>${productUrl}</loc></url>
    <url><loc>${productUrl}#product-info</loc></url>
    <url><loc>${origin}/it/products/generaPDF/C00C97A1-FD7B-48FA-928B-3DE12E0AB6B7/</loc></url>
  </urlset>`;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === `${origin}/robots.txt`) return new Response("", { status: 404 });
    if (url === `${origin}/sitemap.xml`) {
      return new Response(sitemap, { status: 200, headers: { "content-type": "application/xml" } });
    }
    return new Response("Not found", { status: 404 });
  };

  try {
    const result = await discoverFromSitemap(`${origin}/it/`, 10, 5, `${origin}/it/`);
    assert.deepEqual(result.productUrls, [productUrl]);
    assert.deepEqual(result.collectionUrls, [categoryUrl]);
    assert.equal(result.truncated, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
