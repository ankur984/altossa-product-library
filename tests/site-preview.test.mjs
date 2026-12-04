import assert from "node:assert/strict";
import test from "node:test";
import { prefersOwnImage, screenshotUrl } from "../lib/sitePreview.ts";

test("only public web addresses are previewed", () => {
  assert.match(screenshotUrl("https://www.monde-singulier.com/collections/all"), /^https:\/\/s0\.wp\.com\/mshots\/v1\/https%3A%2F%2Fwww\.monde-singulier\.com%2Fcollections%2Fall\?w=800&h=500$/);
  assert.match(screenshotUrl("https://pianca.com/", 2), /&retry=2$/);
  for (const url of [null, "", "not a link", "ftp://x.com/a", "http://localhost:3000/", "http://192.168.1.4/", "https://user:pw@x.com/"]) {
    assert.equal(screenshotUrl(url), null, String(url));
  }
});

test("social links keep their own picture", () => {
  assert.equal(prefersOwnImage("https://www.instagram.com/p/abc/"), true);
  assert.equal(prefersOwnImage("https://in.pinterest.com/pin/1/"), true);
  assert.equal(prefersOwnImage("https://pin.it/abc"), true);
  assert.equal(prefersOwnImage("https://collectible.design/"), false);
});
