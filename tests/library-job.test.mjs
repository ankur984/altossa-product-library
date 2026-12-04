import assert from "node:assert/strict";
import test from "node:test";
import { afterBatch, isJobActive, JOB_STALE_MS } from "../lib/libraryJob.ts";

test("an import keeps going until every page is read", () => {
  assert.deepEqual(afterBatch({ action: "process" }, { nextIndex: 12, discovered: 30, discoveryTruncated: false, failed: 0 }), { action: "process" });
  assert.deepEqual(afterBatch({ action: "process" }, { nextIndex: 30, discovered: 30, discoveryTruncated: true, failed: 0 }), { action: "discover_more" });
  assert.equal(afterBatch({ action: "process" }, { nextIndex: 30, discovered: 30, discoveryTruncated: false, failed: 0 }), null);
  assert.equal(afterBatch({ action: "process" }, { nextIndex: 5000, discovered: 5000, discoveryTruncated: true, failed: 0 }), null);
});

test("retrying goes through the failed pages once", () => {
  const run = { nextIndex: 30, discovered: 30, discoveryTruncated: true, failed: 0 };
  assert.deepEqual(afterBatch({ action: "retry_failed", retryBatches: 2 }, run), { action: "retry_failed", retryBatches: 1, retried: true });
  assert.equal(afterBatch({ action: "retry_failed", retryBatches: 1 }, run), null);
});

test("a silent job no longer counts as running", () => {
  const now = Date.now(), at = (age) => new Date(now - age).toISOString();
  assert.equal(isJobActive({ control_state: "running", updated_at: at(1_000) }, now), true);
  assert.equal(isJobActive({ control_state: "stop_requested", updated_at: at(1_000) }, now), true);
  assert.equal(isJobActive({ control_state: "running", updated_at: at(JOB_STALE_MS + 1) }, now), false);
  assert.equal(isJobActive({ control_state: "paused", updated_at: at(1_000) }, now), false);
});

test("failed pages get one automatic second try", () => {
  const run = { nextIndex: 30, discovered: 30, discoveryTruncated: false, failed: 3 };
  assert.deepEqual(afterBatch({ action: "process" }, run), { action: "retry_failed", retried: true });
  assert.equal(afterBatch({ action: "process", retried: true }, run), null);
  assert.equal(afterBatch({ action: "retry_failed", retryBatches: 1 }, run), null);
});
