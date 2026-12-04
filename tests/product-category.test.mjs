import assert from "node:assert/strict";
import test from "node:test";
import {
  categoryFromCollectionPage,
  categoryFromProductPage,
  categoryFromProductUrl,
  categoryHintFromExplicitLabel,
  categoryHintsFromEvidence,
  categoryEvidenceMatches,
  guessCategorySlug,
  isBroadProductCategoryLabel,
  mergeProductCategoryHints,
  parseProductCategoryHints,
  refineCategoryHint,
  resolveProductCategoryHint,
  savedCategory,
} from "../lib/productCategory.ts";
import { canonicalProductCategoryLabel } from "../lib/categoryLabel.ts";

test("uses localized product route category when the product has no category hint", () => {
  assert.equal(
    refineCategoryHint("other", "Daily", ["https://example.com/it/prodotti/divani/daily/"]),
    "sofas",
  );
});

test("preserves a specific category supplied by structured product data", () => {
  assert.equal(
    refineCategoryHint("outdoor", "Daily", ["https://example.com/it/prodotti/divani/daily/"]),
    "outdoor",
  );
});

test("uses a product's explicit catalogue route before conflicting prose", () => {
  const sourceUrl = "https://www.ditreitalia.com/en/products/armchairs/isla-2/";
  const description = "A natural complement to the sofa, the Isla armchair has soft forms.";

  assert.equal(categoryFromProductUrl(sourceUrl), "armchairs");
  assert.equal(
    categoryFromProductUrl(sourceUrl) ?? refineCategoryHint("sofas", "Isla", [description]),
    "armchairs",
  );
});

test("recognizes localized sofa routes and leaves mixed catalogue routes unclassified", () => {
  assert.equal(categoryFromProductUrl("https://example.com/en/products/sofas-en/daily/"), "sofas");
  assert.equal(categoryFromProductUrl("https://example.com/en/products/sofa-beds/isabel/"), "sofas");
  assert.equal(categoryFromProductUrl("https://example.com/en/products/outdoor-sofas/pacific/"), "outdoor");
  assert.equal(categoryFromProductUrl("https://example.com/en/products/outdoor-armchairs-and-sunbed/nathy/"), "outdoor");
  assert.equal(categoryFromProductUrl("https://example.com/en/products/tables-and-chairs/lucy/"), null);
});

test("recognizes common Italian furniture category labels", () => {
  assert.equal(guessCategorySlug("Divani"), "sofas");
  assert.equal(guessCategorySlug("Poltrone"), "armchairs");
  assert.equal(guessCategorySlug("Sedie"), "dining-chairs");
  assert.equal(guessCategorySlug("Tavoli"), "tables");
  assert.equal(guessCategorySlug("Accessori"), "accessories");
  assert.deepEqual(
    categoryFromCollectionPage({
      finalUrl: "https://example.com/it/prodotti/gruppi-notte/",
      html: "<h1>Gruppi Notte</h1>",
      title: "Gruppi Notte",
      metaDescription: null,
      jsonLd: [],
    }),
    { slug: "nightstands", name: "Nightstands" },
  );
  assert.equal(
    categoryFromCollectionPage({
      finalUrl: "https://example.com/it/prodotti/novita-it/",
      html: "<h1>Novità It</h1>",
      title: "Novità It",
      metaDescription: null,
      jsonLd: [],
    }),
    null,
  );
});

test("keeps broad and combined source categories available for product-level refinement", () => {
  for (const label of [
    "Seating",
    "Tables",
    "Sofas - Armchairs",
    "Beds - Nightstands",
    "Sideboards - TV Units",
    "Fixed",
    "Extendible",
    "Kitchen Sizes",
    "Bistrot",
    "With Armrests",
  ]) {
    assert.equal(isBroadProductCategoryLabel(label), true, label);
  }
  assert.equal(isBroadProductCategoryLabel("Sofas"), false);
  assert.equal(isBroadProductCategoryLabel("Armchairs"), false);

  assert.equal(
    categoryEvidenceMatches(
      "dining-chairs",
      "a design chair with a flexible backrest",
      "Agatha Flex is a design chair with a flexible backrest.",
    ),
    true,
  );
  assert.equal(
    categoryEvidenceMatches(
      "sofas",
      "a design chair with a flexible backrest",
      "Agatha Flex is a design chair with a flexible backrest.",
    ),
    false,
  );
  assert.equal(
    categoryEvidenceMatches("sofas", "a sectional sofa", "Agatha Flex is a design chair."),
    false,
  );
  assert.equal(
    categoryEvidenceMatches("sofas", "Sofas - Armchairs", "Sofas - Armchairs"),
    false,
  );
});

test("extracts distinct category evidence from combined labels but excludes comparative mentions", () => {
  assert.deepEqual(categoryHintsFromEvidence("Sofas - Armchairs"), [
    { slug: "sofas", name: "Sofas" },
    { slug: "armchairs", name: "Armchairs" },
  ]);
  assert.deepEqual(categoryHintsFromEvidence("a dining chair, unlike a sofa"), [
    { slug: "dining-chairs", name: "Dining Chairs" },
  ]);
});

test("accepts known product types but rejects attribute labels as subtype categories", () => {
  assert.deepEqual(categoryHintFromExplicitLabel("Sofas"), { slug: "sofas", name: "Sofas" });
  assert.deepEqual(categoryHintFromExplicitLabel("Armchairs"), { slug: "armchairs", name: "Armchairs" });
  assert.deepEqual(categoryHintFromExplicitLabel("Cushions"), { slug: "cushions", name: "Cushions" });
  assert.deepEqual(categoryHintFromExplicitLabel("Chairs"), { slug: "dining-chairs", name: "Dining Chairs" });
  assert.deepEqual(categoryHintFromExplicitLabel("Table lamps", "lighting"), {
    slug: "table-lamps",
    name: "Table Lamps",
  });
  for (const label of ["Fixed", "Extendible", "Bistrot", "With Armrests", "Kitchen Sizes"]) {
    assert.equal(categoryHintFromExplicitLabel(label), null, label);
  }
});

test("derives collection categories from structured breadcrumbs and page headings", () => {
  const signals = {
    finalUrl: "https://www.pianca.com/it/prodotti/madie/",
    html: "<html><head><title>Madie - Pianca</title></head><body><h1>Madie</h1></body></html>",
    title: "Madie - Pianca",
    metaDescription: "Madie e credenze di design",
    jsonLd: [{
      "@type": "BreadcrumbList",
      itemListElement: [
        { "@type": "ListItem", position: 1, name: "Home" },
        { "@type": "ListItem", position: 2, name: "Madie" },
      ],
    }],
  };
  assert.deepEqual(categoryFromCollectionPage(signals, "Discover"), {
    slug: "sideboards",
    name: "Sideboards",
  });
});

test("trusts a real category-menu label when the fetched category page is a bot or privacy shell", () => {
  assert.deepEqual(
    categoryFromCollectionPage(
      {
        finalUrl: "https://www.cattelanitalia.com/en/products?c=5",
        html: "<html><title>Privacy Policy</title><h1>Privacy Policy</h1></html>",
        title: "Privacy Policy",
        metaDescription: null,
        jsonLd: [],
      },
      "Seating",
    ),
    { slug: "seating", name: "Seating" },
  );
  assert.deepEqual(
    categoryFromCollectionPage(
      {
        finalUrl: "https://www.cattelanitalia.com/en/products?c=109",
        html: "<html><title>Privacy Policy</title><h1>Privacy Policy</h1></html>",
        title: "Privacy Policy",
        metaDescription: null,
        jsonLd: [],
      },
      "Sofas - Armchairs",
    ),
    { slug: "sofas-armchairs", name: "Sofas Armchairs" },
  );
});

test("does not treat the plural catalogues page label as a product category", () => {
  assert.equal(
    categoryFromCollectionPage({
      finalUrl: "https://example.com/en/catalogues",
      html: "<html><title>Catalogues</title><h1>Catalogues</h1></html>",
      title: "Catalogues",
      metaDescription: null,
      jsonLd: [],
    }),
    null,
  );
});

test("uses the collection page category over a broad product-page guess", () => {
  assert.deepEqual(
    resolveProductCategoryHint(
      "https://www.pianca.com/it/prodotti/madia-levante/",
      "storage",
      [{ slug: "sideboards", name: "Sideboards" }],
    ),
    { slug: "sideboards", name: "Sideboards" },
  );
  assert.deepEqual(
    resolveProductCategoryHint("https://www.pianca.com/it/prodotti/madia-levante/", "other"),
    { slug: "sideboards", name: "Sideboards" },
  );
});

test("uses a verified product-type category over its broad mixed collection label", () => {
  const url = "https://example.com/en/products/UUID?c=109";
  const mixedSourceCategory = [{ slug: "sofas-armchairs", name: "Sofas Armchairs" }];
  assert.deepEqual(
    resolveProductCategoryHint(url, "Armchairs", mixedSourceCategory, "Isla", false, true),
    { slug: "armchairs", name: "Armchairs" },
  );
  assert.deepEqual(
    resolveProductCategoryHint(url, "Armchairs", mixedSourceCategory, "Isla"),
    { slug: "sofas-armchairs", name: "Sofas Armchairs" },
  );
});

test("preserves explicit product route categories over collection context", () => {
  assert.deepEqual(
    resolveProductCategoryHint(
      "https://example.com/products/sofas/model/",
      "storage",
      [{ slug: "sideboards", name: "Sideboards" }],
    ),
    { slug: "sofas", name: "Sofas" },
  );
});

test("keeps unfamiliar category page labels as distinct reusable categories", () => {
  const hint = categoryFromCollectionPage({
    finalUrl: "https://example.com/collections/vetrine/",
    html: "<h1>Vetrine</h1>",
    title: "Vetrine - Example",
    metaDescription: null,
    jsonLd: [],
  });
  assert.deepEqual(hint, { slug: "vetrine", name: "Vetrine" });

  const parsed = parseProductCategoryHints({
    "https://example.com/product/one": [hint],
  });
  assert.deepEqual(
    mergeProductCategoryHints(parsed, { "https://example.com/product/one": [hint] }),
    { "https://example.com/product/one": [hint] },
  );
});

test("keeps sectional sofas separate from sofas in source labels and product routes", () => {
  const sectional = categoryFromCollectionPage({
    finalUrl: "https://example.com/collections/sectional-sofas/",
    html: "<h1>Sectional sofas</h1>",
    title: "Sectional sofas - Example",
    metaDescription: null,
    jsonLd: [],
  });
  const sofas = categoryFromCollectionPage({
    finalUrl: "https://example.com/collections/sofas/",
    html: "<h1>Sofas</h1>",
    title: "Sofas - Example",
    metaDescription: null,
    jsonLd: [],
  });

  assert.deepEqual(sectional, { slug: "sectional-sofas", name: "Sectional Sofas" });
  assert.deepEqual(sofas, { slug: "sofas", name: "Sofas" });
  assert.deepEqual(
    resolveProductCategoryHint("https://example.com/products/sectional-sofas/model/one", null),
    sectional,
  );
});

test("keeps a second brand's broad and qualified sofa categories distinct", () => {
  const sofas = categoryFromCollectionPage({
    finalUrl: "https://www.ditreitalia.com/it/prodotti/divani/",
    html: "<h1>Divani</h1>",
    title: "Divani - Ditre Italia",
    metaDescription: null,
    jsonLd: [],
  });

  const outdoorSofas = categoryFromCollectionPage({
    finalUrl: "https://www.ditreitalia.com/it/prodotti/divani-outdoor/",
    html: "<h1>Divani Outdoor</h1>",
    title: "Divani Outdoor - Ditre Italia",
    metaDescription: null,
    jsonLd: [],
  });

  assert.deepEqual(sofas, { slug: "sofas", name: "Sofas" });
  assert.deepEqual(outdoorSofas, { slug: "divani-outdoor", name: "Divani Outdoor" });
});

test("uses official product-page title categories instead of weak description mentions", () => {
  const signals = {
    finalUrl: "https://www.cattelanitalia.com/it/products/C00C97A1-FD7B-48FA-928B-3DE12E0AB6B7?c=25",
    html: "<html><head><title>falco | tavolini | Cattelan Italia</title></head><body></body></html>",
    title: "falco | tavolini | Cattelan Italia",
    jsonLd: [],
  };
  assert.deepEqual(categoryFromProductPage(signals, "falco"), {
    slug: "coffee-tables",
    name: "Coffee Tables",
  });

  test("preserves source category labels in explicit product-category-site titles", () => {
    const signals = {
      finalUrl: "https://www.cattelanitalia.com/it/products/346B8517-6BF9-4BA0-80F5-52036230D366?c=5",
      html: "<html><head><title>agatha flex | sedute | Cattelan Italia</title></head><body></body></html>",
      title: "agatha flex | sedute | Cattelan Italia",
      jsonLd: [],
    };
    assert.deepEqual(categoryFromProductPage(signals, "agatha flex"), {
      slug: "sedute",
      name: "Sedute",
    });
  });
  assert.deepEqual(
    resolveProductCategoryHint(
      signals.finalUrl,
      "Coffee Tables",
      [{ slug: "sofas", name: "Sofas" }],
      "falco",
      true,
    ),
    { slug: "coffee-tables", name: "Coffee Tables" },
  );
});

test("does not choose an arbitrary category when a product has conflicting collection contexts", () => {
  assert.equal(
    resolveProductCategoryHint("https://example.com/products/model-1", null, [
      { slug: "sofas", name: "Sofas" },
      { slug: "sectional-sofas", name: "Sectional Sofas" },
    ]),
    null,
  );
});

test("retains all distinct source categories from an 18-category catalogue", () => {
  const sourceCategories = [
    "Sofas", "Sectional sofas", "Armchairs", "Beds", "Dining chairs", "Tables",
    "Dining tables", "Lighting", "Accessories", "Rugs", "Outdoor", "Sideboards",
    "Bookcases", "Storage", "Poufs", "Nightstands", "Wall panels", "Benches",
  ];
  const parsed = parseProductCategoryHints({
    "https://example.com/product/one": sourceCategories,
  });

  assert.equal(parsed["https://example.com/product/one"].length, 18);
  assert.deepEqual(
    parsed["https://example.com/product/one"].slice(0, 2),
    [
      { slug: "sofas", name: "Sofas" },
      { slug: "sectional-sofas", name: "Sectional Sofas" },
    ],
  );
});

test("rejects news-year and language-selector labels as categories", () => {
  for (const label of ["News2024", "News 2024", "Select Your Language"]) {
    assert.equal(
      categoryFromCollectionPage({
        finalUrl: `https://example.com/collections/${label.replace(/\s+/g, "").toLowerCase()}/`,
        html: `<h1>${label}</h1><h2>News 2024 collection</h2>`,
        title: `${label} - Example`,
        metaDescription: null,
        jsonLd: [],
      }),
      null,
    );
    assert.equal(canonicalProductCategoryLabel(label), null);
  }
});

test("canonicalizes category aliases and rejects arbitrary extracted categories", () => {
  assert.equal(canonicalProductCategoryLabel("coffee-tables"), "Coffee Tables");
  assert.equal(canonicalProductCategoryLabel("dining-chairs"), "Dining Chairs");
  assert.equal(canonicalProductCategoryLabel("Other"), null);
  assert.deepEqual(
    resolveProductCategoryHint("https://example.com/prodotti/cassia-sedia-moderna/", "Select Your Language"),
    { slug: "dining-chairs", name: "Dining Chairs" },
  );
  assert.equal(
    resolveProductCategoryHint("https://example.com/product/unknown/", "News2024"),
    null,
  );
});

test("category-page context wins over product-derived fallback categories", () => {
  assert.deepEqual(
    resolveProductCategoryHint(
      "https://example.com/en/products/armchair-dora/",
      "Armchairs",
      [{ slug: "outdoor", name: "Outdoor" }],
      "Armchair Dora",
    ),
    { slug: "outdoor", name: "Outdoor" },
  );
  assert.deepEqual(
    resolveProductCategoryHint(
      "https://example.com/en/products/console-dora/",
      "Consoles",
      [],
      "Console Dora",
    ),
    { slug: "tables", name: "Tables" },
  );
});

test("classifies the product being described, not a comparative chair type", () => {
  const description =
    "Like the armchair, the chair combines comfort and aesthetics, ergonomics and versatility.";
  const tablesAndChairsUrl = "https://www.ditreitalia.com/en/products/tables-and-chairs/st-tropez/";

  assert.equal(guessCategorySlug(description), "dining-chairs");
  assert.equal(refineCategoryHint("armchairs", "St. Tropez", [description, tablesAndChairsUrl]), "dining-chairs");
  assert.equal(
    refineCategoryHint("armchairs", "Billie", [
      "Designing an armchair with an enveloping backrest.",
      "https://www.ditreitalia.com/en/products/tables-and-chairs/billie/",
    ]),
    "other",
  );
  assert.equal(
    refineCategoryHint("armchairs", "Viga", [
      "The chair combines a cantilever form with an enveloping tub armchair.",
      "https://www.ditreitalia.com/en/products/tables-and-chairs/viga/",
    ]),
    "other",
  );
});

test("one category list is saved, whatever the site calls it", () => {
  assert.equal(savedCategory({ slug: "accessori", name: "Accessori" }, "Vaso").name, "Accessories");
  assert.equal(savedCategory({ slug: "dining-chairs", name: "dining-chairs" }, "Eva").name, "Dining Chairs");
  assert.equal(savedCategory({ slug: "atelier-pa", name: "Atelier Pa" }, "Thing 12").name, "Other");
  assert.equal(savedCategory({ slug: "coffee-tables", name: "Coffee Tables" }, "Glow Coffee Table Floor Lamp").name, "Lighting");
  assert.equal(savedCategory(null, "Thing 12"), null);
});
