import assert from "node:assert/strict";
import test from "node:test";
import { categoryHintsFromEvidence, guessCategorySlug } from "../lib/productCategory.ts";
import { listingCommand, parseListingCommand } from "../lib/listingRequest.ts";

test("a table lamp is lighting, a lamp table is a table", () => {
  for (const name of ["Mid-Century Green Crystal Table Lamp", "Arc floor lamp", "desk light", "Lampada da tavolo", "table-lamp"]) {
    assert.equal(guessCategorySlug(name), "lighting", name);
  }
  assert.equal(guessCategorySlug("Oak lamp table"), "tables");
  assert.equal(guessCategorySlug("Walnut dining table"), "dining-tables");
  assert.deepEqual(categoryHintsFromEvidence("Table lamps").map((hint) => hint.slug), ["lighting"]);
});

test("the show-products command round-trips", () => {
  const url = "https://shop.example/collection/";
  assert.deepEqual(parseListingCommand(listingCommand(url)), { url, from: 1, brand: null });
  assert.deepEqual(parseListingCommand(listingCommand(url, { from: 6, brand: "Maison A for B" })), { url, from: 6, brand: "Maison A for B" });
  assert.equal(parseListingCommand("show me chairs from pianca"), null);
});
