import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import path from "node:path";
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
  classifyBatchIntakeSource,
  classifyBatchIntakeSourceType,
} = require("../lib/bulk/batchIntakeSourceClassifier.ts");

test("classifies all standalone source types", () => {
  const cases = [
    [{ finalUrl: "https://example.test/", title: "Manufacturer & Furniture Brand", jsonLdTypes: ["Organization"] }, "manufacturer_brand"],
    [{ finalUrl: "https://example.test/designers/jane/", title: "Jane Doe - designer", jsonLdTypes: ["Person"] }, "designer"],
    [{ finalUrl: "https://example.test/artists/jane/", mainText: "Artist and sculptor biography" }, "artist_artisan"],
    [{ finalUrl: "https://example.test/ateliers/jane/", text: "Our workshop and craft studio" }, "workshop"],
    [{ finalUrl: "https://example.test/association/", text: "Professional association and federation members" }, "association"],
    [{ finalUrl: "https://example.test/directory/", text: "Member directory", internalLinkCount: 30, links: [{ text: "Member" }] }, "directory"],
    [{ finalUrl: "https://example.test/gallery/", title: "Art gallery and exhibition programme", jsonLdTypes: ["Gallery"] }, "gallery_curator"],
    [{ finalUrl: "https://example.test/marketplace/", metaDescription: "Marketplace with sellers and buy and sell" }, "marketplace"],
    [{ finalUrl: "https://example.test/products/striped-chair/", jsonLdTypes: ["Product"], title: "Striped chair", text: "Add to cart. In stock. Price" }, "individual_product_work"],
    [{ finalUrl: "https://example.test/oeuvre/fragment-dune-ile-3/", jsonLdTypes: ["VisualArtwork"], title: "Fragment d'une île #3" }, "individual_product_work"],
    [{ finalUrl: "https://example.test/collections/seating/", jsonLdTypes: ["CollectionPage"], text: "Browse the seating collection" }, "category_collection"],
  ];

  for (const [evidence, expected] of cases) {
    const result = classifyBatchIntakeSource(evidence);
    assert.equal(result.type, expected);
    assert.equal(result.needsReview, false);
    assert.equal(typeof result.selectedPipeline, "string");
  }
  assert.equal(classifyBatchIntakeSourceType({}).type, "unknown");
});

test("uses English, French, and German cues", () => {
  assert.equal(classifyBatchIntakeSource({ url: "https://example.test/", text: "Annuaire des membres et réseau" }).type, "directory");
  assert.equal(classifyBatchIntakeSource({ url: "https://example.test/", text: "Mitgliederverzeichnis des Verbands" }).type, "directory");
  assert.equal(classifyBatchIntakeSource({ url: "https://example.test/", text: "Le fabricant présente sa marque" }).type, "manufacturer_brand");
  assert.equal(classifyBatchIntakeSource({ url: "https://example.test/", text: "Der Hersteller präsentiert seine Marke" }).type, "manufacturer_brand");
  assert.equal(classifyBatchIntakeSource({ url: "https://example.test/", text: "Entworfen von einem Designer" }).type, "designer");
});

test("classifies craft movements, professional associations, and curated galleries", () => {
  const homoFaber = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Artisans and the Guide",
    mainText: "A global movement celebrating craft and artisans. Browse the Guide to discover artisan profiles.",
    internalLinkLabels: ["Guide", "Artisans", "Artisan profiles", "Discover craft"],
    internalLinkCount: 40,
  });
  assert.equal(homoFaber.type, "directory");
  assert.equal(homoFaber.needsReview, false);

  const frenchAssociation = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Professional association of craft workshops",
    text: "A professional association representing ateliers and artisans. Member directory, craft trades and federation network; 281 trades.",
    internalLinkLabels: ["Association", "Ateliers", "Artisans", "Member directory"],
  });
  assert.equal(frenchAssociation.type, "association");
  assert.equal(frenchAssociation.needsReview, false);

  const germanAssociation = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Bundesverband für Kunsthandwerk",
    text: "The national trade association is a member organization and network for craft professionals, workshops and member associations.",
    internalLinkLabels: ["Mitglieder", "Netzwerk", "Verbandsorganisation"],
  });
  assert.equal(germanAssociation.type, "association");
  assert.equal(germanAssociation.needsReview, false);

  const curatedGallery = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    metaDescription: "A curated gallery presenting art and craft by artists and designers.",
    text: "Discover unique works and limited series. Commissioned works are presented through exhibitions and studio appointments.",
  });
  assert.equal(curatedGallery.type, "gallery_curator");
  assert.equal(curatedGallery.needsReview, false);
});

test("classifies paginated artisan listings and repertoire pages", () => {
  const artisansListing = classifyBatchIntakeSource({
    finalUrl: "https://example.test/en/artisans",
    title: "Artisans",
    text: "Discover 5725 artisans. Browse artisan profile cards, filtering and pagination.",
    internalLinkLabels: ["Artisan profile", "Next page", "Design", "Ceramics"],
    internalLinkCount: 5725,
  });
  assert.equal(artisansListing.type, "directory");
  assert.equal(artisansListing.needsReview, false);

  const repertoire = classifyBatchIntakeSource({
    finalUrl: "https://example.test/repertoire-des-ateliers/",
    title: "Répertoire des Ateliers",
    text: "Search and filter the repertoire of workshops and artisans. 1655 listings.",
    internalLinkLabels: ["Atelier listing", "Search", "Filter", "Artisan"],
    internalLinkCount: 1655,
  });
  assert.equal(repertoire.type, "directory");
  assert.equal(repertoire.needsReview, false);
});

test("classifies individual artist and workshop profiles ahead of directory or gallery site chrome", () => {
  const atelierProfile = classifyBatchIntakeSource(
    "https://ateliers.example/repertoire-des-ateliers/camille-danjou/",
    {
      title: "Camille Danjou - céramiste",
      mainText: "Atelier de céramique, artisan d'art. Découvrez ses créations et son savoir-faire.",
      metaDescription: "Répertoire des ateliers et métiers d'art.",
    },
  );
  assert.equal(atelierProfile.type, "workshop");

  const artistProfile = classifyBatchIntakeSource(
    "https://gallery.example/en/artiste/helena-guy-lhomme/",
    {
      title: "Helena Guy-Lhomme",
      mainText: "Artist represented by the gallery. Discover unique works, limited editions and exhibitions.",
    },
  );
  assert.equal(artistProfile.type, "artist_artisan");
  assert.equal(artistProfile.selectedPipeline, "artisan_profile");
});

test("association and gallery mission cues outrank listing and broad craft cues", () => {
  const associationMission = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Professional craft association",
    text: "Our mission is to represent and defend craftspeople and ateliers. Discover members and the craft directory.",
    internalLinkLabels: ["Ateliers", "Directory", "Members", "Professional network"],
  });
  assert.equal(associationMission.type, "association");

  const memberNetwork = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Craft federation and member network",
    text: "A professional member organization for craftspeople, workshops and member associations.",
  });
  assert.equal(memberNetwork.type, "association");

  const curatedGallery = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Curated art and craft gallery",
    text: "The gallery presents a curated selection of unique works, limited editions, and commissioned works by artists and designers.",
  });
  assert.equal(curatedGallery.type, "gallery_curator");
  assert.equal(curatedGallery.needsReview, false);
});

test("classifies French craft unions and curated works from multilingual mission language", () => {
  const frenchCraftOrganization = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Ateliers d'Art de France",
    mainText: "Le syndicat apporte son soutien aux professionnels des métiers d'art. Répertoire des associations métiers d'art adhérentes.",
    internalLinkLabels: ["Répertoire des ateliers", "Associations adhérentes", "Annonces professionnelles"],
  });
  assert.equal(frenchCraftOrganization.type, "association");

  const associationMemberDirectory = classifyBatchIntakeSource({
    finalUrl: "https://example.test/repertoire-des-ateliers/",
    title: "Répertoire des Ateliers",
    text: "Directory of affiliated professional workshops and artisans from the association.",
    internalLinkLabels: ["Atelier profile", "Next page", "Association"],
    internalLinkCount: 1655,
  });
  assert.equal(associationMemberDirectory.type, "directory");

  const germanCraftAssociation = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Bundesverband Kunsthandwerk",
    text: "Nationaler Verband und Netzwerk für Kunsthandwerker, Galerien und Aussteller.",
    internalLinkLabels: ["Mitglieder", "Netzwerk"],
  });
  assert.equal(germanCraftAssociation.type, "association");

  const curatedFrenchWorks = classifyBatchIntakeSource({
    finalUrl: "https://example.test/",
    title: "Art et artisanat contemporain",
    text: "Nous présentons des créations d'exception, des pièces uniques, des séries limitées et des œuvres sur commande.",
  });
  assert.equal(curatedFrenchWorks.type, "gallery_curator");

  const individualWork = classifyBatchIntakeSource({
    finalUrl: "https://example.test/oeuvre/fragment-dune-ile-3/",
    title: "Fragment d'une île #3",
    text: "Une pièce unique, série limitée, œuvre sur commande présentée par une galerie.",
  });
  assert.equal(individualWork.type, "individual_product_work");
});

test("classifies English gallery homepages from paired artist and artwork indexes", () => {
  const result = classifyBatchIntakeSource({
    finalUrl: "https://gallery.example/en/",
    title: "An exceptional house",
    mainText: "At the crossroads of fine craftsmanship and contemporary design, we present unique pieces, limited editions and bespoke works.",
    links: [
      { href: "https://gallery.example/en/artists/", text: "Artists" },
      { href: "https://gallery.example/en/artworks/", text: "Artworks" },
    ],
  });
  assert.equal(result.type, "gallery_curator");
  assert.equal(result.selectedPipeline, "gallery_discovery");
});

test("returns review for missing, malformed, and ambiguous evidence", () => {
  for (const evidence of [null, {}, { url: 42, title: null, jsonLdTypes: "Product", links: "bad" }]) {
    const result = classifyBatchIntakeSource(evidence);
    assert.equal(result.type, "unknown");
    assert.equal(result.needsReview, true);
    assert.equal(result.selectedPipeline, "review");
  }

  const ambiguous = classifyBatchIntakeSource({
    title: "Gallery marketplace",
    text: "Association members exhibition",
  });
  assert.equal(ambiguous.type, "unknown");
  assert.equal(ambiguous.needsReview, true);
  assert.ok(ambiguous.confidence >= 0 && ambiguous.confidence <= 1);
});
