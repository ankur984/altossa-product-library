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
  extractBatchEntityListingLinks,
  extractBatchEntityProfileLinks,
  extractBatchGalleryWorkLinks,
  isBatchEntityListingPageUrl,
  nextBatchListingPageUrl,
} = require("../lib/bulk/batchIntakeEntityDiscovery.ts");

test("follows explicit and sequential listing pagination on the same host", () => {
  const firstPage = "https://example.test/repertoire-des-ateliers/?page=1";
  assert.equal(nextBatchListingPageUrl([
    { href: "?page=3", text: "3" },
    { href: "?page=2", text: "Suivant" },
  ], firstPage), "https://example.test/repertoire-des-ateliers/?page=2");
  assert.equal(nextBatchListingPageUrl([
    { href: "/repertoire-des-ateliers/page/2/", text: "2" },
    { href: "https://other.test/page/2", text: "Next" },
  ], "https://example.test/repertoire-des-ateliers/"), "https://example.test/repertoire-des-ateliers/page/2/");
  assert.equal(nextBatchListingPageUrl([{ href: "?page=1", text: "1" }], firstPage), null);
});

test("discovers and deduplicates multilingual entity profile links without leaving the source host", () => {
  const profiles = extractBatchEntityProfileLinks([
    [
      { href: "/repertoire-des-ateliers/camille-dupont#profile", text: "Voir la fiche" },
      { href: "/en/artisans/lea-martin", text: "Lea Martin" },
      { href: "/en/artisans/lea-martin", text: "Artisan profile" },
      { href: "/artists/jane-doe", text: "Artist profile" },
      { href: "https://external.test/artisans/example", text: "Artisan profile" },
      { href: "/news/artisan-workshop-event", text: "Read news" },
    ],
  ], "https://example.test/repertoire-des-ateliers/");

  assert.deepEqual(profiles, [
    { url: "https://example.test/repertoire-des-ateliers/camille-dupont", text: "Voir la fiche" },
    { url: "https://example.test/en/artisans/lea-martin", text: "Lea Martin" },
    { url: "https://example.test/artists/jane-doe", text: "Artist profile" },
  ]);

  assert.deepEqual(extractBatchEntityProfileLinks([
    [
      { href: "https://maker.example/", text: "Jane Doe", isNavigation: false },
      { href: "https://instagram.com/jane", text: "Jane Doe", isNavigation: false },
      { href: "https://other.example/profile", text: "Jane Doe", isNavigation: true },
    ],
  ], "https://example.test/members/", 60, { allowExternal: true }), [
    { url: "https://maker.example/", text: "Jane Doe" },
  ]);
});

test("follows relevant directory and gallery listing routes without duplicating filtered variants", () => {
  const memberLists = extractBatchEntityListingLinks([
    { href: "/unsere-mitglieder#einzelmitglieder", text: "Unsere Mitglieder" },
    { href: "/mitglieder?handwerk=all&gewerk=&plz=", text: "Alle Mitglieder" },
    { href: "/mitglieder?handwerk=A&gewerk=&plz=", text: "A" },
    { href: "/about", text: "About" },
    { href: "https://external.test/members", text: "Members" },
  ], "https://example.test/", "association");

  assert.deepEqual(memberLists, [
    { url: "https://example.test/unsere-mitglieder", text: "Unsere Mitglieder" },
    { url: "https://example.test/mitglieder", text: "Alle Mitglieder" },
  ]);
  assert.equal(isBatchEntityListingPageUrl("https://example.test/mitglieder/", "association"), true);
  assert.deepEqual(extractBatchEntityListingLinks([
    { href: "/mitglieder/other-list/", text: "Other list" },
  ], "https://example.test/mitglieder/", "association"), []);

  assert.deepEqual(extractBatchEntityListingLinks([
    { href: "/en/artists/", text: "Artists" },
    { href: "/en/artworks/", text: "Artworks" },
    { href: "/en/oeuvre/example/", text: "Featured work" },
  ], "https://gallery.test/en/", "gallery_curator"), [
    { url: "https://gallery.test/en/artists/", text: "Artists" },
    { url: "https://gallery.test/en/artworks/", text: "Artworks" },
  ]);
  assert.equal(isBatchEntityListingPageUrl("https://gallery.test/en/artworks/consoles/", "gallery_curator"), true);
  assert.equal(isBatchEntityListingPageUrl("https://gallery.test/en/artworks/shelvings/", "gallery_curator"), true);
  assert.equal(isBatchEntityListingPageUrl("https://gallery.test/en/artworks/decorative-objects/", "gallery_curator"), true);
  assert.equal(isBatchEntityListingPageUrl("https://gallery.test/en/oeuvre/consoles/", "gallery_curator"), false);
});

test("discovers individual gallery works from homepage and artwork listing links", () => {
  const works = extractBatchGalleryWorkLinks([
    [
      { href: "/en/oeuvre/fragment-dune-ile-3/", text: "Fragment d'une île #3" },
      { href: "/en/artworks/", text: "All artworks" },
      { href: "/en/artworks/mirrors/", text: "Mirrors" },
    ],
    [
      { href: "/en/oeuvre/fragment-dune-ile-3/#details", text: "View work" },
      { href: "/en/artworks/another-work/", text: "Another work" },
      { href: "https://artist.example/works/study/", text: "Artist portfolio" },
    ],
  ], "https://gallery.example/en/");

  assert.deepEqual(works, [
    { url: "https://gallery.example/en/oeuvre/fragment-dune-ile-3/", text: "Fragment d'une île #3" },
    { url: "https://gallery.example/en/artworks/another-work/", text: "Another work" },
  ]);
});
