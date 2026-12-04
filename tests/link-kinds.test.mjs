import assert from "node:assert/strict";
import test from "node:test";
import { alternateHost, destinationsFor, lostItsPath } from "../lib/linkKinds.ts";
import { extractAllUrls } from "../lib/bulk/urlExtract.ts";

test("links typed without https are recognised", () => {
  assert.deepEqual(extractAllUrls("homofaber.com/en/objects"), ["https://homofaber.com/en/objects"]);
  assert.deepEqual(extractAllUrls("  pianca.com "), ["https://pianca.com"]);
  assert.deepEqual(extractAllUrls("see www.pianca.com, and https://a.example/x."), ["https://www.pianca.com", "https://a.example/x"]);
  for (const text of ["find sofas and/or chairs", "mail me at a@studio.com/x", "budget is 1.5/2 lakh", "I like pianca.com a lot"]) {
    assert.deepEqual(extractAllUrls(text), [], text);
  }
});

test("a redirect that drops the page is noticed", () => {
  assert.equal(lostItsPath("https://homofaber.com/en/objects", "https://www.homofaber.com/"), true);
  assert.equal(lostItsPath("https://homofaber.com/en/objects", "https://www.homofaber.com/en"), true);
  assert.equal(lostItsPath("https://homofaber.com/en", "https://www.homofaber.com/"), false);
  assert.equal(lostItsPath("https://a.example/products/chair", "https://a.example/en/products/chair"), false);
  assert.equal(alternateHost("https://homofaber.com/en/objects"), "https://www.homofaber.com/en/objects");
  assert.equal(alternateHost("https://www.a.example/x"), "https://a.example/x");
});

test("each page type offers sensible destinations", () => {
  assert.deepEqual(destinationsFor("object_gallery"), ["inspiration", "manufacturers"]);
  assert.equal(destinationsFor("maker_directory")[0], "manufacturers");
  assert.equal(destinationsFor("brand_site")[0], "catalogue");
  assert.equal(destinationsFor("brand_site", false).includes("catalogue"), false);
});
