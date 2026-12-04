import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "jszip";
import { generatePresentation } from "../lib/presentations/generatePresentation.ts";

test("includes saved product notes on their corresponding PPT slide and omits empty notes", async () => {
  const { bytes } = await generatePresentation([
    {
      id: "product-with-note",
      name: "E3 Sofa",
      brand_name: "E3",
      category_name: "Sofas",
      source_url: "https://example.com/e3-sofa",
      notes: "Use this sofa for the main living area.",
      imageUrls: [],
    },
    {
      id: "product-without-note",
      name: "Oak Chair",
      brand_name: "Example",
      category_name: "Chairs",
      source_url: null,
      notes: "",
      imageUrls: [],
    },
  ]);
  const archive = await JSZip.loadAsync(bytes);
  const firstSlide = await archive.file("ppt/slides/slide1.xml")?.async("string");
  const secondSlide = await archive.file("ppt/slides/slide2.xml")?.async("string");

  assert.ok(firstSlide);
  assert.ok(secondSlide);
  assert.match(firstSlide, /CLIENT NOTE/);
  assert.match(firstSlide, /Use this sofa for the main living area\./);
  assert.match(firstSlide, /F3EEE4/);
  assert.match(firstSlide, /B08D57/);
  assert.doesNotMatch(secondSlide, /CLIENT NOTE/);
});
