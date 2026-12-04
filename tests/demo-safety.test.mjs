import assert from "node:assert/strict";
import test from "node:test";
import { assertPublicUrl, guardedFetch, isPrivateAddress } from "../lib/netGuard.ts";
import { createRateLimiter, demoBlockReason, isRateLimited } from "../lib/demoGuard.ts";
import { createToken, readToken, PROPOSAL_TTL_MS } from "../lib/approvalToken.ts";
import { reviewFlags } from "../lib/reviewFlags.ts";

test("private and internal addresses are refused", async () => {
  for (const url of [
    "http://localhost:3000", "http://127.0.0.1", "http://10.1.2.3", "http://192.168.0.1", "http://172.20.0.1",
    "http://169.254.169.254/latest/meta-data", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://0.0.0.0",
    "http://2130706433/", "file:///etc/passwd", "ftp://example.com", "http://user:pass@example.com", "not a url",
  ]) await assert.rejects(assertPublicUrl(url), /Blocked URL/, url);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  await assertPublicUrl("https://8.8.8.8/");
});

test("a redirect into a private address is refused", async (t) => {
  t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1/" } }));
  await assert.rejects(guardedFetch("https://8.8.8.8/"), /Blocked URL/);
});

test("public demo blocks destructive and costly actions only", () => {
  for (const [method, path] of [
    ["DELETE", "/api/products/1"], ["DELETE", "/api/projects/1"], ["DELETE", "/api/library"],
    ["PATCH", "/api/projects/1"], ["POST", "/api/brand-catalogue"], ["POST", "/api/batch-intake"],
    ["POST", "/api/products/recover-images"],
  ]) assert.ok(demoBlockReason(method, path), `${method} ${path}`);
  for (const [method, path] of [
    ["GET", "/api/products"], ["GET", "/api/batch-intake/worker"], ["POST", "/api/chat"], ["POST", "/api/proposals"],
    ["DELETE", "/api/projects/1/presentation"], ["PATCH", "/api/conversations/1"],
  ]) assert.equal(demoBlockReason(method, path), null, `${method} ${path}`);
  assert.equal(isRateLimited("POST", "/api/chat"), true);
  assert.equal(isRateLimited("GET", "/api/chat"), false);
});

test("rate limit resets after the window", () => {
  const allow = createRateLimiter(2, 1000);
  assert.deepEqual([allow("a", 0), allow("a", 1), allow("a", 2), allow("b", 2), allow("a", 1500)], [true, true, false, true, true]);
});

test("approval tokens cannot be altered, forged or reused after expiry", () => {
  const token = createToken({ url: "https://example.com/p" }, "secret", 0);
  assert.deepEqual(readToken(token, "secret", 1), { url: "https://example.com/p" });
  assert.equal(readToken(token, "other", 1), null);
  assert.equal(readToken(`x${token}`, "secret", 1), null);
  assert.equal(readToken("junk", "secret", 1), null);
  assert.equal(readToken(token, "secret", PROPOSAL_TTL_MS + 1), null);
});

test("reviewer is told what is missing or unsure", () => {
  const complete = {
    brandName: "B", description: "d", materials: "m", dimensions: "1", priceText: "1",
    imageUrls: ["u"], imagesLowConfidence: false, categoryHint: "sofas", categoryHintSource: "source",
  };
  assert.deepEqual(reviewFlags(complete), []);
  assert.equal(reviewFlags({ ...complete, brandName: null, imageUrls: [], categoryHint: "other" }).length, 3);
});

test("follows a redirect even when cancelling its body never settles", async () => {
  const original = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    if (seen.length > 1) return new Response("ok");
    const body = new ReadableStream({ cancel: () => new Promise(() => {}) });
    return new Response(body, { status: 301, headers: { location: "/en/" } });
  };
  try {
    const response = await Promise.race([
      guardedFetch("https://93.184.216.34/"),
      new Promise((_, reject) => setTimeout(() => reject(new Error("redirect hung")), 2000).unref()),
    ]);
    assert.equal(await response.text(), "ok");
    assert.deepEqual(seen, ["https://93.184.216.34/", "https://93.184.216.34/en/"]);
  } finally {
    globalThis.fetch = original;
  }
});
