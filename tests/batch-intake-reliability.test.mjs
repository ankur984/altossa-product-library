import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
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
  buildBatchDiagnosticRecord,
  buildBatchImportRunId,
  canRetryBatchDiscovery,
  getTransferWork,
  groupTransferWorkByImportRun,
  isBatchRunStalled,
  persistBatchDiagnostic,
  runBoundedBatchPool,
  sanitizeDiagnosticText,
  shouldAutomaticallyRetryBatchDiscovery,
  shouldRunRequestedBatchDiscoveryRetry,
  mergeBatchIntakeEvidenceData,
  shouldRetryBatchFailure,
  transferFinalStatus,
  transitionBatchControl,
} = require("../lib/bulk/batchIntakeReliabilityCore.ts");
const {
  appendBatchIntakeDiagnosticFile,
  batchIntakeDiagnosticFilePath,
  isServerlessBatchIntakeRuntime,
} = require("../lib/bulk/batchIntakeDiagnosticsFile.ts");
const { collectGroqKeys } = require("../lib/config.ts");
const { GroqKeyManager, classifyGroqError, groqRetryAfterMilliseconds } = require("../lib/groq/keyManager.ts");

test("pause checkpoints safely, resume survives refresh, and stop is terminal", () => {
  assert.deepEqual(transitionBatchControl("processing", "pause", true), {
    status: "processing",
    controlRequest: "pause",
    settled: false,
  });
  assert.deepEqual(transitionBatchControl("queued", "pause", false), {
    status: "paused",
    controlRequest: "pause",
    settled: true,
  });
  assert.deepEqual(transitionBatchControl("processing", "pause", false), {
    status: "paused",
    controlRequest: "pause",
    settled: true,
  });
  assert.deepEqual(transitionBatchControl("paused", "resume", false), {
    status: "queued",
    controlRequest: null,
    settled: false,
  });
  assert.deepEqual(transitionBatchControl("paused", "stop", false), {
    status: "stopped",
    controlRequest: "stop",
    settled: true,
  });
  assert.deepEqual(transitionBatchControl("queued", "stop", false), {
    status: "stopped",
    controlRequest: "stop",
    settled: true,
  });
  assert.equal(transitionBatchControl("stopped", "resume", false), null);
});

test("stall detection distinguishes fresh progress and stale work", () => {
  const now = Date.parse("2026-12-01T10:00:00.000Z");
  assert.equal(isBatchRunStalled("2026-12-01T09:59:00.000Z", now, 180), false);
  assert.equal(isBatchRunStalled("2026-12-01T09:56:59.000Z", now, 180), true);
  assert.equal(isBatchRunStalled(null, now, 180), true);
});

test("transient failures retry within the configured attempt bound", () => {
  assert.equal(shouldRetryBatchFailure("Product extraction timed out.", 1), true);
  assert.equal(shouldRetryBatchFailure("HTTP 503 temporarily unavailable.", 1), true);
  assert.equal(shouldRetryBatchFailure("Page not found (404).", 1), false);
  assert.equal(shouldRetryBatchFailure("Network timeout.", 2), false);
});

test("discovery retries stop at the configured per-source limit", () => {
  assert.equal(canRetryBatchDiscovery(0, 2), true);
  assert.equal(canRetryBatchDiscovery(1, 2), true);
  assert.equal(canRetryBatchDiscovery(2, 2), false);
  assert.equal(canRetryBatchDiscovery(0, 2, "Discovery timed out."), true);
  assert.equal(canRetryBatchDiscovery(1, 2, "Discovery timed out."), true);
  assert.equal(canRetryBatchDiscovery(0, 2, "The collection URL has no verified category coverage."), false);
});

test("saved listing continuations wait for explicit continuation instead of endless auto-crawling", () => {
  assert.equal(shouldAutomaticallyRetryBatchDiscovery({
    status: "partial",
    retryCount: 1,
    error: "Directory pagination continues.",
    hasContinuation: true,
  }), false);
  assert.equal(shouldAutomaticallyRetryBatchDiscovery({
    status: "failed",
    retryCount: 1,
    error: "Directory fetch timed out.",
    hasContinuation: false,
  }), true);
  assert.equal(shouldAutomaticallyRetryBatchDiscovery({
    status: "complete",
    retryCount: 0,
    hasContinuation: false,
  }), false);
});

test("user-requested discovery retries are explicit and remain bounded", () => {
  assert.equal(shouldRunRequestedBatchDiscoveryRetry("partial", 1, 2), true);
  assert.equal(shouldRunRequestedBatchDiscoveryRetry("failed", 0, 2), true);
  assert.equal(shouldRunRequestedBatchDiscoveryRetry("partial", 2, 2), false);
  assert.equal(shouldRunRequestedBatchDiscoveryRetry("complete", 0, 2), false);
});

test("evidence-backed product updates preserve source media and synchronize identity fields", () => {
  const current = {
    name: "Old title",
    brandName: null,
    designerName: null,
    categoryHint: "other",
    categoryHintSource: "inferred",
    sourceCategoryHint: null,
    categoryEvidence: null,
    description: null,
    materials: null,
    dimensions: null,
    priceText: null,
    imageUrls: ["https://example.test/work.jpg"],
    imagesLowConfidence: true,
    canonicalUrl: "https://example.test/work",
    sourceDomain: "example.test",
    resolvedUrl: "https://example.test/work",
    alternateUrls: [],
    identityAttributes: {
      brandName: "Gallery name",
      designerName: null,
      modelName: "Old title",
      materials: null,
      dimensions: null,
      identifiers: {},
      productType: "other",
      redirectUrl: null,
      alternateUrls: [],
      collectionName: null,
      productGroupId: null,
      variantAttributes: {},
    },
  };
  const updated = mergeBatchIntakeEvidenceData(current, {
    brandName: null,
    name: "Verified title",
    designerName: "Verified creator",
    sourceCategoryHint: "Sculptures",
    categoryHintSource: "source",
    materials: "Iron and textile",
    imagesLowConfidence: false,
  });
  assert.equal(updated.name, "Verified title");
  assert.equal(updated.designerName, "Verified creator");
  assert.equal(updated.sourceCategoryHint, "Sculptures");
  assert.equal(updated.imagesLowConfidence, false);
  assert.deepEqual(updated.imageUrls, current.imageUrls);
  assert.equal(updated.brandName, null);
  assert.equal(updated.identityAttributes.brandName, null);
  assert.equal(updated.identityAttributes.modelName, "Verified title");
  assert.equal(updated.identityAttributes.designerName, "Verified creator");
  assert.equal(updated.identityAttributes.materials, "Iron and textile");
});

test("Groq key collection supports high-numbered slots and deduplicates credentials", () => {
  const keys = collectGroqKeys({
    GROQ_API_KEY_1: " first ",
    GROQ_API_KEY_12: "second",
    GROQ_API_KEY_13: "third",
    GROQ_API_KEY_60: "last",
    GROQ_API_KEY_61: "above previous limit",
    GROQ_API_KEY_110: "highest",
    GROQ_API_KEY_4: "first",
    GROQ_API_KEY_0: "invalid slot",
    GROQ_API_KEY_NOT_A_NUMBER: "invalid variable",
  });
  assert.deepEqual(keys, ["first", "second", "third", "last", "above previous limit", "highest"]);
});

test("Groq key rotation cools down failures and refuses to reuse an exhausted pool", () => {
  const manager = new GroqKeyManager(["fake-key-one", "fake-key-two", "fake-key-three"]);
  const first = manager.acquire();
  assert.equal(first.key, "fake-key-one");
  manager.reportFailure(first.index, "rate_limit", 60_000);
  const second = manager.acquire();
  assert.equal(second.key, "fake-key-two");
  manager.reportFailure(second.index, "quota");
  const third = manager.acquire();
  assert.equal(third.key, "fake-key-three");
  manager.reportFailure(third.index, "auth");
  assert.throws(() => manager.acquire(), /All configured Groq API keys are cooling down/);
  assert.equal(JSON.stringify(manager.stats()).includes("fake-key"), false);
});

test("Groq Retry-After accepts both SDK header objects and web Headers", () => {
  assert.equal(groqRetryAfterMilliseconds({ responseHeaders: { "retry-after": "4" } }), 4_000);
  assert.equal(groqRetryAfterMilliseconds({ headers: new Headers({ "retry-after": "2" }) }), 2_000);
});

test("bounded brand scheduling allows later brands to finish around a slow failure", async () => {
  const completed = [];
  let active = 0;
  let maxActive = 0;
  await runBoundedBatchPool([0, 1, 2, 3, 4, 5], 2, async (brand) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    try {
      await new Promise((resolve) => setTimeout(resolve, brand === 0 ? 35 : 5));
      if (brand === 0) throw new Error("slow brand timeout");
      completed.push(brand);
    } catch {
      completed.push("isolated-failure");
    } finally {
      active -= 1;
    }
  });
  assert.equal(maxActive, 2);
  assert.deepEqual(completed.sort(), [1, 2, 3, 4, 5, "isolated-failure"].sort());
});

test("bounded scheduler stops admitting new work after a control request", async () => {
  let admitted = 0;
  const completed = [];
  await runBoundedBatchPool([0, 1, 2, 3, 4], 2, async (value) => {
    await new Promise((resolve) => setTimeout(resolve, 2));
    completed.push(value);
  }, async () => {
    if (admitted >= 3) return false;
    admitted += 1;
    return true;
  });
  assert.equal(admitted, 3);
  assert.deepEqual(completed.sort(), [0, 1, 2]);
});

test("transfer work excludes unapproved and completed items and reuses import runs", () => {
  const items = [
    { id: "approved", brand_job_id: "job-a", status: "extracted", approved: true, brand_import_run_id: "run-1" },
    { id: "retry", brand_job_id: "job-a", status: "duplicate", approved: true, transfer_status: "failed", brand_import_run_id: "run-2" },
    { id: "in-flight", brand_job_id: "job-a", status: "extracted", approved: true, transfer_status: "processing", brand_import_run_id: "run-3" },
    { id: "unapproved", brand_job_id: "job-a", status: "extracted", approved: false },
    { id: "completed", brand_job_id: "job-a", status: "committed", approved: true, transfer_status: "completed" },
    { id: "new", brand_job_id: "job-b", status: "duplicate", approved: true },
  ];
  const work = getTransferWork(items);
  assert.deepEqual(work.map((item) => item.id), ["approved", "retry", "in-flight", "new"]);
  assert.deepEqual(groupTransferWorkByImportRun(work).map(({ key, items: group }) => [key, group.map((item) => item.id)]), [
    ["run-1", ["approved"]],
    ["run-2", ["retry"]],
    ["run-3", ["in-flight"]],
    ["new:job-b", ["new"]],
  ]);
  assert.equal(transferFinalStatus({ committed: 2, pending: 1, failures: 0 }), "partial");
  assert.equal(transferFinalStatus({ committed: 0, pending: 1, failures: 1 }), "failed");
  assert.equal(transferFinalStatus({ committed: 2, pending: 0, failures: 0 }), "complete");
});

test("transfer run IDs are stable for the same batch chunk across retries", () => {
  const first = buildBatchImportRunId("batch-1", ["item-b", "item-a"]);
  assert.equal(first, buildBatchImportRunId("batch-1", ["item-a", "item-b"]));
  assert.notEqual(first, buildBatchImportRunId("batch-1", ["item-a", "item-c"]));
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("diagnostics are persisted incrementally with bounded details and redacted source URLs", async () => {
  const inserted = [];
  const event = await persistBatchDiagnostic({
    batch_intake_id: "run-1",
    brand_job_id: "job-1",
    item_id: "item-1",
    source_url: "https://user:pass@example.com/product?token=secret&color=red#gallery",
    stage: "product_extraction",
    status: "failed",
    started_at: "2026-12-01T09:00:00.000Z",
    finished_at: "2026-12-01T09:00:02.500Z",
    duration_ms: 2_500,
    retry_count: 1,
    progress: { completed: 3, total: 10 },
    error: "Timed out",
    details: { preview: "x".repeat(5_000) },
  }, async (record) => {
    inserted.push(record);
    return { error: null };
  });

  assert.equal(inserted.length, 1);
  assert.equal(event.source_url, "https://example.com/product?token=%5Bredacted%5D&color=red");
  assert.equal(event.status, "failed");
  assert.equal(event.duration_ms, 2_500);
  assert.equal(event.retry_count, 1);
  assert.equal(event.details.truncated, true);
  assert.ok(JSON.stringify(event.details).length < 4_300);
  assert.equal(buildBatchDiagnosticRecord({ batch_intake_id: "run-1", stage: "review", status: "started" }).error, null);
});

test("diagnostic persistence failures are surfaced to the caller", async () => {
  await assert.rejects(() => persistBatchDiagnostic({
    batch_intake_id: "run-1",
    stage: "transfer",
    status: "failed",
  }, async () => ({ error: { message: "table unavailable" } })), /Could not persist Batch Intake diagnostics: table unavailable/);
});

test("local diagnostic writer appends concurrent events without overwriting", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "batch-intake-diagnostics-"));
  const runId = "a8ded463-410f-4b06-9943-75e9c2a487c5";
  try {
    await Promise.all(Array.from({ length: 20 }, (_, index) =>
      appendBatchIntakeDiagnosticFile({
        event_key: `event-${index}`,
        batch_intake_id: runId,
        stage: "product_extraction",
        status: "completed",
        index,
      }, root),
    ));
    const first = await readFile(batchIntakeDiagnosticFilePath(runId, root), "utf8");
    assert.equal(first.trim().split(/\r?\n/).length, 20);
    await appendBatchIntakeDiagnosticFile({
      event_key: "event-final",
      batch_intake_id: runId,
      stage: "run",
      status: "complete",
    }, root);
    const lines = (await readFile(batchIntakeDiagnosticFilePath(runId, root), "utf8")).trim().split(/\r?\n/);
    assert.equal(lines.length, 21);
    assert.equal(JSON.parse(lines.at(-1)).event_key, "event-final");
    assert.equal(isServerlessBatchIntakeRuntime({ VERCEL: "1" }), true);
    assert.equal(isServerlessBatchIntakeRuntime({}), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("diagnostic errors redact bearer credentials and signed URLs", () => {
  const cleaned = sanitizeDiagnosticText(
    "Authorization: Bearer abc123 failed for https://example.com/item?token=secret",
  );
  assert.doesNotMatch(cleaned, /abc123|token=secret/);
  assert.match(cleaned, /\[redacted\]/);
});

test("servers start at different keys and a malformed answer parks none", () => {
  assert.equal(new GroqKeyManager(["a", "b", "c"], 4).acquire().key, "b");
  const manager = new GroqKeyManager(["a"]);
  manager.reportFailure(0, classifyGroqError(new Error("Failed to generate JSON. Please adjust your prompt.")));
  assert.equal(manager.acquire().key, "a");
});
