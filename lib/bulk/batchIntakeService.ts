import { randomUUID } from "node:crypto";
import { nanoid } from "nanoid";
import { crawlBrandCatalogue } from "@/lib/bulk/brandCrawl";
import {
  extractBatchEntityListingLinks,
  extractBatchEntityProfileLinks,
  extractBatchGalleryWorkLinks,
  isBatchEntityListingPageUrl,
  nextBatchListingPageUrl,
} from "@/lib/bulk/batchIntakeEntityDiscovery";
import { classifyBatchIntakeSource } from "@/lib/bulk/batchIntakeSourceClassifier";
import { CATEGORY_SLUGS, type CategorySlug } from "@/lib/productCategoryOptions";
import {
  buildBatchTransferPreview,
  calculateBatchEntityReviewTotals,
  calculateBatchReviewTotals,
  commitApprovedBatchItems,
  isSupportedBatchEntityType,
  SUPPORTED_BATCH_ENTITY_TYPES,
  parseBatchInput,
  productIdentityKey,
  resolveBatchTransferRoute,
  sortBatchBrandJobs,
  type BatchCommitBrand,
  type BatchSourceLink,
} from "@/lib/bulk/batchIntakeCore";
import { normalizedIdentityUrl } from "@/lib/bulk/canonicalSourceUrl";
import type { ProductIdentityRecord } from "@/lib/bulk/productDuplicateIdentity";
import { loadCatalogueIdentityIndex } from "@/lib/bulk/productIdentityPersistence";
import { resolveBrandDetailed } from "@/lib/catalog";
import { extractProductFromUrl } from "@/lib/extraction";
import { fetchPageSignals } from "@/lib/pageSignals";
import { resolveCanonicalBrandName } from "@/lib/brandIdentity";
import { copyProductsIntoProject } from "@/lib/productCopy";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { slugify } from "@/lib/slug";
import {
  appendBatchIntakeDiagnosticFile,
  isServerlessBatchIntakeRuntime,
  removeBatchIntakeDiagnosticFile,
} from "@/lib/bulk/batchIntakeDiagnosticsFile";
import { renderCatalogueListings } from "@/lib/bulk/renderedListing";
import { resolveProductCategoryHint, type ProductCategoryHintsByProduct } from "@/lib/productCategory";
import { extractBrandCatalogue, type ExtractProgressEvent } from "@/lib/bulk/brandCatalogueService";
import type { ExtractedProductData } from "@/lib/types";
import {
  buildBatchDiagnosticRecord,
  buildBatchImportRunId,
  canRetryBatchDiscovery,
  getTransferWork,
  groupTransferWorkByImportRun,
  isBatchRunStalled,
  runBoundedBatchPool,
  shouldRetryBatchFailure,
  shouldAutomaticallyRetryBatchDiscovery,
  shouldRunRequestedBatchDiscoveryRetry,
  mergeBatchIntakeEvidenceData,
  transferFinalStatus,
  transitionBatchControl,
  type BatchIntakeEvidenceUpdate,
  type BatchControlAction,
} from "@/lib/bulk/batchIntakeReliabilityCore";

const BATCH_MAX_INPUT_URLS = 2_000;
const MAX_WORKER_MS = 260_000;
const LEASE_STALE_MS = 5 * 60_000;
const AUTOMATIC_STALL_WARNING_SECONDS = 180;
const EXTRACTION_TIMEOUT_MS = 45_000;
const DISCOVERY_TIMEOUT_MS = 30_000;
const MAX_EXTRACTION_ATTEMPTS = 2;
const MAX_DISCOVERY_ATTEMPTS = 2;
const BRAND_JOB_CONCURRENCY = 2;
const EXTRACTION_CONCURRENCY = 4;
const EXTRACTION_CHUNK_SIZE = 16;
const COMMIT_CHUNK_SIZE = 20;
const activeBatchWorkers = new Map<string, AbortController>();
const diagnosticRunNameCache = new Map<string, Promise<string>>();
const diagnosticBrandNameCache = new Map<string, Promise<string>>();

interface BatchRunRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  name: string;
  status: string;
  worker_token: string | null;
  worker_lease_at: string | null;
  control_request?: "pause" | "stop" | null;
  active_stage?: string | null;
  current_brand_job_id?: string | null;
  last_progress_at?: string | null;
  deletion_requested_at?: string | null;
}

interface BrandJobRow extends Record<string, unknown> {
  id: string;
  batch_intake_id: string;
  brand_key: string;
  brand_name: string;
  website_url: string;
  source_links: BatchSourceLink[];
  source_results: Record<string, {
    status: string;
    error?: string;
    candidateCount?: number;
    retryCount?: number;
    continuationUrl?: string;
    listingPagesProcessed?: number;
    relatedEntityCount?: number;
    relatedEntityFailures?: number;
    relatedEntityContinuationUrls?: string[];
    explicitRetryRequested?: boolean;
    classification?: ReturnType<typeof classifyBatchIntakeSource>;
  }>;
  estimated_size: number;
  job_order: number;
  status: string;
  discovery_complete: boolean;
  active_stage?: string | null;
  current_source_url?: string | null;
  last_progress_at?: string | null;
  attempt_count?: number;
}

interface BatchItemRow extends Record<string, unknown> {
  id: string;
  batch_intake_id: string;
  brand_job_id: string;
  identity_key: string;
  source_url: string;
  canonical_url: string | null;
  source_kinds: string[];
  category_hints: Array<{ slug: string; name: string }>;
  source_type?: string | null;
  transfer_route?: "brand_import" | "global_catalogue";
  status: string;
  extracted_data?: ExtractedProductData | null;
  approved: boolean;
  needs_attention: boolean;
  brand_import_run_id?: string | null;
  transfer_status?: string | null;
  transfer_attempt_count?: number;
}

interface CrawlCandidate {
  url: string;
  sourceKind: "brand" | "collection" | "product";
  categoryHints: Array<{ slug: string; name: string }>;
  sourceType: string;
  classificationConfidence: number;
  classificationEvidence: string[];
  needsReview: boolean;
  transferRoute: "brand_import" | "global_catalogue";
}

export type BatchIntakeEntityType = "designer" | "artist_artisan" | "workshop" | "association" |
  "directory" | "gallery_curator" | "marketplace" | "unknown";

type BatchEntityType = BatchIntakeEntityType;

const STAGED_ENTITY_TYPES = new Set<BatchIntakeEntityType>([
  "designer", "artist_artisan", "workshop", "association",
  "directory", "gallery_curator", "marketplace",
]);

function fail(message: string): never {
  throw new Error(message);
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withOperationTimeout<T>(
  operation: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  message: string,
  parentSignal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let parentAbortHandler: (() => void) | undefined;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      callback();
    };
    const abortError = () => {
      const error = new Error("Batch Intake stopped by the user.");
      error.name = "AbortError";
      return error;
    };
    parentAbortHandler = () => {
      controller.abort();
      finish(() => reject(abortError()));
    };
    if (parentSignal?.aborted) {
      parentAbortHandler();
      return;
    }
    parentSignal?.addEventListener("abort", parentAbortHandler, { once: true });
    timer = setTimeout(() => {
      controller.abort();
      finish(() => reject(new Error(message)));
    }, timeoutMs);
    operation(controller.signal).then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error)),
    );
  }).finally(() => {
    if (timer) clearTimeout(timer);
    if (parentSignal && parentAbortHandler) parentSignal.removeEventListener("abort", parentAbortHandler);
  });
}

async function runPool<T>(
  values: T[],
  concurrency: number,
  worker: (value: T) => Promise<void>,
  canSchedule: () => Promise<boolean> = async () => true,
): Promise<void> {
  return runBoundedBatchPool(values, concurrency, worker, canSchedule);
}

function mergeHints(
  left: Array<{ slug: string; name: string }>,
  right: Array<{ slug: string; name: string }>,
) {
  const merged = new Map<string, { slug: string; name: string }>();
  for (const hint of [...left, ...right]) {
    if (hint?.slug && hint?.name) merged.set(`${hint.slug.toLowerCase()}\u0000${hint.name.toLowerCase()}`, hint);
  }
  return [...merged.values()];
}

function jsonLdObjects(value: unknown): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    const object = node as Record<string, unknown>;
    if (object["@type"] || object.name || object.description) found.push(object);
    Object.values(object).forEach(visit);
  };
  visit(value);
  return found;
}

function textValue(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim().slice(0, 4_000);
  if (value && typeof value === "object" && typeof (value as Record<string, unknown>).name === "string") {
    return ((value as Record<string, unknown>).name as string).trim().slice(0, 4_000);
  }
  return null;
}

function entityFieldsFromSignals(
  url: string,
  signals: Awaited<ReturnType<typeof fetchPageSignals>>,
  classification: ReturnType<typeof classifyBatchIntakeSource>,
) {
  const nodes = jsonLdObjects(signals.jsonLd);
  const primary = nodes.find((node) => typeof node.name === "string") ?? {};
  const name = textValue(primary.name) ??
    signals.title?.split(/\s(?:\||–|—|-)\s/)[0]?.trim() ??
    (() => { try { return new URL(signals.finalUrl || url).hostname; } catch { return url; } })();
  const description = textValue(primary.description) ??
    signals.metaDescription ??
    signals.mainTextSnippet ??
    signals.textSnippet;
  const address = primary.address && typeof primary.address === "object"
    ? primary.address as Record<string, unknown>
    : {};
  const location = [
    address.addressLocality,
    address.addressRegion,
    address.addressCountry,
  ].map(textValue).filter(Boolean).join(", ") ||
    (signals.mainTextSnippet ?? signals.textSnippet ?? "").match(
      /(?:based in|located in|location|based at|situ[eé]\s+[àa]|bas[eé]\s+[àa]|standort|ans[aä]ssig\s+in)\s*[:,-]?\s*([^.\n;]{2,100})/i,
    )?.[1]?.trim() || null;
  const discipline = [
    primary.jobTitle,
    primary.occupationalCategory,
    primary.knowsAbout,
    primary.discipline,
  ].flatMap((value) => Array.isArray(value) ? value : [value])
    .map(textValue).filter(Boolean).join(", ") ||
    (signals.mainTextSnippet ?? signals.textSnippet ?? "").match(
      /(?:discipline|craft|specialty|speciality|m[eé]tier|kunsthandwerk|profession)\s*[:,-]?\s*([^.\n;]{2,100})/i,
    )?.[1]?.trim() || null;
  const materials = [...new Set([
    ...nodes.flatMap((node) => Array.isArray(node.material) ? node.material : [node.material])
      .map(textValue).filter((value): value is string => Boolean(value)),
    ...((signals.mainTextSnippet ?? signals.textSnippet ?? "").match(
      /\b(?:ceramic|clay|glass|wood|stone|metal|silver|gold|textile|wool|linen|leather|paper|porcelain|c[eé]ramique|bois|verre|m[eé]tal|laine|cuir|papier|keramik|holz|glas|metall|wolle|leder)\b/gi,
    ) ?? []),
  ])].slice(0, 20);
  const images = [...new Set([
    ...signals.ogImages,
    ...signals.galleryImages.map((image) => image.url),
    ...nodes.flatMap((node) => Array.isArray(node.image) ? node.image : [node.image])
      .map((image) => typeof image === "string" ? image : textValue(image))
      .filter((image): image is string => Boolean(image)),
  ])].slice(0, 40);
  let websiteUrl: string | null = null;
  try {
    websiteUrl = new URL(signals.finalUrl || url).origin;
  } catch {
    websiteUrl = null;
  }
  return {
    entity_type: (STAGED_ENTITY_TYPES.has(classification.type as BatchEntityType)
      ? classification.type
      : "unknown") as BatchEntityType,
    name: name.slice(0, 250),
    profile: description?.slice(0, 4_000) ?? null,
    location: location?.slice(0, 500) ?? null,
    discipline: discipline?.slice(0, 500) ?? null,
    materials,
    website_url: websiteUrl,
    source_url: url,
    canonical_url: signals.canonicalUrl ?? signals.finalUrl ?? url,
    image_urls: images,
  };
}

async function stageEntity(input: {
  runId: string;
  jobId: string;
  url: string;
  signals: Awaited<ReturnType<typeof fetchPageSignals>>;
  classification: ReturnType<typeof classifyBatchIntakeSource>;
  parentSourceUrl?: string | null;
  relationshipType?: "member_of" | "represented_by" | "curated_by" | "part_of" | "associated_with" | null;
  status?: "extracted" | "uncertain" | "failed";
}) {
  const supabase = getSupabaseAdmin();
  const entity = entityFieldsFromSignals(input.url, input.signals, input.classification);
  const { data: existing, error: existingError } = await supabase
    .from("batch_intake_entities")
    .select("status")
    .eq("batch_intake_id", input.runId)
    .eq("source_url", input.url);
  if (existingError) throw new Error(existingError.message);
  if (existing?.some((row) => row.status === "ignored")) return;
  const { error } = await supabase.from("batch_intake_entities").upsert({
    batch_intake_id: input.runId,
    brand_job_id: input.jobId,
    ...entity,
    parent_source_url: input.parentSourceUrl ?? null,
    relationship_type: input.relationshipType ?? null,
    classification_confidence: input.classification.confidence,
    classification_evidence: input.classification.evidence,
    status: input.status ?? (input.classification.needsReview ? "uncertain" : "extracted"),
  }, { onConflict: "batch_intake_id,entity_type,source_url" });
  if (error) throw new Error(`Could not stage source entity ${input.url}: ${error.message}`);
}

function hasRetryableDiscovery(job: BrandJobRow): boolean {
  if (job.discovery_complete) return false;
  return (job.source_links ?? []).some((source) => {
    const result = job.source_results?.[source.url];
    if (result?.explicitRetryRequested && shouldRunRequestedBatchDiscoveryRetry(
      result.status,
      Number(result.retryCount ?? 0),
      MAX_DISCOVERY_ATTEMPTS,
    )) return true;
    return shouldAutomaticallyRetryBatchDiscovery({
      status: result?.status ?? "queued",
      retryCount: Number(result?.retryCount ?? 0),
      error: result?.error,
      hasContinuation: typeof result?.continuationUrl === "string" ||
        Boolean(result?.relatedEntityContinuationUrls?.length),
    }, MAX_DISCOVERY_ATTEMPTS);
  });
}

function hintsForUrl(
  hints: ProductCategoryHintsByProduct,
  url: string,
): Array<{ slug: string; name: string }> {
  const direct = hints[url];
  if (direct) return direct;
  const key = normalizedIdentityUrl(url);
  if (!key) return [];
  const match = Object.entries(hints).find(([candidate]) => normalizedIdentityUrl(candidate) === key);
  return match?.[1] ?? [];
}

async function recordDiagnostic(input: Parameters<typeof buildBatchDiagnosticRecord>[0]) {
  const supabase = getSupabaseAdmin();
  const taskName = diagnosticRunNameCache.get(input.batch_intake_id) ?? Promise.resolve(supabase
    .from("batch_intake_runs")
    .select("name")
    .eq("id", input.batch_intake_id)
    .maybeSingle()
    .then(({ data, error }) => {
      if (error) throw new Error(error.message);
      return typeof data?.name === "string" ? data.name : "";
    }));
  diagnosticRunNameCache.set(input.batch_intake_id, taskName);
  let brandName = "";
  if (input.brand_job_id) {
    const cached = diagnosticBrandNameCache.get(input.brand_job_id) ?? Promise.resolve(supabase
      .from("batch_intake_brand_jobs")
      .select("brand_name")
      .eq("id", input.brand_job_id)
      .maybeSingle()
      .then(({ data, error }) => {
        if (error) throw new Error(error.message);
        return typeof data?.brand_name === "string" ? data.brand_name : "";
      }));
    diagnosticBrandNameCache.set(input.brand_job_id, cached);
    brandName = await cached;
  }
  const task = await taskName;
  const currentDetails = input.details && typeof input.details === "object" && !Array.isArray(input.details)
    ? input.details as Record<string, unknown>
    : {};
  const record = buildBatchDiagnosticRecord({
    ...input,
    details: {
      ...currentDetails,
      ...(task ? { taskName: task } : {}),
      ...(brandName ? { brandName } : {}),
    },
  });
  const { error } = await supabase.from("batch_intake_diagnostics").insert(record);
  if (error) throw new Error(`Could not persist Batch Intake diagnostics: ${error.message}`);
  if (!isServerlessBatchIntakeRuntime()) {
    await appendBatchIntakeDiagnosticFile(record);
  }
}

async function withDiagnostic<T>(
  input: Omit<Parameters<typeof buildBatchDiagnosticRecord>[0], "status" | "started_at" | "finished_at" | "duration_ms">,
  operation: () => Promise<T>,
): Promise<T> {
  const startedAt = new Date().toISOString();
  const started = Date.now();
  await recordDiagnostic({ ...input, status: "started", started_at: startedAt });
  try {
    const result = await operation();
    await recordDiagnostic({
      ...input,
      status: "completed",
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - started,
    });
    return result;
  } catch (error) {
    const message = errorText(error).slice(0, 2_000);
    await recordDiagnostic({
      ...input,
      status: /timed?\s*out|timeout/i.test(message) ? "timeout" : "failed",
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - started,
      error: message,
    });
    throw error;
  }
}

async function assertProject(projectId: string): Promise<void> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase.from("projects").select("id").eq("id", projectId).maybeSingle();
  if (error) throw new Error(`Could not verify the selected project: ${error.message}`);
  if (!data) throw new Error("The selected project does not exist.");
}

export async function createBatchIntake(input: {
  projectId: string;
  name: string;
  text: string;
}) {
  const name = input.name.trim().slice(0, 120);
  if (!name) fail("Enter a name for this Batch Intake task.");
  if (input.text.length > 500_000) fail("The URL list is too large. Paste up to 2,000 URLs per task.");
  await assertProject(input.projectId);

  const parseStartedAt = new Date().toISOString();
  const parseStarted = Date.now();
  const plan = parseBatchInput(input.text);
  const parseDuration = Date.now() - parseStarted;
  if (plan.sourceLinks.length === 0) fail("No valid public HTTP or HTTPS URLs were found.");
  if (plan.sourceLinks.length > BATCH_MAX_INPUT_URLS) {
    fail(`A task can contain up to ${BATCH_MAX_INPUT_URLS.toLocaleString()} unique URLs.`);
  }

  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .insert({
      project_id: input.projectId,
      name,
      input_link_count: plan.inputCount,
      unique_link_count: plan.sourceLinks.length,
      duplicate_link_count: plan.duplicateCount,
      invalid_link_count: plan.invalidCount,
      invalid_links: plan.invalidLines,
      brand_count: plan.brandGroups.length,
      progress_message: "Queued for discovery.",
      active_stage: "queued",
      stall_timeout_seconds: AUTOMATIC_STALL_WARNING_SECONDS,
    })
    .select("*")
    .single();
  if (runError || !run) {
    throw new Error(runError?.message ?? "Could not create the Batch Intake task. Apply migration 0020_batch_intake.sql.");
  }

  const jobs = plan.brandGroups.map((group) => ({
    batch_intake_id: run.id,
    brand_key: group.key,
    brand_name: group.name,
    website_url: group.websiteUrl,
    source_links: group.sourceLinks,
    estimated_size: group.estimatedSize,
    job_order: group.order,
  }));
  const { error: jobsError } = await supabase.from("batch_intake_brand_jobs").insert(jobs);
  if (jobsError) {
    const { error: cleanupError } = await supabase.from("batch_intake_runs").delete().eq("id", run.id);
    const cleanupNotice = cleanupError ? ` Cleanup also failed: ${cleanupError.message}` : "";
    throw new Error(`Could not create brand jobs: ${jobsError.message}.${cleanupNotice}`);
  }

  try {
    const kinds = plan.sourceLinks.reduce<Record<string, number>>((totals, source) => {
      totals[source.kind] = (totals[source.kind] ?? 0) + 1;
      return totals;
    }, {});
    await recordDiagnostic({
      batch_intake_id: run.id,
      stage: "url_parsing",
      status: "completed",
      started_at: parseStartedAt,
      finished_at: new Date().toISOString(),
      duration_ms: parseDuration,
      progress: { input: plan.inputCount, unique: plan.sourceLinks.length, invalid: plan.invalidCount },
    });
    await recordDiagnostic({
      batch_intake_id: run.id,
      stage: "classification",
      status: "completed",
      progress: { brands: plan.brandGroups.length, links: kinds },
      details: { duplicateUrls: plan.duplicateCount },
    });
    await recordDiagnostic({
      batch_intake_id: run.id,
      stage: "staging",
      status: "completed",
      progress: { brandJobs: jobs.length, links: plan.sourceLinks.length },
    });
  } catch (diagnosticError) {
    const { error: cleanupError } = await supabase.from("batch_intake_runs").delete().eq("id", run.id);
    const cleanupNotice = cleanupError ? ` Cleanup also failed: ${cleanupError.message}` : "";
    throw new Error(`${errorText(diagnosticError)}${cleanupNotice}`);
  }

  return { run, invalidLinks: plan.invalidLines, invalidCount: plan.invalidCount };
}

export async function listBatchIntakes(projectId: string) {
  const supabase = getSupabaseAdmin();
  const runs: Record<string, unknown>[] = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase
      .from("batch_intake_runs")
      .select("id, name, status, input_link_count, unique_link_count, duplicate_link_count, invalid_link_count, brand_count, completed_brand_count, discovered_product_count, extracted_product_count, extracted_entity_count, extracted_work_count, uncertain_classification_count, approved_entity_count, committed_entity_count, direct_product_count, category_product_count, brand_product_count, source_overlap_product_count, duplicate_product_count, failed_product_count, attention_count, approved_product_count, committed_product_count, progress_message, error, worker_lease_at, control_request, active_stage, current_brand_job_id, last_progress_at, attempt_count, deletion_requested_at, created_at, updated_at, completed_at")
      .eq("project_id", projectId)
      .order("updated_at", { ascending: false })
      .range(offset, offset + 499);
    if (error) throw new Error(error.message);
    runs.push(...(data ?? []));
    if (!data || data.length < 500) break;
  }
  return runs;
}

export async function getBatchIntakeSnapshot(input: {
  projectId: string;
  runId: string;
  offset: number;
  entityOffset?: number;
  limit: number;
  status?: string;
  entityReview?: "approved" | "unapproved" | "uncertain" | "ignored";
  brandJobId?: string;
  search?: string;
}) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("*")
    .eq("id", input.runId)
    .eq("project_id", input.projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;

  const { data: jobs, error: jobsError } = await supabase
    .from("batch_intake_brand_jobs")
    .select("id, brand_key, brand_name, website_url, source_links, estimated_size, job_order, status, discovery_complete, discovered_count, extracted_count, duplicate_count, failed_count, error, attempt_count, active_stage, current_source_url, last_progress_at, started_at, completed_at, source_type, classification_confidence, classification_evidence")
    .eq("batch_intake_id", input.runId)
    .order("job_order");
  if (jobsError) throw new Error(jobsError.message);

  const limit = Math.min(48, Math.max(1, input.limit));
  const offset = Math.max(0, input.offset);
  const entityOffset = Math.max(0, input.entityOffset ?? 0);
  let query = supabase
    .from("batch_intake_items")
    .select("id, brand_job_id, identity_key, source_url, canonical_url, source_kinds, category_hints, status, extracted_data, duplicate_of_catalogue_product_id, needs_attention, attention_reasons, error, attempt_count, approved, reviewed_at, catalogue_product_id, project_product_id, created_at, source_type, classification_confidence, classification_evidence, transfer_route", { count: "exact" })
    .eq("batch_intake_id", input.runId)
    .order("created_at")
    .order("id");
  if (input.status) query = query.eq("status", input.status);
  if (input.brandJobId) query = query.eq("brand_job_id", input.brandJobId);
  if (input.search) {
    const escaped = input.search.replace(/[\\%_]/g, "\\$&").slice(0, 100);
    query = query.ilike("source_url", `%${escaped}%`);
  }
  const { data: items, error: itemsError, count } = await query.range(offset, offset + limit - 1);
  if (itemsError) throw new Error(itemsError.message);
  let entityQuery = supabase
    .from("batch_intake_entities")
    .select("id, brand_job_id, entity_type, name, profile, location, discipline, materials, website_url, source_url, canonical_url, image_urls, parent_source_url, relationship_type, classification_confidence, classification_evidence, status, approved, reviewed_at, error, created_at", { count: "exact" })
    .eq("batch_intake_id", input.runId)
    .order("created_at")
    .order("id");
  if (input.entityReview === "approved") {
    entityQuery = entityQuery.eq("approved", true).not("reviewed_at", "is", null)
      .in("entity_type", [...SUPPORTED_BATCH_ENTITY_TYPES])
      .in("status", ["extracted", "duplicate", "committed"]);
  } else if (input.entityReview === "unapproved") {
    entityQuery = entityQuery.eq("approved", false)
      .in("entity_type", [...SUPPORTED_BATCH_ENTITY_TYPES])
      .in("status", ["extracted", "duplicate"]);
  } else if (input.entityReview === "uncertain") {
    entityQuery = entityQuery.or("status.eq.uncertain,entity_type.eq.unknown")
      .neq("status", "ignored")
      .neq("status", "failed")
      .neq("status", "committed");
  } else if (input.entityReview === "ignored") {
    entityQuery = entityQuery.eq("status", "ignored");
  }
  const { data: entities, error: entitiesError, count: entityCount } =
    await entityQuery.range(entityOffset, entityOffset + limit - 1);
  if (entitiesError) throw new Error(entitiesError.message);

  const entityCountQuery = (status: string, approved?: boolean) => {
    let query = supabase.from("batch_intake_entities")
      .select("id", { count: "exact", head: true })
      .eq("batch_intake_id", input.runId)
      .eq("status", status);
    if (approved !== undefined) query = query.eq("approved", approved);
    return query;
  };
  const [
    approvedEntitiesResult,
    unapprovedEntitiesResult,
    uncertainEntitiesResult,
    ignoredEntitiesResult,
  ] = await Promise.all([
    supabase.from("batch_intake_entities")
      .select("id", { count: "exact", head: true })
      .eq("batch_intake_id", input.runId)
      .eq("approved", true)
      .not("reviewed_at", "is", null)
      .in("entity_type", [...SUPPORTED_BATCH_ENTITY_TYPES])
      .in("status", ["extracted", "duplicate", "committed"]),
    supabase.from("batch_intake_entities")
      .select("id", { count: "exact", head: true })
      .eq("batch_intake_id", input.runId)
      .eq("approved", false)
      .in("entity_type", [...SUPPORTED_BATCH_ENTITY_TYPES])
      .in("status", ["extracted", "duplicate"]),
    supabase.from("batch_intake_entities")
      .select("id", { count: "exact", head: true })
      .eq("batch_intake_id", input.runId)
      .or("status.eq.uncertain,entity_type.eq.unknown")
      .neq("status", "ignored")
      .neq("status", "failed")
      .neq("status", "committed"),
    entityCountQuery("ignored"),
  ]);
  for (const result of [
    approvedEntitiesResult,
    unapprovedEntitiesResult,
    uncertainEntitiesResult,
    ignoredEntitiesResult,
  ]) {
    if (result.error) throw new Error(result.error.message);
  }

  return {
    run,
    jobs: jobs ?? [],
    items: items ?? [],
    entities: entities ?? [],
    totalItems: count ?? 0,
    totalEntities: entityCount ?? 0,
    entityReviewTotals: {
      approved: approvedEntitiesResult.count ?? 0,
      unapproved: unapprovedEntitiesResult.count ?? 0,
      uncertain: uncertainEntitiesResult.count ?? 0,
      ignored: ignoredEntitiesResult.count ?? 0,
    },
    offset,
    entityOffset,
    hasMore: offset + (items?.length ?? 0) < (count ?? 0),
    hasMoreEntities: entityOffset + (entities?.length ?? 0) < (entityCount ?? 0),
    leaseStale: ["processing", "committing"].includes(run.status as string) && (
      !run.worker_lease_at || Date.now() - new Date(run.worker_lease_at as string).getTime() > LEASE_STALE_MS
    ),
    stalled: ["processing", "committing"].includes(run.status as string) &&
      isBatchRunStalled(
        run.last_progress_at as string | null,
        Date.now(),
        AUTOMATIC_STALL_WARNING_SECONDS,
      ),
  };
}

export async function getBatchIntakeDiagnostics(input: {
  projectId: string;
  runId: string;
  offset: number;
  limit: number;
  brandJobId?: string;
  stage?: string;
  status?: string;
}) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("id")
    .eq("id", input.runId)
    .eq("project_id", input.projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;

  const limit = Math.min(1_000, Math.max(1, input.limit));
  const offset = Math.max(0, input.offset);
  let query = supabase
    .from("batch_intake_diagnostics")
    .select("id, brand_job_id, item_id, source_url, stage, status, started_at, finished_at, duration_ms, retry_count, progress, error, details, created_at", { count: "exact" })
    .eq("batch_intake_id", input.runId)
    .order("created_at", { ascending: false });
  if (input.brandJobId) query = query.eq("brand_job_id", input.brandJobId);
  if (input.stage) query = query.eq("stage", input.stage.slice(0, 80));
  if (input.status) query = query.eq("status", input.status.slice(0, 32));
  const { data, error, count } = await query.range(offset, offset + limit - 1);
  if (error) throw new Error(error.message);
  return {
    events: data ?? [],
    totalItems: count ?? 0,
    offset,
    hasMore: offset + (data?.length ?? 0) < (count ?? 0),
  };
}

async function claimWorker(runId: string, acceptedStatuses: string[]) {
  const supabase = getSupabaseAdmin();
  const token = randomUUID();
  const now = new Date();
  const staleBefore = new Date(now.getTime() - LEASE_STALE_MS).toISOString();
  const { data, error } = await supabase
    .from("batch_intake_runs")
    .update({
      worker_token: token,
      worker_lease_at: now.toISOString(),
      status: acceptedStatuses.includes("committing") ? "committing" : "processing",
      updated_at: now.toISOString(),
    })
    .eq("id", runId)
    .in("status", acceptedStatuses)
    .is("control_request", null)
    .is("deletion_requested_at", null)
    .or(`worker_lease_at.is.null,worker_lease_at.lt.${staleBefore}`)
    .select("id, project_id, name, status, worker_token, worker_lease_at")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data as BatchRunRow | null;
}

async function heartbeat(runId: string, token: string, values: Record<string, unknown> = {}) {
  const supabase = getSupabaseAdmin();
  const now = new Date().toISOString();
  const { error } = await supabase
    .from("batch_intake_runs")
    .update({ ...values, worker_lease_at: now, last_progress_at: now, updated_at: now })
    .eq("id", runId)
    .eq("worker_token", token);
  if (error) throw new Error(error.message);
}

async function keepWorkerLease(runId: string, token: string) {
  const supabase = getSupabaseAdmin();
  const { error } = await supabase
    .from("batch_intake_runs")
    .update({ worker_lease_at: new Date().toISOString() })
    .eq("id", runId)
    .eq("worker_token", token);
  if (error) throw new Error(error.message);
}

class BatchControlRequested extends Error {
  constructor(readonly control: "pause" | "stop") {
    super(`Batch Intake ${control} requested.`);
    this.name = "BatchControlRequested";
  }
}

class BatchTaskDeletionRequested extends Error {
  constructor() {
    super("Batch Intake task deletion requested.");
    this.name = "BatchTaskDeletionRequested";
  }
}

async function checkBatchControl(runId: string) {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("batch_intake_runs")
    .select("control_request, deletion_requested_at")
    .eq("id", runId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (data?.deletion_requested_at) throw new BatchTaskDeletionRequested();
  if (data?.control_request === "pause" || data?.control_request === "stop") {
    throw new BatchControlRequested(data.control_request);
  }
}

async function finalizeBatchIntakeDeletion(
  runId: string,
  projectId: string,
  token?: string,
): Promise<boolean> {
  const supabase = getSupabaseAdmin();
  await recordDiagnostic({
    batch_intake_id: runId,
    stage: "task_deletion",
    status: "completed",
    finished_at: new Date().toISOString(),
    details: { transferredRecordsPreserved: true },
  });
  let deletion = supabase
    .from("batch_intake_runs")
    .delete()
    .eq("id", runId)
    .eq("project_id", projectId)
    .not("deletion_requested_at", "is", null);
  if (token) deletion = deletion.eq("worker_token", token);
  const { data, error } = await deletion.select("id").maybeSingle();
  if (error) throw new Error(`Could not delete the Batch Intake task: ${error.message}`);
  if (!data) return false;
  if (!isServerlessBatchIntakeRuntime()) await removeBatchIntakeDiagnosticFile(runId);
  diagnosticRunNameCache.delete(runId);
  return true;
}

export async function finalizeBatchIntakeDeletionIfIdle(
  runId: string,
  projectId: string,
): Promise<{ deleted: boolean; pending: boolean }> {
  const supabase = getSupabaseAdmin();
  const { data: run, error } = await supabase
    .from("batch_intake_runs")
    .select("deletion_requested_at, worker_token, worker_lease_at")
    .eq("id", runId)
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!run?.deletion_requested_at) return { deleted: false, pending: false };
  const leaseFresh = Boolean(run.worker_token && run.worker_lease_at &&
    Date.now() - new Date(run.worker_lease_at as string).getTime() <= LEASE_STALE_MS);
  if (leaseFresh) return { deleted: false, pending: true };
  return {
    deleted: await finalizeBatchIntakeDeletion(runId, projectId),
    pending: false,
  };
}

export async function waitForBatchIntakeDeletion(runId: string, projectId: string): Promise<void> {
  const deadline = Date.now() + 150_000;
  while (Date.now() < deadline) {
    const result = await finalizeBatchIntakeDeletionIfIdle(runId, projectId);
    if (!result.pending) return;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}

async function finishBatchControl(
  runId: string,
  control: "pause" | "stop",
  token?: string,
) {
  const supabase = getSupabaseAdmin();
  const now = new Date().toISOString();
  const { data: currentRun, error: currentRunError } = await supabase
    .from("batch_intake_runs")
    .select("resume_stage")
    .eq("id", runId)
    .maybeSingle();
  if (currentRunError) throw new Error(currentRunError.message);
  if (control === "pause") {
    const { error: itemError } = await supabase
      .from("batch_intake_items")
      .update({ status: "queued" })
      .eq("batch_intake_id", runId)
      .eq("status", "extracting");
    if (itemError) throw new Error(itemError.message);
  } else {
    const { error: itemError } = await supabase
      .from("batch_intake_items")
      .update({ status: "stopped", error: "Stopped by user." })
      .eq("batch_intake_id", runId)
      .in("status", ["queued", "extracting"]);
    if (itemError) throw new Error(itemError.message);
  }

  if (currentRun?.resume_stage !== "transfer") {
    const jobStatuses = control === "pause"
      ? ["queued", "processing", "partial"]
      : ["queued", "processing", "partial", "paused"];
    const { error: jobError } = await supabase
      .from("batch_intake_brand_jobs")
      .update({
        status: control === "pause" ? "paused" : "stopped",
        active_stage: control === "pause" ? "paused" : "stopped",
        last_progress_at: now,
        completed_at: control === "stop" ? now : null,
      })
      .eq("batch_intake_id", runId)
      .in("status", jobStatuses);
    if (jobError) throw new Error(jobError.message);
  }

  let update = supabase
    .from("batch_intake_runs")
    .update({
      status: control === "pause" ? "paused" : "stopped",
      active_stage: control === "pause" ? "paused" : "stopped",
      current_brand_job_id: null,
      progress_message: control === "pause"
        ? "Paused at a safe checkpoint. Resume to continue from saved progress."
        : "Stopped at a safe checkpoint. Completed results and diagnostics are preserved.",
      error: null,
      completed_at: control === "stop" ? now : null,
      worker_token: null,
      worker_lease_at: null,
      control_request: control,
      resume_stage: control === "pause" ? undefined : null,
      last_progress_at: now,
    })
    .eq("id", runId);
  if (token) update = update.eq("worker_token", token);
  const { error: runError } = await update;
  if (runError) throw new Error(runError.message);
  await recordDiagnostic({
    batch_intake_id: runId,
    stage: "control",
    status: control === "pause" ? "paused" : "stopped",
    finished_at: now,
    progress: { workerReleased: true },
  });
}

export function abortBatchIntakeWorker(runId: string) {
  activeBatchWorkers.get(runId)?.abort();
}

export async function controlBatchIntake(
  runId: string,
  projectId: string,
  action: Exclude<BatchControlAction, "resume">,
) {
  const supabase = getSupabaseAdmin();
  const { data: run, error } = await supabase
    .from("batch_intake_runs")
    .select("id, status, worker_token, worker_lease_at, active_stage")
    .eq("id", runId)
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!run) return null;

  const workerLeaseFresh = Boolean(run.worker_token && run.worker_lease_at &&
    Date.now() - new Date(run.worker_lease_at as string).getTime() <= LEASE_STALE_MS);
  const transition = transitionBatchControl(run.status as string, action, workerLeaseFresh);
  if (!transition) {
    fail(`Cannot ${action} a Batch Intake task in ${String(run.status)} state.`);
  }
  const now = new Date().toISOString();
  const { data: updated, error: updateError } = await supabase
    .from("batch_intake_runs")
    .update({
      status: transition.status,
      control_request: transition.controlRequest,
      resume_stage: typeof run.active_stage === "string" && run.active_stage.startsWith("transfer")
        ? "transfer"
        : run.active_stage,
      worker_token: transition.settled ? null : run.worker_token,
      worker_lease_at: transition.settled ? null : run.worker_lease_at,
      active_stage: transition.settled ? transition.status : `waiting_to_${action}`,
      progress_message: transition.settled
        ? action === "pause" ? "Paused. Resume to continue from saved progress." : "Stopped. Completed results are preserved."
        : action === "pause" ? "Pause requested; finishing the current operation." : "Stop requested; cancelling at the next safe checkpoint.",
      last_progress_at: transition.settled ? now : undefined,
    })
    .eq("id", runId)
    .eq("project_id", projectId)
    .eq("status", run.status)
    .select("id")
    .maybeSingle();
  if (updateError) throw new Error(updateError.message);
  if (!updated) fail("The task changed state before the control request could be applied. Refresh and try again.");

  await recordDiagnostic({
    batch_intake_id: runId,
    stage: "control",
    status: "requested",
    progress: { action, settled: transition.settled },
  });
  if (action === "stop") abortBatchIntakeWorker(runId);
  if (transition.settled) await finishBatchControl(runId, action);
  return {
    scheduled: false,
    pending: !transition.settled,
    status: transition.status,
    controlRequest: action,
  };
}

export async function deleteBatchIntakeTask(runId: string, projectId: string) {
  const supabase = getSupabaseAdmin();
  const { data: run, error } = await supabase
    .from("batch_intake_runs")
    .select("id, status, worker_token, worker_lease_at, deletion_requested_at, committed_product_count")
    .eq("id", runId)
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!run) return null;

  const transferredProductsPreserved = Number(run.committed_product_count ?? 0);
  if (!run.deletion_requested_at) {
    const now = new Date().toISOString();
    const leaseFresh = Boolean(run.worker_token && run.worker_lease_at &&
      Date.now() - new Date(run.worker_lease_at as string).getTime() <= LEASE_STALE_MS);
    const { data: requested, error: requestError } = await supabase
      .from("batch_intake_runs")
      .update({
        deletion_requested_at: now,
        control_request: leaseFresh ? "stop" : null,
        active_stage: leaseFresh ? "deleting" : "deleted",
        progress_message: leaseFresh
          ? "Deletion requested; cancelling active work at its next safe checkpoint."
          : "Deleting task history and staged results.",
      })
      .eq("id", runId)
      .eq("project_id", projectId)
      .is("deletion_requested_at", null)
      .select("id")
      .maybeSingle();
    if (requestError) throw new Error(`Could not request Batch Intake task deletion: ${requestError.message}`);
    if (!requested) return deleteBatchIntakeTask(runId, projectId);

    await recordDiagnostic({
      batch_intake_id: runId,
      stage: "task_deletion",
      status: leaseFresh ? "requested" : "started",
      progress: { transferredProductsPreserved },
      details: { activeWorkCancelled: leaseFresh },
    });
    if (leaseFresh) abortBatchIntakeWorker(runId);
  }

  const result = await finalizeBatchIntakeDeletionIfIdle(runId, projectId);
  return {
    deleted: result.deleted,
    pending: result.pending,
    transferredProductsPreserved,
  };
}

async function releaseWorker(runId: string, token: string) {
  const supabase = getSupabaseAdmin();
  const { error } = await supabase
    .from("batch_intake_runs")
    .update({ worker_token: null, worker_lease_at: null, updated_at: new Date().toISOString() })
    .eq("id", runId)
    .eq("worker_token", token);
  if (error) throw new Error(error.message);
}

async function loadAllItems(runId: string): Promise<Array<{
  status: string;
  source_kinds: string[];
  approved: boolean;
  reviewed_at: string | null;
  needs_attention: boolean;
}>> {
  const supabase = getSupabaseAdmin();
  const output: Array<{
    status: string;
    source_kinds: string[];
    approved: boolean;
    reviewed_at: string | null;
    needs_attention: boolean;
  }> = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase
      .from("batch_intake_items")
      .select("status, source_kinds, approved, reviewed_at, needs_attention")
      .eq("batch_intake_id", runId)
      .order("id")
      .range(offset, offset + 499);
    if (error) throw new Error(error.message);
    output.push(...(data ?? []));
    if (!data || data.length < 500) return output;
  }
}

async function refreshRunCounts(runId: string, token: string) {
  const supabase = getSupabaseAdmin();
  const [items, jobsResult, entitiesResult] = await Promise.all([
    loadAllItems(runId),
    supabase.from("batch_intake_brand_jobs").select("status").eq("batch_intake_id", runId),
    supabase.from("batch_intake_entities").select("status, entity_type, approved, reviewed_at").eq("batch_intake_id", runId),
  ]);
  if (jobsResult.error) throw new Error(jobsResult.error.message);
  if (entitiesResult.error) throw new Error(entitiesResult.error.message);
  const totals = calculateBatchReviewTotals(items, jobsResult.data ?? []);
  const approvedCount = items.filter((item) =>
    item.approved && Boolean(item.reviewed_at) &&
    ["extracted", "duplicate", "committed"].includes(item.status),
  ).length;
  const entities = entitiesResult.data ?? [];
  const entityTotals = calculateBatchEntityReviewTotals(entities);
  await heartbeat(runId, token, {
    discovered_product_count: items.length,
    extracted_product_count: totals.productsExtracted,
    extracted_work_count: totals.productsExtracted,
    extracted_entity_count: entityTotals.extracted,
    uncertain_classification_count: entityTotals.uncertain,
    approved_entity_count: entityTotals.approved,
    committed_entity_count: entityTotals.committed,
    direct_product_count: totals.directProductProducts,
    category_product_count: totals.categoryDiscoveredProducts,
    brand_product_count: totals.brandImportProducts,
    source_overlap_product_count: totals.sourceOverlaps,
    duplicate_product_count: totals.duplicates,
    failed_product_count: totals.failed,
    attention_count: totals.needsAttention,
    approved_product_count: approvedCount,
    completed_brand_count: totals.brandsImported,
  });
  return { items, totals };
}

async function loadJobItems(runId: string, jobId: string): Promise<BatchItemRow[]> {
  const supabase = getSupabaseAdmin();
  const { data, error } = await supabase
    .from("batch_intake_items")
    .select("id, batch_intake_id, brand_job_id, identity_key, source_url, canonical_url, source_kinds, category_hints, status, attempt_count, approved, needs_attention, source_type, classification_confidence, classification_evidence, transfer_route")
    .eq("batch_intake_id", runId)
    .eq("brand_job_id", jobId)
    .order("created_at")
    .order("id");
  if (error) throw new Error(error.message);
  return (data ?? []) as BatchItemRow[];
}

async function addPreviouslyExtractedIdentities(
  runId: string,
  identityIndex: Awaited<ReturnType<typeof loadCatalogueIdentityIndex>>,
) {
  const supabase = getSupabaseAdmin();
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase
      .from("batch_intake_items")
      .select("source_url, canonical_url, status, extracted_data")
      .eq("batch_intake_id", runId)
      .in("status", ["extracted", "committed"])
      .order("id")
      .range(offset, offset + 499);
    if (error) throw new Error(error.message);
    for (const row of data ?? []) {
      const extracted = row.extracted_data as ExtractedProductData | null;
      if (!extracted?.name) continue;
      identityIndex.add({
        brand_id: null,
        brand_name: extracted.brandName,
        designer_name: extracted.designerName,
        name: extracted.name,
        category_name: extracted.sourceCategoryHint ?? extracted.categoryHint,
        source_url: row.source_url as string,
        canonical_url: row.canonical_url as string | null,
        alternate_urls: extracted.alternateUrls,
        redirect_url: extracted.resolvedUrl && extracted.resolvedUrl !== row.source_url
          ? extracted.resolvedUrl
          : null,
        description: extracted.description,
        materials: extracted.materials,
        dimensions: extracted.dimensions,
        images: extracted.imageUrls,
        primary_image_url: extracted.imageUrls[0] ?? null,
        identity_attributes: extracted.identityAttributes,
      });
    }
    if (!data || data.length < 500) return;
  }
}

async function persistCandidates(runId: string, jobId: string, candidates: CrawlCandidate[]) {
  const supabase = getSupabaseAdmin();
  const uniqueCandidates = new Map<string, {
    url: string;
    sourceKinds: Set<string>;
    categoryHints: Array<{ slug: string; name: string }>;
    sourceType: string;
    classificationConfidence: number;
    classificationEvidence: Set<string>;
    needsReview: boolean;
    transferRoute: "brand_import" | "global_catalogue";
  }>();
  for (const candidate of candidates) {
    const identityKey = productIdentityKey(candidate.url);
    const existing = uniqueCandidates.get(identityKey);
    if (existing) {
      existing.sourceKinds.add(candidate.sourceKind);
      existing.categoryHints = mergeHints(existing.categoryHints, candidate.categoryHints);
      existing.classificationEvidence = new Set([
        ...existing.classificationEvidence,
        ...candidate.classificationEvidence,
      ]);
      existing.needsReview = existing.needsReview || candidate.needsReview;
      if (candidate.classificationConfidence > existing.classificationConfidence) {
        existing.sourceType = candidate.sourceType;
        existing.classificationConfidence = candidate.classificationConfidence;
      }
      if (existing.transferRoute !== candidate.transferRoute) {
        existing.sourceType = "unknown";
        existing.transferRoute = "global_catalogue";
        existing.classificationConfidence = Math.min(existing.classificationConfidence, 0.49);
        existing.needsReview = true;
      }
    } else {
      uniqueCandidates.set(identityKey, {
        url: candidate.url,
        sourceKinds: new Set([candidate.sourceKind]),
        categoryHints: candidate.categoryHints,
        sourceType: candidate.sourceType,
        classificationConfidence: candidate.classificationConfidence,
        classificationEvidence: new Set(candidate.classificationEvidence),
        needsReview: candidate.needsReview,
        transferRoute: candidate.transferRoute,
      });
    }
  }

  const candidatesToPersist = [...uniqueCandidates.entries()];
  for (let offset = 0; offset < candidatesToPersist.length; offset += 100) {
    const batch = candidatesToPersist.slice(offset, offset + 100);
    const { data: existingRows, error: existingError } = await supabase
      .from("batch_intake_items")
      .select("id, identity_key, source_kinds, category_hints, source_type, classification_confidence, classification_evidence, transfer_route")
      .eq("batch_intake_id", runId)
      .in("identity_key", batch.map(([identityKey]) => identityKey));
    if (existingError) throw new Error(existingError.message);
    const existingByKey = new Map((existingRows ?? []).map((row) => [row.identity_key as string, row]));
    const inserts: Record<string, unknown>[] = [];
    for (const [identityKey, candidate] of batch) {
      const existing = existingByKey.get(identityKey);
      if (!existing) {
        inserts.push({
          batch_intake_id: runId,
          brand_job_id: jobId,
          identity_key: identityKey,
          source_url: candidate.url,
          source_kinds: [...candidate.sourceKinds],
          category_hints: candidate.categoryHints,
          source_type: candidate.sourceType,
          classification_confidence: candidate.classificationConfidence,
          classification_evidence: [...candidate.classificationEvidence],
          transfer_route: candidate.transferRoute,
          approved: false,
          reviewed_at: null,
          needs_attention: candidate.needsReview || candidate.sourceType === "unknown",
          attention_reasons: candidate.needsReview || candidate.sourceType === "unknown"
            ? ["The work source could not be classified confidently."]
            : [],
        });
        continue;
      }
      const sourceKinds = [...new Set([...(existing.source_kinds as string[]), ...candidate.sourceKinds])];
      const categoryHints = mergeHints(
        existing.category_hints as Array<{ slug: string; name: string }>,
        candidate.categoryHints,
      );
      const conflictingRoutes = existing.transfer_route !== candidate.transferRoute;
      const sourceType = conflictingRoutes
        ? "unknown"
        : candidate.classificationConfidence > Number(existing.classification_confidence ?? 0)
          ? candidate.sourceType
          : existing.source_type as string || candidate.sourceType;
      const { error } = await supabase
        .from("batch_intake_items")
        .update({
          source_kinds: sourceKinds,
          category_hints: categoryHints,
          source_type: sourceType,
          classification_confidence: conflictingRoutes
            ? Math.min(candidate.classificationConfidence, Number(existing.classification_confidence ?? 0), 0.49)
            : Math.max(candidate.classificationConfidence, Number(existing.classification_confidence ?? 0)),
          classification_evidence: [...new Set([
            ...(Array.isArray(existing.classification_evidence) ? existing.classification_evidence as string[] : []),
            ...candidate.classificationEvidence,
          ])],
          transfer_route: conflictingRoutes ? "global_catalogue" : candidate.transferRoute,
          ...(sourceType === "unknown" || candidate.needsReview || conflictingRoutes
            ? {
                approved: false,
                needs_attention: true,
                attention_reasons: ["Source type is uncertain or conflicting; review before transfer."],
              }
            : {}),
        })
        .eq("id", existing.id);
      if (error) throw new Error(error.message);
    }
    if (inserts.length > 0) {
      const { error } = await supabase
        .from("batch_intake_items")
        .upsert(inserts, { onConflict: "batch_intake_id,identity_key", ignoreDuplicates: true });
      if (error) throw new Error(error.message);
    }
  }
}

async function discoverSource(
  job: BrandJobRow,
  source: BatchSourceLink,
  onProgress: (message: string, stage?: string) => Promise<void>,
  signal: AbortSignal,
  continuationUrl?: string,
  continuationProfileUrls: string[] = [],
  canSchedule: () => boolean = () => true,
) {
  const candidates: CrawlCandidate[] = [];
  if (signal.aborted) throw new Error("Brand discovery was cancelled.");
  try {
    const signals = await withOperationTimeout(
      (pageSignal) => fetchPageSignals(source.url, pageSignal),
      DISCOVERY_TIMEOUT_MS,
      `Source page timed out after ${DISCOVERY_TIMEOUT_MS / 1000} seconds.`,
      signal,
    ).catch((error: unknown) => {
      if (signal.aborted) throw error;
      return null;
    });
    if (!signals) {
      return {
        candidates,
        result: { status: "failed", error: "Could not read page evidence for source classification." },
      };
    }
    const classificationStartedAt = new Date().toISOString();
    const classificationStarted = Date.now();
    const classification = classifyBatchIntakeSource(source.url, signals);
    const discoveryStage = classification.type === "manufacturer_brand"
      ? "brand_discovery"
      : classification.type === "individual_product_work"
        ? "product_extraction"
        : classification.type === "unknown"
          ? "review"
          : classification.type === "directory" || classification.type === "association" ||
              classification.type === "designer" || classification.type === "artist_artisan" ||
              classification.type === "workshop" || classification.type === "marketplace"
            ? "entity_discovery"
            : "category_discovery";
    await recordDiagnostic({
      batch_intake_id: job.batch_intake_id,
      brand_job_id: job.id,
      source_url: source.url,
      stage: "classification",
      status: classification.needsReview ? "review" : "completed",
      started_at: classificationStartedAt,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - classificationStarted,
      details: {
        sourceType: classification.type,
        confidence: classification.confidence,
        evidence: classification.evidence,
        selectedPipeline: classification.selectedPipeline,
      },
    });
    await onProgress(
      `Classified ${source.url} as ${classification.type.replace(/_/g, " ")}.`,
      discoveryStage,
    );

    if (STAGED_ENTITY_TYPES.has(classification.type as BatchEntityType) || classification.needsReview) {
      await checkBatchControl(job.batch_intake_id);
      await withDiagnostic({
        batch_intake_id: job.batch_intake_id,
        brand_job_id: job.id,
        source_url: source.url,
        stage: "entity_discovery",
        details: { entityType: classification.type },
      }, () => stageEntity({
          runId: job.batch_intake_id,
          jobId: job.id,
          url: source.url,
          signals,
          classification,
          status: classification.needsReview ? "uncertain" : "extracted",
        }));
    }

    let relatedEntityCount = 0;
    let relatedEntityFailureCount = 0;
    let relatedEntityContinuationUrls: string[] = [];
    let listingPageFailureCount = 0;
    const listingPages = [signals];
    let nextPageUrl: string | null = null;
    if (["directory", "association", "gallery_curator"].includes(classification.type)) {
      const listingSourceType = classification.type as "directory" | "association" | "gallery_curator";
      const pageQueue: string[] = [];
      const queuedPageKeys = new Set<string>();
      const enqueuePage = (url: string | null, prioritize = false) => {
        if (!url) return;
        const key = normalizedIdentityUrl(url) ?? url;
        if (queuedPageKeys.has(key)) return;
        queuedPageKeys.add(key);
        if (prioritize) pageQueue.unshift(url);
        else pageQueue.push(url);
      };
      enqueuePage(continuationUrl ?? null);
      if (!continuationUrl) {
        enqueuePage(nextBatchListingPageUrl(signals.links, source.url));
      }
      if (!isBatchEntityListingPageUrl(source.url, listingSourceType)) {
        for (const link of extractBatchEntityListingLinks(
          signals.links,
          source.url,
          listingSourceType,
          5,
        )) enqueuePage(link.url);
      }
      while (pageQueue.length > 0 && listingPages.length < 5 && canSchedule()) {
        await checkBatchControl(job.batch_intake_id);
        const pageUrl = pageQueue.shift()!;
        let pageSignals: Awaited<ReturnType<typeof fetchPageSignals>>;
        try {
          pageSignals = await withDiagnostic({
            batch_intake_id: job.batch_intake_id,
            brand_job_id: job.id,
            source_url: pageUrl,
            stage: listingSourceType === "gallery_curator" ? "category_discovery" : "entity_discovery",
            details: { listingPage: true, sourceType: listingSourceType, parentSourceUrl: source.url },
          }, () => withOperationTimeout(
            (pageSignal) => fetchPageSignals(pageUrl, pageSignal),
            DISCOVERY_TIMEOUT_MS,
            `Listing page timed out after ${DISCOVERY_TIMEOUT_MS / 1000} seconds.`,
            signal,
          ));
        } catch (error) {
          if (error instanceof BatchControlRequested || error instanceof BatchTaskDeletionRequested) throw error;
          if (signal.aborted) throw error;
          listingPageFailureCount++;
          continue;
        }
        listingPages.push(pageSignals);
        const pageFinalUrl = pageSignals.finalUrl || pageUrl;
        enqueuePage(nextBatchListingPageUrl(pageSignals.links, pageFinalUrl), true);
        for (const link of extractBatchEntityListingLinks(
          pageSignals.links,
          pageFinalUrl,
          listingSourceType,
          5,
        )) enqueuePage(link.url);
      }
      nextPageUrl = pageQueue[0] ?? null;
      const discoveredRelatedLinks = extractBatchEntityProfileLinks(
        listingPages.map((pageSignals) => pageSignals.links),
        source.url,
        500,
        { allowExternal: ["directory", "association"].includes(classification.type) },
      );
      const relatedLinkMap = new Map<string, { url: string; text: string }>();
      for (const link of continuationProfileUrls.map((url) => ({ url, text: "Saved profile continuation" }))) {
        relatedLinkMap.set(normalizedIdentityUrl(link.url) ?? link.url, link);
      }
      for (const link of discoveredRelatedLinks) {
        const key = normalizedIdentityUrl(link.url) ?? link.url;
        if (!relatedLinkMap.has(key)) relatedLinkMap.set(key, link);
      }
      const relatedLinks = [...relatedLinkMap.values()];
      await recordDiagnostic({
        batch_intake_id: job.batch_intake_id,
        brand_job_id: job.id,
        source_url: source.url,
        stage: "entity_discovery",
        status: "completed",
        progress: {
          listingPagesProcessed: listingPages.length,
          discoveredProfileLinks: relatedLinks.length,
          listingPageFailures: listingPageFailureCount,
        },
        details: {
          sourceType: listingSourceType,
          selectedPipeline: classification.selectedPipeline,
          hasContinuation: Boolean(nextPageUrl),
        },
      });
      let relatedLinksScheduled = 0;
      await runPool(relatedLinks, 4, async (link) => {
        relatedLinksScheduled++;
        if (signal.aborted) return;
        try {
          await checkBatchControl(job.batch_intake_id);
          const childSignals = await withOperationTimeout(
            (childSignal) => fetchPageSignals(link.url, childSignal),
            DISCOVERY_TIMEOUT_MS,
            `Profile page timed out after ${DISCOVERY_TIMEOUT_MS / 1000} seconds.`,
            signal,
          );
          const childClassification = classifyBatchIntakeSource(link.url, childSignals);
          const relationshipType = listingSourceType === "gallery_curator"
            ? "represented_by" as const
            : "member_of" as const;
          await recordDiagnostic({
            batch_intake_id: job.batch_intake_id,
            brand_job_id: job.id,
            source_url: link.url,
            stage: "classification",
            status: childClassification.needsReview ? "review" : "completed",
            details: {
              sourceType: childClassification.type,
              confidence: childClassification.confidence,
              evidence: childClassification.evidence,
              selectedPipeline: childClassification.selectedPipeline,
              parentSourceUrl: source.url,
            },
          });
          if (!STAGED_ENTITY_TYPES.has(childClassification.type as BatchEntityType) &&
              !childClassification.needsReview) return;
          await checkBatchControl(job.batch_intake_id);
          const entityStartedAt = new Date().toISOString();
          const entityStarted = Date.now();
          await recordDiagnostic({
            batch_intake_id: job.batch_intake_id,
            brand_job_id: job.id,
            source_url: link.url,
            stage: "entity_discovery",
            status: "started",
            started_at: entityStartedAt,
            details: { entityType: childClassification.type, parentSourceUrl: source.url },
          });
          await stageEntity({
            runId: job.batch_intake_id,
            jobId: job.id,
            url: link.url,
            signals: childSignals,
            classification: childClassification,
            parentSourceUrl: source.url,
            relationshipType,
            status: childClassification.needsReview ? "uncertain" : "extracted",
          });
          await recordDiagnostic({
            batch_intake_id: job.batch_intake_id,
            brand_job_id: job.id,
            source_url: link.url,
            stage: "entity_discovery",
            status: "completed",
            started_at: entityStartedAt,
            finished_at: new Date().toISOString(),
            duration_ms: Date.now() - entityStarted,
            details: {
              entityType: childClassification.type,
              parentSourceUrl: source.url,
              classificationConfidence: childClassification.confidence,
              classificationEvidence: childClassification.evidence,
            },
          });
          relatedEntityCount++;
        } catch (error) {
          if (error instanceof BatchControlRequested || error instanceof BatchTaskDeletionRequested) throw error;
          if (signal.aborted) throw error;
          relatedEntityFailureCount++;
          await recordDiagnostic({
            batch_intake_id: job.batch_intake_id,
            brand_job_id: job.id,
            source_url: link.url,
            stage: "entity_discovery",
            status: /timed?\s*out|timeout/i.test(errorText(error)) ? "timeout" : "failed",
            error: errorText(error).slice(0, 1_000),
            details: { parentSourceUrl: source.url },
          });
        }
      }, async () => !signal.aborted && canSchedule());
      relatedEntityContinuationUrls = relatedLinks
        .slice(relatedLinksScheduled)
        .map((link) => link.url);
      await recordDiagnostic({
        batch_intake_id: job.batch_intake_id,
        brand_job_id: job.id,
        source_url: source.url,
        stage: "entity_discovery",
        status: relatedEntityContinuationUrls.length ? "partial" : "completed",
        progress: {
          relatedEntitiesStaged: relatedEntityCount,
          relatedEntityFailures: relatedEntityFailureCount,
          continuationProfiles: relatedEntityContinuationUrls.length,
        },
        details: { sourceType: listingSourceType },
      });
    }

    if (classification.type === "gallery_curator") {
      const workLinks = extractBatchGalleryWorkLinks(
        listingPages.map((pageSignals) => pageSignals.links),
        source.url,
      );
      for (const workLink of workLinks) {
        const workClassification = classifyBatchIntakeSource(workLink.url);
        if (workClassification.type !== "individual_product_work") continue;
        candidates.push({
          url: workLink.url,
          sourceKind: "product",
          categoryHints: [],
          sourceType: workClassification.type,
          classificationConfidence: workClassification.confidence,
          classificationEvidence: workClassification.evidence,
          needsReview: workClassification.needsReview,
          transferRoute: resolveBatchTransferRoute({
            sourceType: workClassification.type,
            groupSourceType: classification.type,
            needsReview: workClassification.needsReview,
          }),
        });
      }
      await recordDiagnostic({
        batch_intake_id: job.batch_intake_id,
        brand_job_id: job.id,
        source_url: source.url,
        stage: "category_discovery",
        status: "completed",
        progress: { discoveredWorkLinks: candidates.length },
        details: { selectedPipeline: classification.selectedPipeline },
      });
    }

    if (source.kind === "product") {
      const transferRoute = resolveBatchTransferRoute({
        sourceType: classification.type,
        groupSourceType: typeof job.source_type === "string" ? job.source_type : null,
        needsReview: classification.needsReview,
      });
      candidates.push({
        url: source.url,
        sourceKind: "product",
        categoryHints: [],
        sourceType: classification.type,
        classificationConfidence: classification.confidence,
        classificationEvidence: classification.evidence,
        needsReview: classification.needsReview,
        transferRoute,
      });
      return {
        candidates,
        result: {
          status: "complete",
          candidateCount: 1,
          classification,
          relatedEntityCount,
        },
      };
    }

    if (classification.needsReview || classification.type === "unknown") {
      const hasContinuation = Boolean(nextPageUrl) || relatedEntityContinuationUrls.length > 0;
      return {
        candidates,
        result: {
          status: hasContinuation ? "partial" : "complete",
          ...(hasContinuation
            ? { error: "Entity discovery has saved continuation work for a later batch." }
            : {}),
          candidateCount: 0,
          classification,
          relatedEntityCount,
          listingPagesProcessed: listingPages.length,
          continuationUrl: nextPageUrl ?? undefined,
          relatedEntityContinuationUrls,
        },
      };
    }

    if (["directory", "association"].includes(classification.type)) {
      const discoveryErrors = [
        listingPageFailureCount ? `${listingPageFailureCount} entity listing page(s) failed to load.` : null,
        relatedEntityFailureCount ? `${relatedEntityFailureCount} related entity page(s) failed.` : null,
        nextPageUrl ? "Directory pagination continues; saved continuation will process remaining pages." : null,
        relatedEntityContinuationUrls.length
          ? `${relatedEntityContinuationUrls.length} related profile page(s) remain queued for continuation.`
          : null,
      ].filter(Boolean);
      return {
        candidates,
        result: {
          status: discoveryErrors.length > 0 ? "partial" : "complete",
          ...(discoveryErrors.length ? { error: discoveryErrors.join("; ") } : {}),
          candidateCount: 0,
          classification,
          relatedEntityCount,
          relatedEntityFailures: relatedEntityFailureCount,
          listingPagesProcessed: listingPages.length,
          continuationUrl: nextPageUrl ?? undefined,
          relatedEntityContinuationUrls,
        },
      };
    }

    if (classification.type === "gallery_curator") {
      const discoveryErrors = [
        listingPageFailureCount ? `${listingPageFailureCount} artwork listing page(s) failed to load.` : null,
        relatedEntityFailureCount ? `${relatedEntityFailureCount} creator profile page(s) failed.` : null,
        nextPageUrl ? "Gallery pagination continues; saved continuation will process remaining pages." : null,
        relatedEntityContinuationUrls.length
          ? `${relatedEntityContinuationUrls.length} creator profile page(s) remain queued for continuation.`
          : null,
      ].filter(Boolean);
      return {
        candidates,
        result: {
          status: discoveryErrors.length ? "partial" : "complete",
          ...(discoveryErrors.length ? { error: discoveryErrors.join("; ") } : {}),
          candidateCount: candidates.length,
          classification,
          relatedEntityCount,
          relatedEntityFailures: relatedEntityFailureCount,
          listingPagesProcessed: listingPages.length,
          continuationUrl: nextPageUrl ?? undefined,
          relatedEntityContinuationUrls,
        },
      };
    }

    await onProgress(`Discovering ${classification.type.replace(/_/g, " ")} sources at ${source.url}`, discoveryStage);
    const crawlProgressUpdates: Promise<void>[] = [];
    let crawlProgressError: unknown = null;
    const crawl = await crawlBrandCatalogue(
      source.url,
      signals,
      (message) => {
        crawlProgressUpdates.push(onProgress(message, discoveryStage).catch((error: unknown) => {
          crawlProgressError ??= error;
        }));
      },
      {
        maxProducts: 5000,
        maxCollections: 60,
        renderedListingFetcher: renderCatalogueListings,
        signal,
      },
    );
    await Promise.all(crawlProgressUpdates);
    if (crawlProgressError) throw crawlProgressError;
    if (signal.aborted) throw new Error("Brand discovery was cancelled.");

    let productUrls = crawl.productUrls;
    if (source.kind === "collection") {
      const sourceIdentity = normalizedIdentityUrl(source.url);
      const coverage = crawl.categoryCoverage.find((entry) =>
        normalizedIdentityUrl(entry.url) === sourceIdentity,
      );
      if (!coverage) {
        return {
          candidates,
          result: {
            status: "failed",
            error: "The submitted collection URL did not produce verified category-page coverage.",
          },
        };
      }
      productUrls = coverage.productUrls;
    }

    for (const url of productUrls) {
      candidates.push({
        url,
        sourceKind: source.kind,
        categoryHints: hintsForUrl(crawl.categoryHintsByProduct, url),
        sourceType: classification.type,
        classificationConfidence: classification.confidence,
        classificationEvidence: classification.evidence,
        needsReview: classification.needsReview,
        transferRoute: resolveBatchTransferRoute({
          sourceType: classification.type,
          groupSourceType: typeof job.source_type === "string" ? job.source_type : null,
          needsReview: classification.needsReview,
        }),
      });
    }
    const coverageToVerify = source.kind === "collection"
      ? crawl.categoryCoverage.filter((entry) => normalizedIdentityUrl(entry.url) === normalizedIdentityUrl(source.url))
      : crawl.categoryCoverage;
    const unresolvedCategories = coverageToVerify.filter((entry) =>
      entry.discoveryStatus !== "verified" || entry.truncated,
    );
    const incomplete = crawl.stats.truncated || unresolvedCategories.length > 0 || Boolean(nextPageUrl) ||
      relatedEntityContinuationUrls.length > 0 ||
      listingPageFailureCount > 0 || relatedEntityFailureCount > 0 ||
      (source.kind === "brand" &&
        classification.type === "manufacturer_brand" &&
        productUrls.length === 0);
    const paginationOnly = (Boolean(nextPageUrl) || relatedEntityContinuationUrls.length > 0) &&
      !crawl.stats.truncated &&
      unresolvedCategories.length === 0 &&
      listingPageFailureCount === 0 &&
      relatedEntityFailureCount === 0 &&
      !(source.kind === "brand" &&
        classification.type === "manufacturer_brand" &&
        productUrls.length === 0);
    return {
      candidates,
      result: incomplete
        ? {
            status: paginationOnly || relatedEntityCount > 0 ? "partial" : "failed",
            error: [
              crawl.stats.truncated
                ? `Discovery was truncated${crawl.stats.truncationReasons.length ? `: ${crawl.stats.truncationReasons.join("; ")}` : "."}`
                : null,
              unresolvedCategories.length
                ? `${unresolvedCategories.length} category page(s) were not fully verified`
                : null,
              nextPageUrl
                ? "Directory or gallery pagination continues; saved continuation will process remaining pages."
                : null,
              relatedEntityContinuationUrls.length
                ? `${relatedEntityContinuationUrls.length} related profile page(s) remain queued for continuation.`
                : null,
              listingPageFailureCount
                ? `${listingPageFailureCount} entity listing page(s) failed to load`
                : null,
              relatedEntityFailureCount
                ? `${relatedEntityFailureCount} related entity page(s) failed`
                : null,
              source.kind === "brand" &&
                classification.type === "manufacturer_brand" &&
                productUrls.length === 0
                ? "No individual product URLs were discovered"
                : null,
            ].filter(Boolean).join("; "),
            candidateCount: candidates.length,
            classification,
            relatedEntityCount,
            relatedEntityFailures: relatedEntityFailureCount,
            listingPagesProcessed: listingPages.length,
            continuationUrl: nextPageUrl ?? undefined,
            relatedEntityContinuationUrls,
          }
        : {
            status: "complete",
            candidateCount: candidates.length,
            classification,
            relatedEntityCount,
            relatedEntityFailures: relatedEntityFailureCount,
            listingPagesProcessed: listingPages.length,
            continuationUrl: nextPageUrl ?? undefined,
            relatedEntityContinuationUrls,
          },
    };
  } catch (error) {
    if (error instanceof BatchControlRequested || error instanceof BatchTaskDeletionRequested) throw error;
    return {
      candidates,
      result: { status: "failed", error: errorText(error).slice(0, 2_000) },
    };
  }
}

async function extractCandidate(
  runId: string,
  job: BrandJobRow,
  item: BatchItemRow,
  identityIndex: Awaited<ReturnType<typeof loadCatalogueIdentityIndex>>,
  withIdentityLock: <T>(callback: () => Promise<T>) => Promise<T>,
  token: string,
  signal: AbortSignal,
) {
  const supabase = getSupabaseAdmin();
  let extracted: ExtractedProductData | null = null;
  let attempt = Number(item.attempt_count ?? 0);
  try {
    for (attempt += 1; attempt <= Number(item.attempt_count ?? 0) + MAX_EXTRACTION_ATTEMPTS; attempt++) {
      const { error: startError } = await supabase
        .from("batch_intake_items")
        .update({ status: "extracting", attempt_count: attempt, error: null })
        .eq("id", item.id);
      if (startError) throw new Error(startError.message);
      await heartbeat(runId, token, {
        active_stage: "product_extraction",
        current_brand_job_id: job.id,
        progress_message: `Extracting ${item.source_url} for ${job.brand_name}.`,
      });
      try {
        extracted = await withDiagnostic({
          batch_intake_id: runId,
          brand_job_id: job.id,
          item_id: item.id,
          source_url: item.source_url,
          stage: "product_extraction",
          retry_count: attempt - Number(item.attempt_count ?? 0) - 1,
          progress: { attempt, maxAttempts: Number(item.attempt_count ?? 0) + MAX_EXTRACTION_ATTEMPTS },
        }, async () => {
          const result = await withOperationTimeout(
            (operationSignal) => extractProductFromUrl(item.source_url, null, operationSignal),
            EXTRACTION_TIMEOUT_MS,
            `Product extraction timed out after ${EXTRACTION_TIMEOUT_MS / 1000} seconds.`,
            signal,
          );
          if (!result.name?.trim()) throw new Error("The page did not identify an individual product.");
          return result;
        });
        break;
      } catch (error) {
        const reason = errorText(error);
        const nextAttempt = attempt < Number(item.attempt_count ?? 0) + MAX_EXTRACTION_ATTEMPTS;
        if (signal.aborted || !nextAttempt || !shouldRetryBatchFailure(reason, attempt - Number(item.attempt_count ?? 0), MAX_EXTRACTION_ATTEMPTS)) {
          throw error;
        }
        await recordDiagnostic({
          batch_intake_id: runId,
          brand_job_id: job.id,
          item_id: item.id,
          source_url: item.source_url,
          stage: "product_extraction",
          status: "retrying",
          retry_count: attempt - Number(item.attempt_count ?? 0),
          error: reason,
          details: { nextAttempt: attempt + 1 },
        });
        await heartbeat(runId, token, {
          active_stage: "product_extraction",
          current_brand_job_id: job.id,
          progress_message: `Retrying a transient extraction failure for ${job.brand_name} (${attempt + 1}/${Number(item.attempt_count ?? 0) + MAX_EXTRACTION_ATTEMPTS}).`,
        });
        await new Promise((resolve) => setTimeout(resolve, Math.min(1_000 * (2 ** (attempt - Number(item.attempt_count ?? 0) - 1)), 4_000)));
      }
    }

    const product = extracted;
    if (!product) throw new Error("Product extraction finished without a result.");

    const urlHints = Array.isArray(item.category_hints) ? item.category_hints : [];
    const categoryHint = resolveProductCategoryHint(
      item.source_url,
      product.categoryHint,
      urlHints,
      product.name,
      product.categoryHintSource === "source",
      product.categoryHintSource === "model_verified",
    );
    const extractedData: ExtractedProductData = {
      ...product,
      brandName: item.transfer_route === "brand_import"
        ? product.brandName?.trim() || job.brand_name
        : null,
      categoryHint: categoryHint?.slug ?? product.categoryHint,
      sourceCategoryHint: categoryHint?.name ?? product.sourceCategoryHint ?? null,
    };
    const canonicalUrl = product.canonicalUrl ?? product.resolvedUrl ?? null;
    const identity: ProductIdentityRecord = {
      brand_id: null,
      brand_name: extractedData.brandName ?? null,
      designer_name: product.designerName ?? null,
      name: product.name,
      category_name: categoryHint?.name ?? null,
      source_url: item.source_url,
      canonical_url: canonicalUrl,
      alternate_urls: product.alternateUrls,
      redirect_url: product.resolvedUrl !== item.source_url ? product.resolvedUrl : null,
      description: product.description ?? null,
      materials: product.materials ?? null,
      dimensions: product.dimensions ?? null,
      images: product.imageUrls ?? [],
      primary_image_url: product.imageUrls?.[0] ?? null,
      identity_attributes: product.identityAttributes,
    };
    await withIdentityLock(async () => {
      const { candidate, reviewCandidate } = await withDiagnostic({
        batch_intake_id: runId,
        brand_job_id: job.id,
        item_id: item.id,
        source_url: item.source_url,
        stage: "duplicate_detection",
        retry_count: attempt - Number(item.attempt_count ?? 0),
      }, async () => {
        const identityCandidates = identityIndex.findCandidates(identity);
        return {
          candidate: identityCandidates.find(({ resolution }) => resolution.decision === "auto_merge"),
          reviewCandidate: identityCandidates.find(({ resolution }) =>
            resolution.decision === "review" || resolution.decision === "related_variant"),
        };
      });
      const attentionReasons: string[] = [];
      if (!(product.imageUrls?.length)) attentionReasons.push("No product image was found.");
      if (!categoryHint) attentionReasons.push("Product category needs review.");
      if (reviewCandidate) attentionReasons.push(reviewCandidate.resolution.reason);
      if (item.source_type === "unknown") {
        attentionReasons.push("The source type is uncertain; verify the work before moving it.");
      }
      await withDiagnostic({
        batch_intake_id: runId,
        brand_job_id: job.id,
        item_id: item.id,
        source_url: item.source_url,
        stage: "staging",
        retry_count: attempt - Number(item.attempt_count ?? 0),
        details: { productName: product.name, duplicate: Boolean(candidate), category: categoryHint?.name ?? null },
      }, async () => {
        const { error: updateError } = await supabase
          .from("batch_intake_items")
          .update({
            status: candidate ? "duplicate" : "extracted",
            canonical_url: canonicalUrl,
            extracted_data: extractedData,
            duplicate_of_catalogue_product_id: candidate?.product.id ?? null,
            needs_attention: attentionReasons.length > 0,
            attention_reasons: attentionReasons,
            error: null,
          })
          .eq("id", item.id);
        if (updateError) throw new Error(updateError.message);
        if (!candidate) identityIndex.add(identity);
      });
    });
  } catch (error) {
    const stopped = signal.aborted || (error instanceof Error && error.name === "AbortError");
    const message = errorText(error).slice(0, 2_000);
    const { error: updateError } = await supabase
      .from("batch_intake_items")
      .update({
        status: stopped ? "stopped" : "failed",
        error: message,
        needs_attention: true,
        attention_reasons: [message.slice(0, 500)],
      })
      .eq("id", item.id);
    if (updateError) throw new Error(updateError.message);
    await recordDiagnostic({
      batch_intake_id: runId,
      brand_job_id: job.id,
      item_id: item.id,
      source_url: item.source_url,
      stage: "product_extraction",
      status: stopped ? "stopped" : /timed?\s*out|timeout/i.test(message) ? "timeout" : "failed",
      retry_count: attempt - Number(item.attempt_count ?? 0),
      error: message,
    });
  } finally {
    await heartbeat(runId, token, {
      active_stage: "product_extraction",
      current_brand_job_id: job.id,
    });
  }
}

export async function processBatchIntakeRun(runId: string): Promise<void> {
  const supabase = getSupabaseAdmin();
  const run = await claimWorker(runId, ["queued", "processing"]);
  if (!run) return;
  const token = run.worker_token as string;
  const controller = new AbortController();
  activeBatchWorkers.set(runId, controller);
  const deadline = Date.now() + MAX_WORKER_MS;
  const leaseTimer = setInterval(() => {
    void keepWorkerLease(runId, token).catch((error) => {
      console.error("Batch Intake worker lease refresh failed", { runId, error: errorText(error) });
    });
  }, 25_000);

  try {
    const { error: interruptedError } = await supabase
      .from("batch_intake_items")
      .update({ status: "queued" })
      .eq("batch_intake_id", runId)
      .eq("status", "extracting");
    if (interruptedError) throw new Error(interruptedError.message);

    const { data: jobs, error: jobsError } = await supabase
      .from("batch_intake_brand_jobs")
      .select("*")
      .eq("batch_intake_id", runId)
      .order("job_order");
    if (jobsError) throw new Error(jobsError.message);

    const identityIndex = await loadCatalogueIdentityIndex(supabase);
    await addPreviouslyExtractedIdentities(runId, identityIndex);
    let identityQueue = Promise.resolve();
    const withIdentityLock = async <T>(callback: () => Promise<T>): Promise<T> => {
      const previous = identityQueue;
      let release!: () => void;
      identityQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      try {
        return await callback();
      } finally {
        release();
      }
    };
    let remainingWork = false;
    let jobFailures = 0;
    await runPool(
      sortBatchBrandJobs((jobs ?? []) as BrandJobRow[]),
      BRAND_JOB_CONCURRENCY,
      async (job) => {
      await checkBatchControl(runId);
      if (Date.now() >= deadline - 15_000) {
        remainingWork = true;
        return;
      }
      const startedAt = new Date().toISOString();
      await recordDiagnostic({
        batch_intake_id: runId,
        brand_job_id: job.id,
        source_url: job.website_url,
        stage: "brand_job",
        status: "started",
        progress: { jobOrder: job.job_order, estimatedSize: job.estimated_size },
      });
      let currentJob: BrandJobRow = job;
      let discoveryError: string | null = null;
      let jobItems: BatchItemRow[] = [];
      try {
        const { error: jobStartError } = await supabase
          .from("batch_intake_brand_jobs")
          .update({
            status: "processing",
            active_stage: "brand_discovery",
            started_at: job.started_at ?? startedAt,
            last_progress_at: startedAt,
            attempt_count: Number(job.attempt_count ?? 0) + 1,
            completed_at: null,
            error: null,
          })
          .eq("id", job.id);
        if (jobStartError) throw new Error(jobStartError.message);
        await heartbeat(runId, token, {
          active_stage: "brand_discovery",
          current_brand_job_id: job.id,
          progress_message: `Discovering sources for ${job.brand_name}.`,
        });

        if (!currentJob.discovery_complete) {
          const homeSignals = await withOperationTimeout(
            (signal) => fetchPageSignals(currentJob.website_url, signal),
            DISCOVERY_TIMEOUT_MS,
            `Homepage signal fetch timed out after ${DISCOVERY_TIMEOUT_MS / 1000} seconds.`,
            controller.signal,
          ).catch(async (error: unknown) => {
            if (controller.signal.aborted) throw error;
            await recordDiagnostic({
              batch_intake_id: runId,
              brand_job_id: job.id,
              source_url: currentJob.website_url,
              stage: "brand_identity",
              status: "failed",
              error: errorText(error),
              details: { usingFallbackIdentity: true },
            });
            return null;
          });
          const homeClassification = homeSignals
            ? classifyBatchIntakeSource(currentJob.website_url, homeSignals)
            : null;
          if (homeClassification) {
            const { error: classificationError } = await supabase
              .from("batch_intake_brand_jobs")
              .update({
                source_type: homeClassification.type,
                classification_confidence: homeClassification.confidence,
                classification_evidence: homeClassification.evidence,
              })
              .eq("id", currentJob.id);
            if (classificationError) throw new Error(classificationError.message);
            currentJob = { ...currentJob, source_type: homeClassification.type };
          }
          if (homeClassification?.type === "manufacturer_brand" && !homeClassification.needsReview) {
            const resolvedName = await withDiagnostic({
              batch_intake_id: runId,
              brand_job_id: job.id,
              source_url: currentJob.website_url,
              stage: "brand_identity",
            }, () => withOperationTimeout(
              (signal) => resolveCanonicalBrandName(
                currentJob.website_url,
                homeSignals,
                (url) => fetchPageSignals(url, signal),
              ),
              DISCOVERY_TIMEOUT_MS,
              `Brand identity resolution timed out after ${DISCOVERY_TIMEOUT_MS / 1000} seconds.`,
              controller.signal,
            ));
            if (resolvedName && resolvedName !== currentJob.brand_name) {
              const { error: nameError } = await supabase
                .from("batch_intake_brand_jobs")
                .update({ brand_name: resolvedName })
                .eq("id", currentJob.id);
              if (nameError) throw new Error(nameError.message);
              currentJob = { ...currentJob, brand_name: resolvedName };
            }
          }
          const sourceResults = { ...(currentJob.source_results ?? {}) };
          for (const source of currentJob.source_links ?? []) {
            while (true) {
            await checkBatchControl(runId);
            const priorResult = sourceResults[source.url];
            if (priorResult?.status === "complete") break;
            const hasSavedContinuation = typeof priorResult?.continuationUrl === "string" ||
              Boolean(priorResult?.relatedEntityContinuationUrls?.length);
            const requestedRetry = Boolean(priorResult?.explicitRetryRequested &&
              shouldRunRequestedBatchDiscoveryRetry(
                priorResult.status,
                Number(priorResult.retryCount ?? 0),
                MAX_DISCOVERY_ATTEMPTS,
              ));
            if (!hasSavedContinuation && !requestedRetry && !canRetryBatchDiscovery(
              Number(priorResult?.retryCount ?? 0),
              MAX_DISCOVERY_ATTEMPTS,
              priorResult?.error,
            )) break;
            if (Date.now() >= deadline - 15_000) {
              remainingWork = true;
              break;
            }
            await heartbeat(runId, token, {
              active_stage: source.kind === "brand" ? "brand_discovery" : "category_discovery",
              current_brand_job_id: currentJob.id,
              progress_message: `Discovering ${source.kind} source for ${currentJob.brand_name}.`,
            });
            const { error: activeSourceError } = await supabase
              .from("batch_intake_brand_jobs")
              .update({
                active_stage: source.kind === "brand" ? "brand_discovery" : "category_discovery",
                current_source_url: source.url,
                last_progress_at: new Date().toISOString(),
              })
              .eq("id", currentJob.id);
            if (activeSourceError) throw new Error(activeSourceError.message);
            let discovered: Awaited<ReturnType<typeof discoverSource>>;
            try {
              discovered = await withDiagnostic({
                batch_intake_id: runId,
                brand_job_id: currentJob.id,
                source_url: source.url,
                stage: source.kind === "brand" ? "brand_discovery" : "category_discovery",
                retry_count: Number(priorResult?.retryCount ?? 0),
              }, () => discoverSource(
                  currentJob,
                  source,
                  async (message, stage) => {
                    const activeStage = stage ??
                      (source.kind === "brand" ? "brand_discovery" : "category_discovery");
                    await heartbeat(runId, token, {
                      active_stage: activeStage,
                      current_brand_job_id: currentJob.id,
                      progress_message: message,
                    });
                    const { error } = await supabase
                      .from("batch_intake_brand_jobs")
                      .update({
                        active_stage: activeStage,
                        current_source_url: source.url,
                        last_progress_at: new Date().toISOString(),
                      })
                      .eq("id", currentJob.id);
                    if (error) throw new Error(error.message);
                  },
                  controller.signal,
                  priorResult?.continuationUrl,
                  priorResult?.relatedEntityContinuationUrls ?? [],
                  () => Date.now() < deadline - 15_000,
                ));
            } catch (error) {
              if (error instanceof BatchControlRequested || controller.signal.aborted) throw error;
              discovered = {
                candidates: [],
                result: { status: "failed", error: errorText(error).slice(0, 2_000) },
              };
            }
            const sourceResult: BrandJobRow["source_results"][string] = {
              ...discovered.result,
              retryCount: Number(priorResult?.retryCount ?? 0) + 1,
            };
            if (sourceResult.status !== "complete") {
              await recordDiagnostic({
                batch_intake_id: runId,
                brand_job_id: currentJob.id,
                source_url: source.url,
                stage: source.kind === "brand" ? "brand_discovery" : "category_discovery",
                status: sourceResult.status,
                error: sourceResult.error ?? "Source discovery did not complete.",
                retry_count: sourceResult.retryCount,
                progress: {
                  candidates: discovered.candidates.length,
                  listingPages: sourceResult.listingPagesProcessed ?? 0,
                  relatedEntities: sourceResult.relatedEntityCount ?? 0,
                },
                details: {
                  continuationUrl: sourceResult.continuationUrl ?? null,
                  continuationProfiles: sourceResult.relatedEntityContinuationUrls?.length ?? 0,
                  sourceType: sourceResult.classification?.type ?? null,
                  confidence: sourceResult.classification?.confidence ?? null,
                  evidence: sourceResult.classification?.evidence ?? [],
                },
              });
            }
            await withDiagnostic({
              batch_intake_id: runId,
              brand_job_id: currentJob.id,
              source_url: source.url,
              stage: "staging",
              details: { candidateCount: discovered.candidates.length },
            }, () => persistCandidates(runId, currentJob.id, discovered.candidates));
            sourceResults[source.url] = sourceResult;
            const incompleteSources = (currentJob.source_links ?? []).some((link) =>
              sourceResults[link.url]?.status !== "complete",
            );
            jobItems = await loadJobItems(runId, currentJob.id);
            discoveryError = Object.values(sourceResults)
              .filter((sourceResult) => sourceResult.status !== "complete")
              .map((sourceResult) => sourceResult.error)
              .filter(Boolean)
              .join("; ")
              .slice(0, 2_000) || null;
            const { error: sourceUpdateError } = await supabase
              .from("batch_intake_brand_jobs")
              .update({
                source_results: sourceResults,
                discovery_complete: !incompleteSources,
                discovered_count: jobItems.length,
                active_stage: "product_extraction",
                current_source_url: null,
                error: discoveryError,
              })
              .eq("id", currentJob.id);
            if (sourceUpdateError) throw new Error(sourceUpdateError.message);
            currentJob = {
              ...currentJob,
              source_results: sourceResults,
              discovery_complete: !incompleteSources,
            };
            if (typeof sourceResult.continuationUrl === "string" ||
                sourceResult.relatedEntityContinuationUrls?.length) break;
          }
          }
        }

        jobItems = await loadJobItems(runId, currentJob.id);
        const pending = jobItems.filter((item) => item.status === "queued" || item.status === "failed");
        await heartbeat(runId, token, {
          active_stage: "product_extraction",
          current_brand_job_id: currentJob.id,
          progress_message: `Processing ${pending.length} product URL(s) for ${currentJob.brand_name}.`,
        });
        for (let offset = 0; offset < pending.length; offset += EXTRACTION_CHUNK_SIZE) {
          await checkBatchControl(runId);
          if (Date.now() >= deadline - 15_000) {
            remainingWork = true;
            break;
          }
          const chunk = pending.slice(offset, offset + EXTRACTION_CHUNK_SIZE);
          let lastControlCheck = 0;
          await runPool(
            chunk,
            EXTRACTION_CONCURRENCY,
            (item) => extractCandidate(
              runId,
              currentJob,
              item,
              identityIndex,
              withIdentityLock,
              token,
              controller.signal,
            ),
            async () => {
              if (controller.signal.aborted) return false;
              if (Date.now() - lastControlCheck >= 1_000) {
                await checkBatchControl(runId);
                lastControlCheck = Date.now();
              }
              return Date.now() < deadline - 15_000;
            },
          );
        }

        jobItems = await loadJobItems(runId, currentJob.id);
        const failedCount = jobItems.filter((item) => item.status === "failed").length;
        const waitingCount = jobItems.some((item) => item.status === "queued" || item.status === "extracting");
        const discoveryIncomplete = !currentJob.discovery_complete;
        const retryableDiscovery = hasRetryableDiscovery(currentJob);
        const extractedCount = jobItems.filter((item) => item.status === "extracted").length;
        const duplicateCount = jobItems.filter((item) => item.status === "duplicate").length;
        const { count: stagedEntityCount, error: stagedEntityError } = await supabase
          .from("batch_intake_entities")
          .select("id", { count: "exact", head: true })
          .eq("batch_intake_id", runId)
          .eq("brand_job_id", currentJob.id);
        if (stagedEntityError) throw new Error(stagedEntityError.message);
        const terminalFailure = discoveryIncomplete &&
          extractedCount + duplicateCount + (stagedEntityCount ?? 0) === 0;
        const jobStatus = waitingCount || retryableDiscovery || discoveryIncomplete || failedCount > 0
          ? terminalFailure && !waitingCount ? "failed" : "partial"
          : "complete";
        const { error: jobUpdateError } = await supabase
          .from("batch_intake_brand_jobs")
          .update({
            status: jobStatus,
            active_stage: jobStatus,
            extracted_count: extractedCount,
            duplicate_count: duplicateCount,
            failed_count: failedCount,
            error: discoveryError,
            last_progress_at: new Date().toISOString(),
            completed_at: jobStatus === "complete" ? new Date().toISOString() : null,
          })
          .eq("id", currentJob.id);
        if (jobUpdateError) throw new Error(jobUpdateError.message);
        if (jobStatus !== "complete") jobFailures += 1;
        if (waitingCount || retryableDiscovery) remainingWork = true;
        await recordDiagnostic({
          batch_intake_id: runId,
          brand_job_id: currentJob.id,
          source_url: currentJob.website_url,
          stage: "brand_job",
          status: jobStatus,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          duration_ms: Date.now() - Date.parse(startedAt),
          progress: {
            discovered: jobItems.length,
            extracted: extractedCount,
            duplicates: duplicateCount,
            failed: failedCount,
          },
          error: discoveryError,
        });
      } catch (error) {
        if (error instanceof BatchTaskDeletionRequested) throw error;
        if (error instanceof BatchControlRequested) {
          jobItems = await loadJobItems(runId, currentJob.id);
          const extractedCount = jobItems.filter((item) => item.status === "extracted").length;
          const duplicateCount = jobItems.filter((item) => item.status === "duplicate").length;
          const failedCount = jobItems.filter((item) => item.status === "failed").length;
          const hasCheckpointWork = jobItems.some((item) => ["queued", "extracting"].includes(item.status)) ||
            !currentJob.discovery_complete;
          const checkpointStatus = hasCheckpointWork || failedCount > 0 ? "partial" : "complete";
          const { error: checkpointError } = await supabase
            .from("batch_intake_brand_jobs")
            .update({
              status: checkpointStatus,
              active_stage: error.control === "pause" ? "paused" : "stopped",
              extracted_count: extractedCount,
              duplicate_count: duplicateCount,
              failed_count: failedCount,
              last_progress_at: new Date().toISOString(),
            })
            .eq("id", currentJob.id);
          if (checkpointError) throw new Error(checkpointError.message);
          await refreshRunCounts(runId, token);
          await recordDiagnostic({
            batch_intake_id: runId,
            brand_job_id: currentJob.id,
            source_url: currentJob.website_url,
            stage: "brand_job",
            status: error.control,
            finished_at: new Date().toISOString(),
            progress: {
              discovered: jobItems.length,
              extracted: extractedCount,
              duplicates: duplicateCount,
              failed: failedCount,
            },
          });
          throw error;
        }
        if (controller.signal.aborted) {
          try {
            await checkBatchControl(runId);
          } catch (controlError) {
            if (controlError instanceof BatchControlRequested ||
              controlError instanceof BatchTaskDeletionRequested) throw controlError;
          }
        }
        const message = errorText(error).slice(0, 2_000);
        discoveryError = [discoveryError, message].filter(Boolean).join("; ").slice(0, 2_000);
        jobItems = await loadJobItems(runId, currentJob.id);
        const extractedCount = jobItems.filter((item) => item.status === "extracted").length;
        const duplicateCount = jobItems.filter((item) => item.status === "duplicate").length;
        const failedCount = jobItems.filter((item) => item.status === "failed").length;
        const jobStatus = extractedCount + duplicateCount > 0 ? "partial" : "failed";
        const { error: jobUpdateError } = await supabase
          .from("batch_intake_brand_jobs")
          .update({
            status: jobStatus,
            active_stage: jobStatus,
            error: discoveryError,
            extracted_count: extractedCount,
            duplicate_count: duplicateCount,
            failed_count: failedCount,
            last_progress_at: new Date().toISOString(),
            completed_at: new Date().toISOString(),
          })
          .eq("id", currentJob.id);
        if (jobUpdateError) throw new Error(jobUpdateError.message);
        await recordDiagnostic({
          batch_intake_id: runId,
          brand_job_id: currentJob.id,
          source_url: currentJob.website_url,
          stage: "brand_job",
          status: jobStatus,
          started_at: startedAt,
          finished_at: new Date().toISOString(),
          duration_ms: Date.now() - Date.parse(startedAt),
          progress: { extracted: extractedCount, duplicates: duplicateCount, failed: failedCount },
          error: discoveryError,
        });
        jobFailures += 1;
      }
      await refreshRunCounts(runId, token);
      },
      async () => {
        if (controller.signal.aborted) return false;
        if (Date.now() >= deadline - 15_000) {
          remainingWork = true;
          return false;
        }
        try {
          await checkBatchControl(runId);
          return true;
        } catch (error) {
          controller.abort();
          throw error;
        }
      },
    );

    const { data: finalItems, error: finalItemsError } = await supabase
      .from("batch_intake_items")
      .select("status")
      .eq("batch_intake_id", runId);
    if (finalItemsError) throw new Error(finalItemsError.message);
    const { data: finalEntities, error: finalEntitiesError } = await supabase
      .from("batch_intake_entities")
      .select("status")
      .eq("batch_intake_id", runId);
    if (finalEntitiesError) throw new Error(finalEntitiesError.message);
    const { data: finalJobs, error: finalJobsError } = await supabase
      .from("batch_intake_brand_jobs")
      .select("status, discovery_complete, source_links, source_results")
      .eq("batch_intake_id", runId);
    if (finalJobsError) throw new Error(finalJobsError.message);
    const hasPending = (finalItems ?? []).some((item) => ["queued", "extracting"].includes(item.status as string)) ||
      (finalJobs ?? []).some((job) =>
        ["queued", "processing"].includes(job.status as string) ||
        hasRetryableDiscovery(job as BrandJobRow),
      );
    const hasReviewable = (finalItems ?? []).some((item) => ["extracted", "duplicate"].includes(item.status as string)) ||
      (finalEntities ?? []).some((entity) => ["extracted", "duplicate", "uncertain"].includes(entity.status as string));
    const hasFailures = (finalItems ?? []).some((item) => item.status === "failed") ||
      (finalEntities ?? []).some((entity) => entity.status === "failed") ||
      (finalJobs ?? []).some((job) => ["failed", "partial"].includes(job.status as string));
    const hasPartialJobs = (finalJobs ?? []).some((job) => job.status === "partial");
    await checkBatchControl(runId);
    const status = hasPending || remainingWork
      ? "queued"
      : hasReviewable && (hasFailures || jobFailures > 0)
        ? "partial"
        : hasReviewable
          ? "review"
          : hasPartialJobs
            ? "partial"
            : "failed";
    await refreshRunCounts(runId, token);
    const now = new Date().toISOString();
    const { data: finalized, error: finalizeError } = await supabase
      .from("batch_intake_runs")
      .update({
        status,
        active_stage: status,
        current_brand_job_id: null,
        progress_message: status === "queued"
        ? "Progress saved. Resume to continue processing."
        : status === "review"
          ? "Review extracted works and entities, confirm uncertain classifications, then approve what to move."
          : status === "partial"
              ? "Review saved results, continue discovery, or retry failed sources."
            : "No products were successfully extracted. Retry the failed sources.",
        error: hasFailures ? "Some sources or products need attention; see the brand and product diagnostics." : null,
        completed_at: status === "queued" ? null : now,
        worker_lease_at: now,
        last_progress_at: now,
        updated_at: now,
      })
      .eq("id", runId)
      .eq("worker_token", token)
      .is("control_request", null)
      .select("id")
      .maybeSingle();
    if (finalizeError) throw new Error(finalizeError.message);
    if (!finalized) {
      await checkBatchControl(runId);
      throw new Error("Batch Intake worker lease was lost before finalizing the run.");
    }
    await recordDiagnostic({
      batch_intake_id: runId,
      stage: "run",
      status,
      finished_at: now,
      progress: {
        completedBrands: (finalJobs ?? []).filter((job) => job.status === "complete").length,
        totalBrands: (finalJobs ?? []).length,
        pending: hasPending || remainingWork,
        failed: hasFailures,
      },
    }).catch((diagnosticError) => {
      console.error("Could not save final Batch Intake run diagnostics", {
        runId,
        error: errorText(diagnosticError),
      });
    });
  } catch (error) {
    if (error instanceof BatchTaskDeletionRequested) {
      await finalizeBatchIntakeDeletion(runId, run.project_id, token);
    } else if (error instanceof BatchControlRequested) {
      await finishBatchControl(runId, error.control, token);
    } else {
      let control: "pause" | "stop" | null = null;
      try {
        await checkBatchControl(runId);
      } catch (controlError) {
        if (controlError instanceof BatchControlRequested) control = controlError.control;
        else throw controlError;
      }
      if (control) {
        await finishBatchControl(runId, control, token);
      } else {
        const message = errorText(error).slice(0, 2_000);
        await heartbeat(runId, token, {
          status: "failed",
          active_stage: "failed",
          error: message,
          progress_message: "Processing stopped. Retry to resume from saved progress.",
          completed_at: new Date().toISOString(),
        }).catch(() => undefined);
        await recordDiagnostic({
          batch_intake_id: runId,
          stage: "run",
          status: "failed",
          finished_at: new Date().toISOString(),
          error: message,
        }).catch((diagnosticError) => {
          console.error("Could not save Batch Intake failure diagnostics", {
            runId,
            error: errorText(diagnosticError),
          });
        });
      }
    }
  } finally {
    clearInterval(leaseTimer);
    if (activeBatchWorkers.get(runId) === controller) activeBatchWorkers.delete(runId);
    await releaseWorker(runId, token).catch(() => undefined);
  }
}

export async function retryBatchIntake(runId: string, projectId: string) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("id, status, worker_lease_at, control_request")
    .eq("id", runId)
    .eq("project_id", projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;
  if (["committing", "complete", "stopped", "paused"].includes(run.status as string)) {
    fail(run.status === "paused"
      ? "Resume the paused task before retrying failed sources."
      : run.status === "stopped"
        ? "A stopped task cannot restart extraction; review and move any completed products."
        : "This task cannot retry extraction after project handoff has started.");
  }
  if (run.status === "processing" && run.worker_lease_at &&
    Date.now() - new Date(run.worker_lease_at as string).getTime() <= LEASE_STALE_MS) {
    fail("This task is still processing. Wait for the current background worker to finish before retrying.");
  }
  const { error: itemsError } = await supabase
    .from("batch_intake_items")
    .update({ status: "queued", error: null })
    .eq("batch_intake_id", runId)
    .eq("status", "failed");
  if (itemsError) throw new Error(itemsError.message);
  const { data: retryJobs, error: jobsError } = await supabase
    .from("batch_intake_brand_jobs")
    .select("id, status, discovery_complete, source_results")
    .eq("batch_intake_id", runId);
  if (jobsError) throw new Error(jobsError.message);
  for (const job of retryJobs ?? []) {
    if (job.discovery_complete === true && !["partial", "failed"].includes(job.status as string)) continue;
    const sourceResults = { ...((job.source_results ?? {}) as BrandJobRow["source_results"]) };
    const explicitSourceRetries: string[] = [];
    for (const [url, result] of Object.entries(sourceResults)) {
      if (shouldRunRequestedBatchDiscoveryRetry(
        result.status,
        Number(result.retryCount ?? 0),
        MAX_DISCOVERY_ATTEMPTS,
      ) && !result.continuationUrl && !result.relatedEntityContinuationUrls?.length) {
        sourceResults[url] = { ...result, explicitRetryRequested: true };
        explicitSourceRetries.push(url);
      }
    }
    const { error: jobUpdateError } = await supabase
      .from("batch_intake_brand_jobs")
      .update({
        status: "queued",
        active_stage: "queued",
        completed_at: null,
        error: null,
        source_results: sourceResults,
      })
      .eq("id", job.id);
    if (jobUpdateError) throw new Error(jobUpdateError.message);
    if (explicitSourceRetries.length) {
      await recordDiagnostic({
        batch_intake_id: runId,
        brand_job_id: job.id,
        stage: "retry",
        status: "requested",
        retry_count: Math.max(...explicitSourceRetries.map((url) =>
          Number(sourceResults[url]?.retryCount ?? 0),
        )),
        details: { explicitlyRetriedSources: explicitSourceRetries },
      });
    }
  }
  const { error: updateError } = await supabase
    .from("batch_intake_runs")
    .update({
      status: "queued",
      control_request: null,
      active_stage: "queued",
      error: null,
      progress_message: "Retry queued; saved successful products will be retained.",
      last_progress_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .eq("project_id", projectId);
  if (updateError) throw new Error(updateError.message);
  await recordDiagnostic({
    batch_intake_id: runId,
    stage: "retry",
    status: "requested",
    progress: { retryableItemsReset: true },
  });
  return { scheduled: true };
}

export async function resumeBatchIntake(runId: string, projectId: string) {
  const supabase = getSupabaseAdmin();
  const { data: run, error } = await supabase
    .from("batch_intake_runs")
    .select("status, worker_lease_at, worker_token, control_request, resume_stage")
    .eq("id", runId)
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!run) return null;
  if (run.status === "paused") {
    const now = new Date().toISOString();
    const resumeTransfer = run.resume_stage === "transfer";
    if (!resumeTransfer) {
      const { error: jobError } = await supabase
        .from("batch_intake_brand_jobs")
        .update({ status: "queued", active_stage: "queued", last_progress_at: now })
        .eq("batch_intake_id", runId)
        .eq("status", "paused");
      if (jobError) throw new Error(jobError.message);
    }
    const { error: updateError } = await supabase
      .from("batch_intake_runs")
      .update({
        status: resumeTransfer ? "committing" : "queued",
        control_request: null,
        active_stage: resumeTransfer ? "transfer" : "queued",
        resume_stage: null,
        worker_token: null,
        worker_lease_at: null,
        progress_message: "Resuming from the last safe checkpoint.",
        error: null,
        last_progress_at: now,
      })
      .eq("id", runId)
      .eq("project_id", projectId)
      .eq("status", "paused");
    if (updateError) throw new Error(updateError.message);
    await recordDiagnostic({
      batch_intake_id: runId,
      stage: "control",
      status: "resumed",
      details: { resumeStage: resumeTransfer ? "transfer" : "processing" },
    });
    return {
      scheduled: true,
      status: resumeTransfer ? "committing" : "queued",
      action: resumeTransfer ? "move" as const : "process" as const,
    };
  }
  if (run.control_request === "pause" || run.control_request === "stop") {
    if (!run.worker_token || !run.worker_lease_at ||
      Date.now() - new Date(run.worker_lease_at as string).getTime() > LEASE_STALE_MS) {
      await finishBatchControl(runId, run.control_request);
    }
    return { scheduled: false, status: run.status, controlRequest: run.control_request };
  }
  const stale = !run.worker_lease_at ||
    Date.now() - new Date(run.worker_lease_at as string).getTime() > LEASE_STALE_MS;
  const staleProcessing = run.status === "processing" && stale;
  const staleCommit = run.status === "committing" && stale;
  if (run.status !== "queued" && !staleProcessing && !staleCommit) {
    return { scheduled: false, status: run.status };
  }
  if (staleCommit) {
    return { scheduled: true, status: "committing", action: "move" as const };
  }
  const { error: updateError } = await supabase
    .from("batch_intake_runs")
    .update({
      status: "queued",
      control_request: null,
      active_stage: "queued",
      worker_token: null,
      worker_lease_at: null,
      progress_message: "Resuming from saved progress.",
      error: null,
      last_progress_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .eq("project_id", projectId)
    .eq("status", run.status);
  if (updateError) throw new Error(updateError.message);
  await recordDiagnostic({
    batch_intake_id: runId,
    stage: "recovery",
    status: "resumed",
    details: { previousStatus: run.status },
  });
  return { scheduled: true, status: "queued", action: "process" as const };
}

export async function updateBatchItemApproval(input: {
  runId: string;
  projectId: string;
  itemId: string;
  approved: boolean;
}) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("id, status")
    .eq("id", input.runId)
    .eq("project_id", input.projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;
  if (!["review", "partial", "failed", "paused", "stopped"].includes(run.status as string)) {
    fail("Products can only be approved while the task is in review.");
  }
  const { data: item, error } = await supabase
    .from("batch_intake_items")
    .update({
      approved: input.approved,
      reviewed_at: input.approved ? new Date().toISOString() : null,
    })
    .eq("id", input.itemId)
    .eq("batch_intake_id", input.runId)
    .in("status", ["extracted", "duplicate"])
    .select("id, approved, source_url")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!item) return null;
  const { count, error: countError } = await supabase
    .from("batch_intake_items")
    .select("id", { count: "exact", head: true })
    .eq("batch_intake_id", input.runId)
    .eq("approved", true)
    .not("reviewed_at", "is", null)
    .in("status", ["extracted", "duplicate", "committed"]);
  if (countError) throw new Error(countError.message);
  const { error: updateError } = await supabase
    .from("batch_intake_runs")
    .update({ approved_product_count: count ?? 0 })
    .eq("id", input.runId);
  if (updateError) throw new Error(updateError.message);
  await recordDiagnostic({
    batch_intake_id: input.runId,
    item_id: input.itemId,
    source_url: item.source_url as string,
    stage: "review",
    status: "completed",
    details: { approved: item.approved },
  });
  return item;
}

export async function updateBatchItemCategoryMapping(input: {
  runId: string;
  projectId: string;
  itemId: string;
  categoryHint: CategorySlug;
}) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("id, status")
    .eq("id", input.runId)
    .eq("project_id", input.projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;
  if (!["review", "partial", "failed", "paused", "stopped"].includes(run.status as string)) {
    fail("Categories can only be mapped while the task is available for review.");
  }
  if (!CATEGORY_SLUGS.includes(input.categoryHint)) fail("Choose a supported product category.");
  const { data: current, error: itemError } = await supabase
    .from("batch_intake_items")
    .select("id, status, source_type, source_url, extracted_data, attention_reasons")
    .eq("id", input.itemId)
    .eq("batch_intake_id", input.runId)
    .maybeSingle();
  if (itemError) throw new Error(itemError.message);
  if (!current) return null;
  if (current.source_type !== "individual_product_work" ||
      !["extracted", "duplicate"].includes(current.status as string) ||
      !current.extracted_data) {
    fail("Category mapping is limited to extracted individual product/work records.");
  }
  const extractedData = {
    ...(current.extracted_data as ExtractedProductData),
    categoryHint: input.categoryHint,
    categoryHintSource: "manual" as const,
  };
  const reasons = Array.isArray(current.attention_reasons)
    ? (current.attention_reasons as string[]).filter((reason) => reason !== "Product category needs review.")
    : [];
  const { data: item, error } = await supabase
    .from("batch_intake_items")
    .update({
      extracted_data: extractedData,
      attention_reasons: reasons,
      needs_attention: reasons.length > 0,
    })
    .eq("id", input.itemId)
    .eq("batch_intake_id", input.runId)
    .select("id, status, source_type, source_url, extracted_data, needs_attention, attention_reasons, approved, reviewed_at")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!item) return null;
  await recordDiagnostic({
    batch_intake_id: input.runId,
    item_id: input.itemId,
    source_url: item.source_url as string,
    stage: "review",
    status: "completed",
    details: {
      action: "category_mapping",
      mappedCategory: input.categoryHint,
      sourceCategory: extractedData.sourceCategoryHint ?? null,
      approvalChanged: false,
      transferStarted: false,
    },
  });
  return item;
}

export async function updateBatchItemEvidence(input: {
  runId: string;
  projectId: string;
  itemId: string;
  updates: BatchIntakeEvidenceUpdate;
  evidenceUrls: string[];
}) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("id, status")
    .eq("id", input.runId)
    .eq("project_id", input.projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;
  if (!["review", "partial", "failed", "paused", "stopped"].includes(run.status as string)) {
    fail("Evidence can only be added while the task is available for review.");
  }
  const { data: current, error: itemError } = await supabase
    .from("batch_intake_items")
    .select("id, status, source_type, source_url, extracted_data, approved, needs_attention")
    .eq("id", input.itemId)
    .eq("batch_intake_id", input.runId)
    .maybeSingle();
  if (itemError) throw new Error(itemError.message);
  if (!current) return null;
  if (current.source_type !== "individual_product_work" ||
      !["extracted", "duplicate"].includes(current.status as string) ||
      !current.extracted_data) {
    fail("Evidence updates are limited to extracted individual product/work records.");
  }
  const sourceUrl = new URL(current.source_url as string);
  const evidenceUrls = input.evidenceUrls.map((value) => {
    const evidenceUrl = new URL(value);
    if (evidenceUrl.protocol !== "https:" || evidenceUrl.hostname !== sourceUrl.hostname) {
      fail("Evidence URLs must use HTTPS on the product/work source website.");
    }
    return evidenceUrl.toString();
  });
  if (evidenceUrls.length === 0) fail("At least one evidence URL is required.");
  const updates = Object.fromEntries(
    Object.entries(input.updates).filter(([, value]) => value !== undefined),
  ) as BatchIntakeEvidenceUpdate;
  if (Object.keys(updates).length === 0) fail("Provide at least one evidence-backed field.");

  const extractedData = mergeBatchIntakeEvidenceData(
    current.extracted_data as ExtractedProductData,
    updates,
  );
  const { data: item, error } = await supabase
    .from("batch_intake_items")
    .update({ extracted_data: extractedData })
    .eq("id", input.itemId)
    .eq("batch_intake_id", input.runId)
    .select("id, status, source_type, source_url, extracted_data, approved, needs_attention")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!item) return null;
  await recordDiagnostic({
    batch_intake_id: input.runId,
    item_id: input.itemId,
    source_url: item.source_url as string,
    stage: "review",
    status: "completed",
    details: {
      updatedFields: Object.keys(updates),
      evidenceUrls,
      approvalChanged: false,
      transferStarted: false,
    },
  });
  return item;
}

export async function updateBatchEntityApproval(input: {
  runId: string;
  projectId: string;
  entityId: string;
  approved: boolean;
  entityType?: Exclude<BatchEntityType, "unknown">;
  classificationEvidence?: string[];
  classificationConfidence?: number;
}) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("id, status")
    .eq("id", input.runId)
    .eq("project_id", input.projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;
  if (!["review", "partial", "failed", "paused", "stopped"].includes(run.status as string)) {
    fail("Entities can only be reviewed after processing reaches review.");
  }
  const update: Record<string, unknown> = { approved: input.approved };
  if (input.approved && !input.entityType) {
    const { data: current, error: currentError } = await supabase
      .from("batch_intake_entities")
      .select("entity_type")
      .eq("id", input.entityId)
      .eq("batch_intake_id", input.runId)
      .maybeSingle();
    if (currentError) throw new Error(currentError.message);
    if (!current || !isSupportedBatchEntityType(current.entity_type)) {
      fail("Classify this source before approving it.");
    }
  }
  if (input.entityType) {
    update.entity_type = input.entityType;
    update.classification_confidence = input.classificationConfidence ?? 1;
    update.status = "extracted";
    update.classification_evidence = input.classificationEvidence ?? ["Confirmed by user during review."];
    update.error = null;
  }
  const { data: entity, error } = await supabase
    .from("batch_intake_entities")
    .update({
      ...update,
      reviewed_at: input.approved ? new Date().toISOString() : null,
    })
    .eq("id", input.entityId)
    .eq("batch_intake_id", input.runId)
    .in("status", ["extracted", "uncertain", "duplicate"])
    .select("id, approved, reviewed_at, entity_type, source_url, status")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!entity) return null;
  const { data: entityRows, error: countError } = await supabase
    .from("batch_intake_entities")
    .select("status, entity_type, approved, reviewed_at")
    .eq("batch_intake_id", input.runId);
  if (countError) throw new Error(countError.message);
  const entityTotals = calculateBatchEntityReviewTotals(entityRows ?? []);
  const { error: runUpdateError } = await supabase
    .from("batch_intake_runs")
    .update({
      extracted_entity_count: entityTotals.extracted,
      uncertain_classification_count: entityTotals.uncertain,
      approved_entity_count: entityTotals.approved,
      committed_entity_count: entityTotals.committed,
    })
    .eq("id", input.runId);
  if (runUpdateError) throw new Error(runUpdateError.message);
  await recordDiagnostic({
    batch_intake_id: input.runId,
    brand_job_id: undefined,
    source_url: entity.source_url as string,
    stage: "review",
    status: "completed",
    details: {
      entityId: input.entityId,
      entityType: entity.entity_type,
      approved: input.approved,
      userClassified: Boolean(input.entityType),
      classificationMethod: input.classificationEvidence ? "source_evidence" : "user_review",
      classificationEvidence: input.classificationEvidence ?? [],
    },
  });
  return entity;
}

export async function setBatchIntakeEntityIgnored(input: {
  runId: string;
  projectId: string;
  entityId: string;
  ignored: boolean;
}) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("id, status")
    .eq("id", input.runId)
    .eq("project_id", input.projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;
  if (!["review", "partial", "failed", "paused", "stopped"].includes(run.status as string)) {
    fail("Sources can only be reviewed while the task is available for review.");
  }
  const { data: current, error: currentError } = await supabase
    .from("batch_intake_entities")
    .select("id, entity_type, source_url, status")
    .eq("id", input.entityId)
    .eq("batch_intake_id", input.runId)
    .maybeSingle();
  if (currentError) throw new Error(currentError.message);
  if (!current) return null;
  if (current.status === "committed") fail("Transferred entities cannot be ignored from Batch Intake.");
  const nextStatus = input.ignored
    ? "ignored"
    : current.entity_type === "unknown" ? "uncertain" : "extracted";
  const update: Record<string, unknown> = {
    status: nextStatus,
    approved: false,
    reviewed_at: null,
  };
  if (input.ignored || current.status === "ignored") update.error = null;
  const { data: entity, error } = await supabase
    .from("batch_intake_entities")
    .update(update)
    .eq("id", input.entityId)
    .eq("batch_intake_id", input.runId)
    .select("id, approved, reviewed_at, entity_type, source_url, status")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!entity) return null;
  const { data: entityRows, error: countError } = await supabase
    .from("batch_intake_entities")
    .select("status, entity_type, approved, reviewed_at")
    .eq("batch_intake_id", input.runId);
  if (countError) throw new Error(countError.message);
  const totals = calculateBatchEntityReviewTotals(entityRows ?? []);
  const { error: runUpdateError } = await supabase
    .from("batch_intake_runs")
    .update({
      extracted_entity_count: totals.extracted,
      uncertain_classification_count: totals.uncertain,
      approved_entity_count: totals.approved,
    })
    .eq("id", input.runId);
  if (runUpdateError) throw new Error(runUpdateError.message);
  await recordDiagnostic({
    batch_intake_id: input.runId,
    source_url: entity.source_url as string,
    stage: "review",
    status: input.ignored ? "ignored" : "restored",
    details: {
      entityId: input.entityId,
      entityType: entity.entity_type,
      action: input.ignored ? "mark_non_entity" : "restore_to_review",
      approved: false,
    },
  });
  return entity;
}

export async function beginBatchIntakeCommit(runId: string, projectId: string) {
  const supabase = getSupabaseAdmin();
  const { data: run, error } = await supabase
    .from("batch_intake_runs")
    .select("id, status")
    .eq("id", runId)
    .eq("project_id", projectId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!run) return null;
  if (!["review", "partial", "failed", "stopped"].includes(run.status as string)) {
    fail("The task must finish processing before products can be moved.");
  }
  const preview = await getBatchIntakeTransferPreview(runId, projectId);
  if (!preview) return null;
  const productCount = preview.products + preview.duplicateProducts;
  const entityCount = preview.entities + preview.duplicateEntities;
  if (!productCount && !entityCount) fail("Explicitly approve at least one extracted work or entity before moving it.");
  const { data: updated, error: updateError } = await supabase
    .from("batch_intake_runs")
    .update({
      status: "committing",
      control_request: null,
      active_stage: "transfer",
      resume_stage: null,
      error: null,
      progress_message: `Moving ${productCount} explicitly approved work(s) and ${entityCount} explicitly approved entity(ies).`,
      last_progress_at: new Date().toISOString(),
    })
    .eq("id", runId)
    .eq("project_id", projectId)
    .eq("status", run.status)
    .select("id")
    .maybeSingle();
  if (updateError) throw new Error(updateError.message);
  if (!updated) fail("The task changed state before the transfer could start. Refresh and try again.");
  await recordDiagnostic({
    batch_intake_id: runId,
    stage: "transfer",
    status: "started",
    progress: {
      approvedProducts: productCount,
      approvedEntities: entityCount,
      relationships: preview.relationships,
    },
  });
  return {
    scheduled: true,
    approvedCount: productCount,
    approvedEntityCount: entityCount,
    preview,
  };
}

export async function getBatchIntakeTransferPreview(runId: string, projectId: string) {
  const supabase = getSupabaseAdmin();
  const { data: run, error: runError } = await supabase
    .from("batch_intake_runs")
    .select("id, status")
    .eq("id", runId)
    .eq("project_id", projectId)
    .maybeSingle();
  if (runError) throw new Error(runError.message);
  if (!run) return null;
  if (!["review", "partial", "failed", "stopped"].includes(run.status as string)) {
    fail("The task must finish processing before a transfer preview is available.");
  }
  const items: Array<{
    status: string;
    approved: boolean;
    reviewed_at: string | null;
    transfer_route: string | null;
  }> = [];
  const entities: Array<{
    status: string;
    entity_type: string;
    approved: boolean;
    reviewed_at: string | null;
    source_url: string;
    parent_source_url: string | null;
    relationship_type: string | null;
  }> = [];
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase.from("batch_intake_items")
      .select("status, approved, reviewed_at, transfer_route")
      .eq("batch_intake_id", runId)
      .order("id")
      .range(offset, offset + 499);
    if (error) throw new Error(error.message);
    items.push(...(data ?? []));
    if (!data || data.length < 500) break;
  }
  for (let offset = 0; ; offset += 500) {
    const { data, error } = await supabase.from("batch_intake_entities")
      .select("status, entity_type, approved, reviewed_at, source_url, parent_source_url, relationship_type")
      .eq("batch_intake_id", runId)
      .order("id")
      .range(offset, offset + 499);
    if (error) throw new Error(error.message);
    entities.push(...(data ?? []));
    if (!data || data.length < 500) break;
  }
  return buildBatchTransferPreview(
    items,
    entities,
  );
}

async function executeBrandImportChunk(input: {
  projectId: string;
  runId: string;
  runName: string;
  job: BrandJobRow;
  items: BatchItemRow[];
  token: string;
  deadline: number;
  signal: AbortSignal;
}) {
  const supabase = getSupabaseAdmin();
  const brandNameFor = (item: BatchItemRow) =>
    item.extracted_data?.brandName?.trim() || input.job.brand_name;
  const brandWebsiteFor = () => input.job.website_url;
  const byBrand = new Map<string, BatchItemRow[]>();
  const brandIds = new Map<string, { id: string; name: string; websiteUrl: string }>();

  for (const item of input.items) {
    const name = brandNameFor(item);
    const websiteUrl = brandWebsiteFor();
    const key = `${name.toLocaleLowerCase()}\u0000${new URL(websiteUrl).hostname.toLowerCase()}`;
    if (!byBrand.has(key)) {
      const resolved = await withDiagnostic({
        batch_intake_id: input.runId,
        brand_job_id: input.job.id,
        source_url: websiteUrl,
        stage: "transfer_brand",
        details: { brandName: name },
      }, () => resolveBrandDetailed(input.projectId, name, websiteUrl));
      if (!resolved) throw new Error(`Could not resolve project brand "${name}".`);
      const { data: brand, error: brandError } = await supabase
        .from("brands")
        .select("name")
        .eq("id", resolved.id)
        .maybeSingle();
      if (brandError) throw new Error(brandError.message);
      brandIds.set(key, { id: resolved.id, name: (brand?.name as string | undefined) ?? name, websiteUrl });
      byBrand.set(key, []);
      await recordDiagnostic({
        batch_intake_id: input.runId,
        brand_job_id: input.job.id,
        source_url: websiteUrl,
        stage: "transfer_brand",
        status: resolved.created ? "created" : "existing",
        details: { brandId: resolved.id, brandName: (brand?.name as string | undefined) ?? name },
      });
    }
    byBrand.get(key)?.push(item);
  }

  for (const [key, items] of byBrand) {
    const brand = brandIds.get(key);
    if (!brand) throw new Error("Brand mapping was lost during handoff.");
    const workGroups = groupTransferWorkByImportRun(getTransferWork(items));
    for (const workGroup of workGroups) {
      for (let offset = 0; offset < workGroup.items.length; offset += COMMIT_CHUNK_SIZE) {
      await checkBatchControl(input.runId);
      if (Date.now() >= input.deadline - 10_000) {
        throw new Error("Batch handoff reached its time budget; saved products are ready to resume.");
      }
      const chunk = workGroup.items.slice(offset, offset + COMMIT_CHUNK_SIZE);
      const productUrls = chunk.map((item) => item.source_url);
      const hints: ProductCategoryHintsByProduct = {};
      const staged: Record<string, ExtractedProductData> = {};
      for (const item of chunk) {
        hints[item.source_url] = item.category_hints ?? [];
        if (!item.extracted_data) throw new Error(`Staged extraction is missing for ${item.source_url}.`);
        staged[item.source_url] = item.extracted_data;
      }
      const importRunId = workGroup.key.startsWith("new:")
        ? buildBatchImportRunId(input.runId, chunk.map((item) => item.id))
        : workGroup.key;
      const startedAt = new Date().toISOString();
      let importRun: {
        id: string;
        status?: string;
        failed_count?: number;
        product_urls?: string[];
      } | null = null;
      const { data: existingRun, error: existingRunError } = await supabase
        .from("library_import_runs")
        .select("id, status, failed_count, product_urls")
        .eq("id", importRunId)
        .eq("project_id", input.projectId)
        .maybeSingle();
      if (existingRunError) throw new Error(existingRunError.message);
      if (existingRun && JSON.stringify(existingRun.product_urls) !== JSON.stringify(productUrls)) {
        throw new Error("The saved Brand Import run does not match the staged transfer batch.");
      }
      if (existingRun) importRun = existingRun;
      if (!importRun) {
        const { data, error: importRunError } = await supabase
          .from("library_import_runs")
          .insert({
            id: importRunId,
          source_url: brand.websiteUrl,
          brand_name: brand.name,
          brand_id: brand.id,
          project_id: input.projectId,
          product_urls: productUrls,
          product_category_hints: hints,
          staged_product_data: staged,
          discovery_truncated: false,
          status: "ready",
          batch_intake_id: input.runId,
          batch_intake_name: input.runName,
          })
          .select("id, status, failed_count, product_urls")
          .single();
        if (importRunError || !data) throw new Error(importRunError?.message ?? "Could not create the tagged Brand Import run.");
        importRun = data;
      }
      await Promise.all(chunk.map(async (item) => {
        const attempt = Number(item.transfer_attempt_count ?? 0) + 1;
        const { error } = await supabase
          .from("batch_intake_items")
          .update({
            brand_import_run_id: importRunId,
            transfer_status: "processing",
            transfer_attempt_count: attempt,
            transfer_started_at: startedAt,
            transfer_error: null,
          })
          .eq("id", item.id);
        if (error) throw new Error(error.message);
        await recordDiagnostic({
          batch_intake_id: input.runId,
          brand_job_id: input.job.id,
          item_id: item.id,
          source_url: item.source_url,
          stage: "transfer",
          status: "started",
          retry_count: attempt - 1,
          started_at: startedAt,
          progress: { importRunId },
        });
      }));
      await recordDiagnostic({
        batch_intake_id: input.runId,
        brand_job_id: input.job.id,
        source_url: brand.websiteUrl,
        stage: "transfer_brand_import",
        status: "started",
        progress: { products: chunk.length, importRunId },
      });
      await heartbeat(input.runId, input.token, {
        active_stage: "transfer_brand_import",
        current_brand_job_id: input.job.id,
        progress_message: `Saving ${chunk.length} approved products to the Brand Import for ${brand.name}.`,
      });

      const importEvents: ExtractProgressEvent[] = [];
      await withOperationTimeout(
        (signal) => extractBrandCatalogue(input.projectId, brand.websiteUrl, (event) => {
          importEvents.push(event);
        }, {
          runId: importRunId,
          retryFailed: importRun?.status === "partial" && Number(importRun?.failed_count ?? 0) > 0,
          signal,
        }),
        150_000,
        "Brand Import handoff timed out after 150 seconds.",
        input.signal,
      );
      const importError = importEvents.find((event) => event.type === "error");
      if (importError?.type === "error") throw new Error(importError.message);
      const importDone = importEvents.find(
        (event): event is Extract<ExtractProgressEvent, { type: "done" }> => event.type === "done",
      );
      if (!importDone) {
        throw new Error("Brand Import did not return a completion result for the staged products.");
      }
      if (importDone.failed > 0) {
        await recordDiagnostic({
          batch_intake_id: input.runId,
          brand_job_id: input.job.id,
          source_url: brand.websiteUrl,
          stage: "transfer_brand_import",
          status: "failed",
          finished_at: new Date().toISOString(),
          progress: { products: chunk.length, importRunId },
          details: {
            added: importDone.added,
            duplicates: importDone.duplicates,
            failed: importDone.failed,
          },
        });
        throw new Error(`Brand Import saved ${importDone.added} product(s), skipped ${importDone.duplicates} duplicate(s), and failed ${importDone.failed} product(s).`);
      }
      await recordDiagnostic({
        batch_intake_id: input.runId,
        brand_job_id: input.job.id,
        source_url: brand.websiteUrl,
        stage: "transfer_brand_import",
        status: "completed",
        finished_at: new Date().toISOString(),
        progress: { products: chunk.length, importRunId },
        details: {
          added: importDone.added,
          duplicates: importDone.duplicates,
          failed: importDone.failed,
        },
      });
      await checkBatchControl(input.runId);

      const { data: catalogueRows, error: catalogueError } = await supabase
        .from("brand_catalogue_products")
        .select("id, source_url, canonical_url, duplicate_of_id")
        .in("source_url", productUrls);
      if (catalogueError) throw new Error(catalogueError.message);
      if ((catalogueRows ?? []).length !== productUrls.length) {
        throw new Error(`Brand Import returned ${catalogueRows?.length ?? 0} records for ${productUrls.length} approved products.`);
      }
      const { error: batchTagError } = await supabase
        .from("brand_catalogue_products")
        .update({ batch_intake_id: input.runId, batch_intake_name: input.runName })
        .in("source_url", productUrls)
        .is("batch_intake_id", null);
      if (batchTagError) throw new Error(batchTagError.message);
      const bySourceUrl = new Map((catalogueRows ?? []).map((row) => [row.source_url as string, row]));
      const canonicalIds = [...new Set((catalogueRows ?? [])
        .map((row) => (row.duplicate_of_id as string | null) ?? row.id as string))];
      if (canonicalIds.length > 0) {
        await heartbeat(input.runId, input.token, {
          active_stage: "transfer_project_copy",
          current_brand_job_id: input.job.id,
          progress_message: `Copying ${chunk.length} products from the Library into the project.`,
        });
        const { data: canonicalRows, error: canonicalError } = await supabase
          .from("brand_catalogue_products")
          .select("id, source_url, canonical_url, duplicate_of_id")
          .in("id", canonicalIds);
        if (canonicalError) throw new Error(canonicalError.message);
        const projectLookupUrls = [...new Set([
          ...productUrls,
          ...(catalogueRows ?? []).flatMap((row) => [row.source_url, row.canonical_url]),
          ...(canonicalRows ?? []).flatMap((row) => [row.source_url, row.canonical_url]),
        ].filter((url): url is string => typeof url === "string" && url.length > 0))];
        const copyResult = await withDiagnostic({
          batch_intake_id: input.runId,
          brand_job_id: input.job.id,
          source_url: brand.websiteUrl,
          stage: "transfer_project_copy",
          details: { products: canonicalIds.length },
        }, () => copyProductsIntoProject({
          targetProjectId: input.projectId,
          productIds: canonicalIds,
          source: { type: "library" },
        }));
        await recordDiagnostic({
          batch_intake_id: input.runId,
          brand_job_id: input.job.id,
          source_url: brand.websiteUrl,
          stage: "transfer_project_copy",
          status: "completed",
          details: { added: copyResult.added, duplicates: copyResult.duplicates },
        });
        const [sourceProducts, canonicalProducts] = await Promise.all([
          supabase.from("products")
            .select("id, source_url, canonical_url")
            .eq("project_id", input.projectId)
            .in("source_url", projectLookupUrls),
          supabase.from("products")
            .select("id, source_url, canonical_url")
            .eq("project_id", input.projectId)
            .in("canonical_url", projectLookupUrls),
        ]);
        if (sourceProducts.error || canonicalProducts.error) {
          throw new Error(sourceProducts.error?.message ?? canonicalProducts.error?.message);
        }
        const projectIdByUrl = new Map<string, string>();
        for (const product of [...(sourceProducts.data ?? []), ...(canonicalProducts.data ?? [])]) {
          if (product.source_url) projectIdByUrl.set(product.source_url as string, product.id as string);
          if (product.canonical_url) projectIdByUrl.set(product.canonical_url as string, product.id as string);
        }
        for (const item of chunk) {
          const catalogue = bySourceUrl.get(item.source_url);
          const canonical = (canonicalRows ?? []).find((row) =>
            row.id === ((catalogue?.duplicate_of_id as string | null) ?? catalogue?.id),
          );
          const projectProductId = projectIdByUrl.get(item.source_url) ??
            (typeof catalogue?.canonical_url === "string" ? projectIdByUrl.get(catalogue.canonical_url) : undefined) ??
            (typeof canonical?.source_url === "string" ? projectIdByUrl.get(canonical.source_url) : undefined) ??
            (typeof canonical?.canonical_url === "string" ? projectIdByUrl.get(canonical.canonical_url) : undefined);
          if (!projectProductId) {
            throw new Error(`The approved product ${item.source_url} was not linked to the selected project's catalogue.`);
          }
        }

        for (const item of chunk) {
          const catalogue = bySourceUrl.get(item.source_url);
          const catalogueId = catalogue
            ? (catalogue.duplicate_of_id as string | null) ?? catalogue.id as string
            : item.duplicate_of_catalogue_product_id;
          const canonical = (canonicalRows ?? []).find((row) => row.id === catalogueId);
          const projectProductId = projectIdByUrl.get(item.source_url) ??
            (typeof catalogue?.canonical_url === "string" ? projectIdByUrl.get(catalogue.canonical_url) : undefined) ??
            (typeof canonical?.source_url === "string" ? projectIdByUrl.get(canonical.source_url) : undefined) ??
            (typeof canonical?.canonical_url === "string" ? projectIdByUrl.get(canonical.canonical_url) : undefined);
          const { error: itemUpdateError } = await supabase
            .from("batch_intake_items")
            .update({
              status: "committed",
              catalogue_product_id: catalogueId,
              project_product_id: projectProductId,
              transfer_status: "completed",
              transferred_at: new Date().toISOString(),
              transfer_error: null,
              error: null,
            })
            .eq("id", item.id);
          if (itemUpdateError) throw new Error(itemUpdateError.message);
          await recordDiagnostic({
            batch_intake_id: input.runId,
            brand_job_id: input.job.id,
            item_id: item.id,
            source_url: item.source_url,
            stage: "transfer",
            status: "completed",
            finished_at: new Date().toISOString(),
            details: { catalogueProductId: catalogueId, projectProductId },
          });
        }
      }
      await heartbeat(input.runId, input.token, {
        progress_message: `Saved a batch of ${chunk.length} approved products for ${brand.name}.`,
        active_stage: "transfer",
        current_brand_job_id: input.job.id,
      });
      }
    }
  }
}

async function executeGlobalCatalogueChunk(input: {
  projectId: string;
  runId: string;
  runName: string;
  job: BrandJobRow;
  items: BatchItemRow[];
  token: string;
  deadline: number;
}) {
  const supabase = getSupabaseAdmin();
  await checkBatchControl(input.runId);
  if (Date.now() >= input.deadline - 10_000) {
    throw new Error("Batch handoff reached its time budget; saved works are ready to resume.");
  }
  const sourceUrls = input.items.map((item) => item.source_url);
  await Promise.all(input.items.map(async (item) => {
    await recordDiagnostic({
      batch_intake_id: input.runId,
      brand_job_id: input.job.id,
      item_id: item.id,
      source_url: item.source_url,
      stage: "transfer_global_catalogue",
      status: "started",
      started_at: new Date().toISOString(),
    });
    const { error } = await supabase.from("batch_intake_items").update({
      transfer_status: "processing",
      transfer_attempt_count: Number(item.transfer_attempt_count ?? 0) + 1,
      transfer_started_at: new Date().toISOString(),
      transfer_error: null,
    }).eq("id", item.id);
    if (error) throw new Error(error.message);
  }));
  await heartbeat(input.runId, input.token, {
    active_stage: "transfer_global_catalogue",
    current_brand_job_id: input.job.id,
    progress_message: `Saving ${input.items.length} unbranded works to the Global Library and project.`,
  });

  const { data: existingBySource, error: existingSourceError } = await supabase
    .from("brand_catalogue_products")
    .select("id, source_url, canonical_url, duplicate_of_id")
    .in("source_url", sourceUrls);
  if (existingSourceError) throw new Error(existingSourceError.message);
  const existingByUrl = new Map((existingBySource ?? []).map((row) => [row.source_url as string, row]));
  const toInsert = input.items.filter((item) =>
    item.status !== "duplicate" &&
    !existingByUrl.has(item.source_url) &&
    Boolean(item.extracted_data?.name?.trim()),
  );
  const insertRows = toInsert.map((item) => {
    const product = item.extracted_data;
    if (!product) throw new Error(`Staged work is missing extraction data: ${item.source_url}`);
    return {
      brand_id: null,
      brand_name: null,
      brand_website_url: null,
      designer_name: product.designerName?.trim() || null,
      name: product.name.trim(),
      slug: `${slugify(product.name)}-${nanoid(6)}`,
      source_url: item.source_url,
      canonical_url: product.canonicalUrl ?? product.resolvedUrl ?? item.canonical_url,
      description: product.description ?? null,
      images: product.imageUrls ?? [],
      primary_image_url: product.imageUrls?.[0] ?? null,
      category_name: product.sourceCategoryHint ?? product.categoryHint ?? null,
      materials: product.materials ?? null,
      dimensions: product.dimensions ?? null,
      price_text: product.priceText ?? null,
      identity_attributes: product.identityAttributes,
      image_status: product.imageUrls?.length ? "pending" : "missing",
      batch_intake_id: input.runId,
      batch_intake_name: input.runName,
    };
  });
  if (insertRows.length > 0) {
    const { error: insertError } = await supabase
      .from("brand_catalogue_products")
      .upsert(insertRows, { onConflict: "source_url", ignoreDuplicates: true });
    if (insertError) throw new Error(`Could not save works to the Global Library: ${insertError.message}`);
  }

  const canonicalUrls = input.items
    .map((item) => item.extracted_data?.canonicalUrl ?? item.extracted_data?.resolvedUrl ?? item.canonical_url)
    .filter((url): url is string => Boolean(url));
  const duplicateCatalogueIds = input.items
    .map((item) => item.duplicate_of_catalogue_product_id)
    .filter((id): id is string => Boolean(id));
  const [catalogueSourceResult, catalogueCanonicalResult, catalogueDuplicateResult] = await Promise.all([
    supabase.from("brand_catalogue_products")
      .select("id, source_url, canonical_url, duplicate_of_id")
      .in("source_url", sourceUrls),
    canonicalUrls.length > 0
      ? supabase.from("brand_catalogue_products")
        .select("id, source_url, canonical_url, duplicate_of_id")
        .in("canonical_url", canonicalUrls)
      : Promise.resolve({ data: [], error: null }),
    duplicateCatalogueIds.length > 0
      ? supabase.from("brand_catalogue_products")
        .select("id, source_url, canonical_url, duplicate_of_id")
        .in("id", duplicateCatalogueIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (catalogueSourceResult.error || catalogueCanonicalResult.error || catalogueDuplicateResult.error) {
    throw new Error(
      catalogueSourceResult.error?.message ??
      catalogueCanonicalResult.error?.message ??
      catalogueDuplicateResult.error?.message,
    );
  }
  const catalogueRows = [...new Map([
    ...(catalogueSourceResult.data ?? []),
    ...(catalogueCanonicalResult.data ?? []),
    ...(catalogueDuplicateResult.data ?? []),
  ].map((row) => [row.id as string, row])).values()];
  const resolvedCatalogueIds = [...new Set(catalogueRows.map((row) =>
    (row.duplicate_of_id as string | null) ?? row.id as string,
  ))];
  const { data: canonicalCatalogueRows, error: canonicalCatalogueError } = resolvedCatalogueIds.length > 0
    ? await supabase.from("brand_catalogue_products")
      .select("id, source_url, canonical_url, duplicate_of_id")
      .in("id", resolvedCatalogueIds)
    : { data: [], error: null };
  if (canonicalCatalogueError) throw new Error(canonicalCatalogueError.message);
  const resolvedCatalogueRows = [...new Map([
    ...catalogueRows,
    ...(canonicalCatalogueRows ?? []),
  ].map((row) => [row.id as string, row])).values()];
  const catalogueByUrl = new Map<string, { id: string; source_url: string; canonical_url: string | null; duplicate_of_id: string | null }>();
  for (const row of resolvedCatalogueRows) {
    catalogueByUrl.set(row.source_url as string, row as typeof catalogueRows[number]);
    if (row.canonical_url) catalogueByUrl.set(row.canonical_url as string, row as typeof catalogueRows[number]);
  }
  const catalogueIds = [...new Set(input.items.map((item) => {
    const row = catalogueByUrl.get(item.source_url) ??
      (item.canonical_url ? catalogueByUrl.get(item.canonical_url) : undefined);
    return row
      ? (row.duplicate_of_id as string | null) ?? row.id as string
      : item.duplicate_of_catalogue_product_id ?? null;
  }).filter((id): id is string => Boolean(id)))];
  if (catalogueIds.length !== input.items.length) {
    throw new Error("One or more works could not be resolved to a Global Library record.");
  }
  const copyResult = await withDiagnostic({
    batch_intake_id: input.runId,
    brand_job_id: input.job.id,
    source_url: input.job.website_url,
    stage: "transfer_project_copy",
    details: { works: catalogueIds.length, route: "global_catalogue" },
  }, () => copyProductsIntoProject({
    targetProjectId: input.projectId,
    productIds: catalogueIds,
    source: { type: "library" },
  }));
  const lookupUrls = [...new Set([
    ...sourceUrls,
    ...canonicalUrls,
    ...resolvedCatalogueRows.flatMap((row) => [row.source_url, row.canonical_url]),
  ].filter((url): url is string => typeof url === "string" && url.length > 0))];
  const [projectSourceRows, projectCanonicalRows] = await Promise.all([
    supabase.from("products").select("id, source_url, canonical_url")
      .eq("project_id", input.projectId).in("source_url", lookupUrls),
    supabase.from("products").select("id, source_url, canonical_url")
      .eq("project_id", input.projectId).in("canonical_url", lookupUrls),
  ]);
  if (projectSourceRows.error || projectCanonicalRows.error) {
    throw new Error(projectSourceRows.error?.message ?? projectCanonicalRows.error?.message);
  }
  const projectIdByUrl = new Map<string, string>();
  for (const row of [...(projectSourceRows.data ?? []), ...(projectCanonicalRows.data ?? [])]) {
    if (row.source_url) projectIdByUrl.set(row.source_url as string, row.id as string);
    if (row.canonical_url) projectIdByUrl.set(row.canonical_url as string, row.id as string);
  }
  for (const item of input.items) {
    const catalogue = catalogueByUrl.get(item.source_url) ??
      (item.canonical_url ? catalogueByUrl.get(item.canonical_url) : undefined);
    const catalogueId = (catalogue?.duplicate_of_id as string | null) ??
      catalogue?.id ?? item.duplicate_of_catalogue_product_id;
    const canonical = catalogue?.canonical_url ?? item.canonical_url;
    const projectProductId = projectIdByUrl.get(item.source_url) ??
      (canonical ? projectIdByUrl.get(canonical) : undefined);
    if (!catalogueId || !projectProductId) {
      throw new Error(`The work ${item.source_url} was not linked to the project catalogue.`);
    }
    const { error } = await supabase.from("batch_intake_items").update({
      status: "committed",
      catalogue_product_id: catalogueId,
      project_product_id: projectProductId,
      transfer_status: "completed",
      transferred_at: new Date().toISOString(),
      transfer_error: null,
    }).eq("id", item.id);
    if (error) throw new Error(error.message);
    await recordDiagnostic({
      batch_intake_id: input.runId,
      brand_job_id: input.job.id,
      item_id: item.id,
      source_url: item.source_url,
      stage: "transfer_global_catalogue",
      status: "completed",
      finished_at: new Date().toISOString(),
      details: { catalogueProductId: catalogueId, projectProductId },
    });
  }
  await recordDiagnostic({
    batch_intake_id: input.runId,
    brand_job_id: input.job.id,
    source_url: input.job.website_url,
    stage: "transfer_project_copy",
    status: "completed",
    details: { added: copyResult.added, duplicates: copyResult.duplicates, route: "global_catalogue" },
  });
}

async function transferApprovedEntities(input: {
  runId: string;
  projectId: string;
  token: string;
}) {
  const supabase = getSupabaseAdmin();
  const { data: staged, error } = await supabase
    .from("batch_intake_entities")
    .select("id, brand_job_id, entity_type, name, profile, location, discipline, materials, website_url, source_url, canonical_url, image_urls, parent_source_url, relationship_type, status, approved, reviewed_at, classification_confidence, classification_evidence")
    .eq("batch_intake_id", input.runId)
    .eq("approved", true)
    .not("reviewed_at", "is", null)
    .in("entity_type", [...SUPPORTED_BATCH_ENTITY_TYPES])
    .in("status", ["extracted", "duplicate"])
    .order("created_at");
  if (error) throw new Error(error.message);
  const entityIdBySource = new Map<string, string>();
  const failures: string[] = [];
  for (const entity of staged ?? []) {
    const startedAt = new Date().toISOString();
    await recordDiagnostic({
      batch_intake_id: input.runId,
      brand_job_id: entity.brand_job_id as string,
      source_url: entity.source_url as string,
      stage: "transfer_entity",
      status: "started",
      started_at: startedAt,
    });
    await heartbeat(input.runId, input.token, {
      active_stage: "transfer_entities",
      current_brand_job_id: entity.brand_job_id as string,
      progress_message: `Adding ${entity.name} to the project entity collection.`,
    });
    try {
      const { error: insertError } = await supabase.from("creative_entities").upsert({
        entity_type: entity.entity_type,
        name: entity.name,
        profile: entity.profile,
        location: entity.location,
        discipline: entity.discipline,
        materials: entity.materials,
        website_url: entity.website_url,
        source_url: entity.source_url,
        canonical_url: entity.canonical_url,
        image_urls: entity.image_urls,
        metadata: {
          classificationConfidence: entity.classification_confidence,
          classificationEvidence: entity.classification_evidence,
        },
      }, { onConflict: "entity_type,source_url", ignoreDuplicates: true });
      if (insertError) throw new Error(`Could not save entity ${entity.name}: ${insertError.message}`);
      const { data: saved, error: savedError } = await supabase
        .from("creative_entities")
        .select("id")
        .eq("entity_type", entity.entity_type)
        .eq("source_url", entity.source_url)
        .single();
      if (savedError || !saved) throw new Error(savedError?.message ?? `Could not resolve entity ${entity.name}.`);
      const entityId = saved.id as string;
      entityIdBySource.set(entity.source_url as string, entityId);
      const { error: projectError } = await supabase.from("creative_entity_projects")
        .upsert({ entity_id: entityId, project_id: input.projectId }, {
          onConflict: "entity_id,project_id",
          ignoreDuplicates: true,
        });
      if (projectError) throw new Error(`Could not add ${entity.name} to the selected project: ${projectError.message}`);
      const { error: updateError } = await supabase.from("batch_intake_entities")
        .update({ status: "committed", creative_entity_id: entityId, error: null })
        .eq("id", entity.id);
      if (updateError) throw new Error(updateError.message);
      await recordDiagnostic({
        batch_intake_id: input.runId,
        brand_job_id: entity.brand_job_id as string,
        source_url: entity.source_url as string,
        stage: "transfer_entity",
        status: "completed",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        duration_ms: Date.now() - Date.parse(startedAt),
        details: { entityId },
      });
    } catch (transferError) {
      const message = errorText(transferError).slice(0, 2_000);
      failures.push(`${entity.name}: ${message}`);
      const { error: updateError } = await supabase.from("batch_intake_entities")
        .update({ error: message })
        .eq("id", entity.id);
      if (updateError) throw new Error(updateError.message);
      await recordDiagnostic({
        batch_intake_id: input.runId,
        brand_job_id: entity.brand_job_id as string,
        source_url: entity.source_url as string,
        stage: "transfer_entity",
        status: "failed",
        started_at: startedAt,
        finished_at: new Date().toISOString(),
        duration_ms: Date.now() - Date.parse(startedAt),
        error: message,
      });
    }
  }

  for (const entity of staged ?? []) {
    if (!entity.parent_source_url || !entity.relationship_type) continue;
    const childId = entityIdBySource.get(entity.source_url as string);
    if (!childId) continue;
    const parentId = entityIdBySource.get(entity.parent_source_url as string);
    if (!parentId) continue;
    const relationshipStartedAt = new Date().toISOString();
    await recordDiagnostic({
      batch_intake_id: input.runId,
      brand_job_id: entity.brand_job_id as string,
      source_url: entity.source_url as string,
      stage: "transfer_relationship",
      status: "started",
      started_at: relationshipStartedAt,
      details: { parentSourceUrl: entity.parent_source_url, relationshipType: entity.relationship_type },
    });
    const { error: relationshipError } = await supabase.from("creative_entity_relationships")
      .upsert({
        from_entity_id: childId,
        to_entity_id: parentId,
        relationship_type: entity.relationship_type,
        source_url: entity.source_url,
      }, {
        onConflict: "from_entity_id,to_entity_id,relationship_type",
        ignoreDuplicates: true,
      });
    if (relationshipError) throw new Error(`Could not save entity relationship: ${relationshipError.message}`);
    await recordDiagnostic({
      batch_intake_id: input.runId,
      brand_job_id: entity.brand_job_id as string,
      source_url: entity.source_url as string,
      stage: "transfer_relationship",
      status: "completed",
      started_at: relationshipStartedAt,
      finished_at: new Date().toISOString(),
      duration_ms: Date.now() - Date.parse(relationshipStartedAt),
      details: { parentSourceUrl: entity.parent_source_url, relationshipType: entity.relationship_type },
    });
  }

  const { data: committedEntities, error: committedEntitiesError } = await supabase
    .from("batch_intake_entities")
    .select("creative_entity_id, entity_type, name")
    .eq("batch_intake_id", input.runId)
    .eq("approved", true)
    .eq("status", "committed")
    .in("entity_type", ["designer", "artist_artisan", "workshop"]);
  if (committedEntitiesError) throw new Error(committedEntitiesError.message);
  const creators = (committedEntities ?? []).filter((entity) =>
    typeof entity.creative_entity_id === "string" && typeof entity.name === "string",
  );
  if (creators.length > 0) {
    const { data: works, error: worksError } = await supabase
      .from("brand_catalogue_products")
      .select("id, source_url, designer_name")
      .in("designer_name", creators.map((entity) => entity.name as string));
    if (worksError) throw new Error(worksError.message);
    const creatorByName = new Map(creators.map((entity) =>
      [(entity.name as string).toLocaleLowerCase(), entity],
    ));
    for (const work of works ?? []) {
      const creator = creatorByName.get((work.designer_name as string).toLocaleLowerCase());
      if (!creator?.creative_entity_id) continue;
      const { error: linkError } = await supabase.from("creative_entity_works")
        .upsert({
          entity_id: creator.creative_entity_id,
          catalogue_product_id: work.id,
          project_id: input.projectId,
          relationship_type: creator.entity_type === "designer" ? "designed_by" : "created_by",
          source_url: work.source_url,
        }, {
          onConflict: "entity_id,catalogue_product_id,project_id",
          ignoreDuplicates: true,
        });
      if (linkError) throw new Error(`Could not link ${work.source_url} to ${creator.name}: ${linkError.message}`);
    }
  }
  return {
    committed: entityIdBySource.size,
    failures,
  };
}

export async function processBatchIntakeCommit(runId: string): Promise<void> {
  const supabase = getSupabaseAdmin();
  const run = await claimWorker(runId, ["committing"]);
  if (!run) return;
  const token = run.worker_token as string;
  const controller = new AbortController();
  activeBatchWorkers.set(runId, controller);
  const deadline = Date.now() + MAX_WORKER_MS;
  const leaseTimer = setInterval(() => {
    void keepWorkerLease(runId, token).catch((error) => {
      console.error("Batch Intake transfer lease refresh failed", { runId, error: errorText(error) });
    });
  }, 25_000);
  try {
    const { data: jobs, error: jobsError } = await supabase
      .from("batch_intake_brand_jobs")
      .select("*")
      .eq("batch_intake_id", runId)
      .order("job_order");
    if (jobsError) throw new Error(jobsError.message);

    let committed = 0;
    const failures: string[] = [];
    const jobsById = new Map<string, BrandJobRow>();
    const itemsById = new Map<string, BatchItemRow>();
    const commitBrands: BatchCommitBrand[] = [];
    for (const job of sortBatchBrandJobs((jobs ?? []) as BrandJobRow[])) {
      const { data: items, error: itemsError } = await supabase
        .from("batch_intake_items")
        .select("id, batch_intake_id, brand_job_id, identity_key, source_url, canonical_url, source_kinds, category_hints, status, extracted_data, approved, reviewed_at, needs_attention, duplicate_of_catalogue_product_id, brand_import_run_id, transfer_status, transfer_attempt_count, transfer_started_at, source_type, transfer_route")
        .eq("batch_intake_id", runId)
        .eq("brand_job_id", job.id)
        .eq("approved", true)
        .not("reviewed_at", "is", null)
        .in("status", ["extracted", "duplicate"])
        .order("created_at");
      if (itemsError) throw new Error(itemsError.message);
      const selected = (items ?? []) as BatchItemRow[];
      jobsById.set(job.id, job as BrandJobRow);
      for (const item of selected) itemsById.set(item.id, item);
      const brandItems = selected.filter((item) => item.transfer_route !== "global_catalogue");
      const globalItems = selected.filter((item) => item.transfer_route === "global_catalogue");
      if (globalItems.length > 0) {
        try {
          if (Date.now() >= deadline - 10_000) {
            failures.push(`${job.brand_name}: global catalogue transfer paused at the worker time budget.`);
          } else {
            await executeGlobalCatalogueChunk({
              projectId: run.project_id,
              runId,
              runName: run.name,
              job: job as BrandJobRow,
              items: globalItems,
              token,
              deadline,
            });
            committed += globalItems.length;
          }
        } catch (transferError) {
          if (transferError instanceof BatchControlRequested ||
            transferError instanceof BatchTaskDeletionRequested) throw transferError;
          const message = errorText(transferError);
          if (message.startsWith("Batch handoff reached its time budget")) {
            failures.push(`${job.brand_name}: ${message}`);
          } else {
            failures.push(`${job.brand_name}: ${message}`);
            await Promise.all(globalItems.map(async (item) => {
              const { error: itemError } = await supabase.from("batch_intake_items").update({
                transfer_status: "failed",
                transfer_error: message.slice(0, 2_000),
                error: `Handoff failed: ${message}`.slice(0, 2_000),
              }).eq("id", item.id);
              if (itemError) throw new Error(itemError.message);
              await recordDiagnostic({
                batch_intake_id: runId,
                brand_job_id: job.id,
                item_id: item.id,
                source_url: item.source_url,
                stage: "transfer_global_catalogue",
                status: "failed",
                finished_at: new Date().toISOString(),
                error: message,
              });
            }));
          }
        }
      }
      commitBrands.push({
        id: job.id,
        name: job.brand_name,
        websiteUrl: job.website_url,
        items: brandItems.map((item) => ({
          id: item.id,
          approved: item.approved,
          sourceUrl: item.source_url,
          categoryHints: item.category_hints,
        })),
      });
    }

    await commitApprovedBatchItems(commitBrands, {
      async importBrand(brand) {
        await checkBatchControl(runId);
        const job = jobsById.get(brand.id);
        const selected = brand.items
          .map((item) => itemsById.get(item.id))
          .filter((item): item is BatchItemRow => Boolean(item));
        if (!job) throw new Error(`Batch brand job ${brand.id} disappeared.`);
        try {
          if (Date.now() >= deadline - 10_000) {
            return { yielded: true };
          }
          await executeBrandImportChunk({
            projectId: run.project_id,
            runId,
            runName: run.name,
            job,
            items: selected,
            token,
            deadline,
            signal: controller.signal,
          });
          if (selected.length > 0) committed += selected.length;
          return { committed: selected.length };
        } catch (error) {
          if (controller.signal.aborted) await checkBatchControl(runId);
          if (error instanceof BatchControlRequested ||
            error instanceof BatchTaskDeletionRequested) throw error;
          const message = errorText(error);
          if (message.startsWith("Batch handoff reached its time budget")) {
            return { yielded: true };
          }
          failures.push(`${brand.name}: ${message}`);
          const { error: jobUpdateError } = await supabase
            .from("batch_intake_brand_jobs")
            .update({ status: "partial", error: message.slice(0, 2_000) })
            .eq("id", job.id);
          if (jobUpdateError) throw new Error(jobUpdateError.message);
          const { data: failedItems, error: itemUpdateError } = await supabase
            .from("batch_intake_items")
            .update({
              transfer_status: "failed",
              transfer_error: message.slice(0, 2_000),
              error: `Handoff failed: ${message}`.slice(0, 2_000),
            })
            .eq("batch_intake_id", runId)
            .eq("brand_job_id", job.id)
            .eq("transfer_status", "processing")
            .in("status", ["extracted", "duplicate"])
            .select("id, source_url");
          if (itemUpdateError) throw new Error(itemUpdateError.message);
          await Promise.all((failedItems ?? []).map((item) => recordDiagnostic({
            batch_intake_id: runId,
            brand_job_id: job.id,
            item_id: item.id as string,
            source_url: item.source_url as string,
            stage: "transfer",
            status: "failed",
            finished_at: new Date().toISOString(),
            error: message,
          })));
          await recordDiagnostic({
            batch_intake_id: runId,
            brand_job_id: job.id,
            source_url: job.website_url,
            stage: "transfer_brand_import",
            status: "failed",
            finished_at: new Date().toISOString(),
            progress: { products: selected.length },
            error: message,
          });
          await recordDiagnostic({
            batch_intake_id: runId,
            brand_job_id: job.id,
            source_url: job.website_url,
            stage: "transfer",
            status: "failed",
            finished_at: new Date().toISOString(),
            error: message,
          });
          return { failed: message };
        }
      },
    });

    const entityTransfer = await transferApprovedEntities({
      runId,
      projectId: run.project_id,
      token,
    });
    failures.push(...entityTransfer.failures);

    await heartbeat(runId, token, {
      committed_product_count: committed,
      committed_entity_count: entityTransfer.committed,
      progress_message: `Moved ${committed} approved work(s) and ${entityTransfer.committed} entities. ${failures.length ? `${failures.length} source group(s) need retry.` : ""}`,
    });

    const { data: committedRows, error: committedError } = await supabase
      .from("batch_intake_items")
      .select("id")
      .eq("batch_intake_id", runId)
      .eq("status", "committed");
    if (committedError) throw new Error(committedError.message);
    const { data: committedEntityRows, error: committedEntityError } = await supabase
      .from("batch_intake_entities")
      .select("id")
      .eq("batch_intake_id", runId)
      .eq("status", "committed");
    if (committedEntityError) throw new Error(committedEntityError.message);
    const { count: pendingCount, error: pendingError } = await supabase
      .from("batch_intake_items")
      .select("id", { count: "exact", head: true })
      .eq("batch_intake_id", runId)
      .eq("approved", true)
      .not("reviewed_at", "is", null)
      .in("status", ["extracted", "duplicate"]);
    if (pendingError) throw new Error(pendingError.message);
    const { count: pendingEntityCount, error: pendingEntityError } = await supabase
      .from("batch_intake_entities")
      .select("id", { count: "exact", head: true })
      .eq("batch_intake_id", runId)
      .eq("approved", true)
      .not("reviewed_at", "is", null)
      .in("entity_type", [...SUPPORTED_BATCH_ENTITY_TYPES])
      .in("status", ["extracted", "duplicate"]);
    if (pendingEntityError) throw new Error(pendingEntityError.message);
    await checkBatchControl(runId);
    const finalStatus = transferFinalStatus({
      committed: (committedRows?.length ?? 0) + (committedEntityRows?.length ?? 0),
      pending: (pendingCount ?? 0) + (pendingEntityCount ?? 0),
      failures: failures.length,
    });
    const now = new Date().toISOString();
    const { data: finalized, error: finalizeError } = await supabase
      .from("batch_intake_runs")
      .update({
        status: finalStatus,
        active_stage: finalStatus,
        current_brand_job_id: null,
        committed_product_count: committedRows?.length ?? 0,
        committed_entity_count: committedEntityRows?.length ?? 0,
        error: failures.length > 0 ? failures.join("\n").slice(0, 4_000) : null,
        progress_message: failures.length > 0
        ? "Some product or entity transfers failed. Retry the task to finish the remaining approved records."
        : ((pendingCount ?? 0) + (pendingEntityCount ?? 0)) > 0
          ? `Progress saved. Move the remaining ${(pendingCount ?? 0) + (pendingEntityCount ?? 0)} approved record(s) to continue.`
        : `Moved ${committedRows?.length ?? 0} work(s) and ${committedEntityRows?.length ?? 0} entity(ies) into the project.`,
        completed_at: finalStatus === "complete" ? now : null,
        worker_lease_at: now,
        last_progress_at: now,
        updated_at: now,
      })
      .eq("id", runId)
      .eq("worker_token", token)
      .is("control_request", null)
      .select("id")
      .maybeSingle();
    if (finalizeError) throw new Error(finalizeError.message);
    if (!finalized) {
      await checkBatchControl(runId);
      throw new Error("Batch Intake transfer worker lease was lost before finalizing the run.");
    }
    await recordDiagnostic({
      batch_intake_id: runId,
      stage: "transfer",
      status: finalStatus,
      finished_at: now,
      progress: {
        committed: committedRows?.length ?? 0,
        pending: pendingCount ?? 0,
        failedBrands: failures.length,
      },
    }).catch((diagnosticError) => {
      console.error("Could not save final Batch Intake transfer diagnostics", {
        runId,
        error: errorText(diagnosticError),
      });
    });
  } catch (error) {
    if (error instanceof BatchTaskDeletionRequested) {
      await finalizeBatchIntakeDeletion(runId, run.project_id, token);
      return;
    }
    let control: "pause" | "stop" | null = error instanceof BatchControlRequested ? error.control : null;
    if (!control && controller.signal.aborted) {
      try {
        await checkBatchControl(runId);
      } catch (controlError) {
        if (controlError instanceof BatchControlRequested) control = controlError.control;
        else if (controlError instanceof BatchTaskDeletionRequested) {
          await finalizeBatchIntakeDeletion(runId, run.project_id, token);
          return;
        }
        else throw controlError;
      }
    }

    if (control) {
      await finishBatchControl(runId, control, token);
    } else {
      const message = errorText(error).slice(0, 2_000);
      await heartbeat(runId, token, {
        status: "partial",
        active_stage: "transfer",
        error: message,
        progress_message: "Handoff stopped. Retry to continue; completed product links are retained.",
      }).catch(() => undefined);
      await recordDiagnostic({
        batch_intake_id: runId,
        stage: "transfer",
        status: "failed",
        finished_at: new Date().toISOString(),
        error: message,
      });
    }
  } finally {
    clearInterval(leaseTimer);
    if (activeBatchWorkers.get(runId) === controller) activeBatchWorkers.delete(runId);
    await releaseWorker(runId, token).catch(() => undefined);
  }
}

export async function recoverNextBatchIntakeWork(): Promise<boolean> {
  const supabase = getSupabaseAdmin();
  const { data: runs, error } = await supabase
    .from("batch_intake_runs")
    .select("id, project_id, status, worker_token, worker_lease_at, control_request, deletion_requested_at")
    .in("status", ["queued", "processing", "committing"])
    .order("updated_at", { ascending: true })
    .limit(50);
  if (error) throw new Error(`Could not scan Batch Intake work queue: ${error.message}`);

  for (const run of runs ?? []) {
    if (run.deletion_requested_at) {
      const deleted = await finalizeBatchIntakeDeletionIfIdle(run.id as string, run.project_id as string);
      if (deleted.deleted) return true;
      continue;
    }
    if (run.control_request) continue;
    const leaseFresh = Boolean(run.worker_token && run.worker_lease_at &&
      Date.now() - new Date(run.worker_lease_at as string).getTime() <= LEASE_STALE_MS);
    if (leaseFresh || (run.status !== "queued" && run.status !== "processing" && run.status !== "committing")) {
      continue;
    }

    await recordDiagnostic({
      batch_intake_id: run.id as string,
      stage: "recovery",
      status: "resumed",
      details: { previousStatus: run.status, staleLease: !leaseFresh },
    });
    if (run.status === "committing") await processBatchIntakeCommit(run.id as string);
    else await processBatchIntakeRun(run.id as string);
    return true;
  }
  return false;
}
