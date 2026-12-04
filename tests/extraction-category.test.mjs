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
let modelResult;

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

Module._load = function (request, parent, isMain) {
  if (request === "ai") {
    return {
      generateObject: async ({ prompt }) => {
        assert.match(prompt, /individual product type/);
        return { object: modelResult };
      },
    };
  }
  if (request === "@/lib/groq/client") {
    return { withGroqRetry: async (run) => run({}) };
  }
  if (request === "@/lib/tavily") {
    return { tavilyExtract: async () => [] };
  }
  return originalLoad.call(this, request, parent, isMain);
};

const { extractProductFromUrl } = require("../lib/extraction.ts");
const signals = {
  html: `<html><head><title>Agatha Flex | Seating | Cattelan Italia</title></head>
    <body><h1>Agatha Flex</h1><p>Agatha Flex is a design chair with a flexible backrest.</p></body></html>`,
  finalUrl: "https://www.cattelanitalia.com/en/products/346B8517-6BF9-4BA0-80F5-52036230D366?c=5",
  title: "Agatha Flex | Seating | Cattelan Italia",
  metaDescription: "Agatha Flex is a design chair with a flexible backrest.",
  canonicalUrl: null,
  alternateUrls: [],
  ogImages: ["https://download.cattelanitalia.com/multimedia/hd/agatha-flex.jpg"],
  galleryImages: [],
  jsonLd: [],
  jsonLdTypes: [],
  links: [],
  textSnippet: "Agatha Flex is a design chair with a flexible backrest.",
  mainTextSnippet: "Agatha Flex is a design chair with a flexible backrest.",
  byline: { brandName: "Cattelan Italia", designerName: null },
};

test("refines a broad source category only when page evidence verifies product type", async () => {
  modelResult = {
    name: "Agatha Flex",
    brandName: "Cattelan Italia",
    designerName: null,
    categoryHint: "dining-chairs",
    categoryEvidence: "Agatha Flex is a design chair with a flexible backrest.",
    description: "A chair with a flexible backrest.",
    materials: null,
    dimensions: null,
    priceText: null,
  };
  const extracted = await extractProductFromUrl(signals.finalUrl, signals);

  assert.equal(extracted.categoryHint, "dining-chairs");
  assert.equal(extracted.categoryHintSource, "model_verified");
  assert.equal(extracted.sourceCategoryHint, "Seating");
  assert.equal(extracted.categoryEvidence, modelResult.categoryEvidence);
  assert.equal(extracted.imageUrls[0], signals.ogImages[0]);
});

test("retains the broad source category when the model's type evidence conflicts", async () => {
  modelResult = {
    name: "Agatha Flex",
    brandName: "Cattelan Italia",
    designerName: null,
    categoryHint: "sofas",
    categoryEvidence: "Agatha Flex is a design chair with a flexible backrest.",
    description: "A chair with a flexible backrest.",
    materials: null,
    dimensions: null,
    priceText: null,
  };
  const extracted = await extractProductFromUrl(signals.finalUrl, signals);

  assert.equal(extracted.categoryHint, "Seating");
  assert.equal(extracted.categoryHintSource, "source");
  assert.equal(extracted.sourceCategoryHint, "Seating");
  assert.equal(extracted.categoryEvidence, null);
});

test("does not accept an ambiguous navigation category as product-type evidence", async () => {
  modelResult = {
    name: "Agatha Flex",
    brandName: "Cattelan Italia",
    designerName: null,
    categoryHint: "sofas",
    categoryEvidence: "Sofas - Armchairs",
    description: "A chair with a flexible backrest.",
    materials: null,
    dimensions: null,
    priceText: null,
  };
  const extracted = await extractProductFromUrl(signals.finalUrl, {
    ...signals,
    textSnippet: "Sofas - Armchairs Agatha Flex is a design chair with a flexible backrest.",
    mainTextSnippet: "Agatha Flex is a design chair with a flexible backrest.",
  });

  assert.equal(extracted.categoryHint, "Seating");
  assert.equal(extracted.categoryHintSource, "source");
  assert.equal(extracted.categoryEvidence, null);
});

test.after(() => {
  Module._load = originalLoad;
  Module._resolveFilename = originalResolveFilename;
});
