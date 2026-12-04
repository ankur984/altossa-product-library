"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useProject } from "@/components/project/ProjectContext";
import { CATEGORY_SLUGS, type CategorySlug } from "@/lib/productCategoryOptions";

const PAGE_SIZE = 24;

type BatchRun = {
  id: string;
  name: string;
  status: string;
  input_link_count: number;
  unique_link_count: number;
  duplicate_link_count: number;
  invalid_link_count: number;
  invalid_links: string[];
  brand_count: number;
  completed_brand_count: number;
  discovered_product_count: number;
  extracted_product_count: number;
  extracted_entity_count?: number;
  extracted_work_count?: number;
  uncertain_classification_count?: number;
  approved_entity_count?: number;
  committed_entity_count?: number;
  direct_product_count: number;
  category_product_count: number;
  brand_product_count: number;
  source_overlap_product_count: number;
  duplicate_product_count: number;
  failed_product_count: number;
  attention_count: number;
  approved_product_count: number;
  committed_product_count: number;
  progress_message: string | null;
  error: string | null;
  worker_lease_at: string | null;
  control_request?: "pause" | "stop" | null;
  active_stage?: string | null;
  current_brand_job_id?: string | null;
  last_progress_at?: string | null;
  deletion_requested_at?: string | null;
  updated_at: string;
};

type BatchJob = {
  id: string;
  brand_key: string;
  brand_name: string;
  website_url: string;
  status: string;
  discovery_complete: boolean;
  discovered_count: number;
  extracted_count: number;
  duplicate_count: number;
  failed_count: number;
  error: string | null;
  active_stage?: string | null;
  current_source_url?: string | null;
  last_progress_at?: string | null;
  attempt_count?: number;
  source_type?: string | null;
  classification_confidence?: number | null;
  classification_evidence?: string[];
};

type BatchItem = {
  id: string;
  brand_job_id: string;
  source_url: string;
  source_type?: string | null;
  classification_confidence?: number | null;
  classification_evidence?: string[];
  transfer_route?: "brand_import" | "global_catalogue";
  source_kinds: string[];
  category_hints: Array<{ slug: string; name: string }>;
  status: string;
  extracted_data: {
    name: string;
    brandName: string | null;
    categoryHint: string | null;
    categoryHintSource?: string | null;
    sourceCategoryHint?: string | null;
    description: string | null;
    imageUrls: string[];
  } | null;
  needs_attention: boolean;
  attention_reasons: string[];
  error: string | null;
  approved: boolean;
  reviewed_at: string | null;
};

type BatchEntity = {
  id: string;
  brand_job_id: string;
  entity_type: string;
  name: string;
  profile: string | null;
  location: string | null;
  discipline: string | null;
  materials: string[];
  website_url: string | null;
  source_url: string;
  image_urls: string[];
  parent_source_url: string | null;
  relationship_type: string | null;
  classification_confidence: number;
  classification_evidence: string[];
  status: string;
  approved: boolean;
  reviewed_at: string | null;
  error: string | null;
};

type Snapshot = {
  run: BatchRun;
  jobs: BatchJob[];
  items: BatchItem[];
  entities: BatchEntity[];
  totalItems: number;
  totalEntities: number;
  entityReviewTotals: {
    approved: number;
    unapproved: number;
    uncertain: number;
    ignored: number;
  };
  offset: number;
  entityOffset: number;
  hasMore: boolean;
  hasMoreEntities: boolean;
  leaseStale: boolean;
  stalled: boolean;
};

type DiagnosticEvent = {
  id: string;
  brand_job_id: string | null;
  item_id: string | null;
  source_url: string | null;
  stage: string;
  status: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
  retry_count: number;
  progress: Record<string, unknown>;
  error: string | null;
  details: Record<string, unknown>;
  created_at: string;
};

type RunSummary = Pick<BatchRun,
  "id" | "name" | "status" | "input_link_count" | "unique_link_count" | "duplicate_link_count" |
  "invalid_link_count" | "brand_count" | "completed_brand_count" | "discovered_product_count" |
  "extracted_product_count" | "extracted_entity_count" | "extracted_work_count" | "uncertain_classification_count" |
  "approved_entity_count" | "committed_entity_count" | "direct_product_count" | "category_product_count" | "brand_product_count" |
  "source_overlap_product_count" | "duplicate_product_count" | "failed_product_count" | "attention_count" | "approved_product_count" |
  "committed_product_count" | "progress_message" | "error" | "worker_lease_at" | "deletion_requested_at" | "updated_at">;

function statusLabel(status: string) {
  return status.replace(/_/g, " ");
}

function statusClass(status: string) {
  if (["complete", "review", "extracted", "committed"].includes(status)) return "border-emerald-500/30 bg-emerald-500/10 text-emerald-700";
  if (["failed", "partial", "stopped", "timeout"].includes(status)) return "border-rose-500/30 bg-rose-500/10 text-red-700";
  if (["processing", "committing", "extracting", "queued", "paused", "started", "retrying"].includes(status)) return "border-amber-500/30 bg-amber-500/10 text-amber-800";
  return "border-border bg-surface text-muted";
}

async function responseJson(response: Response) {
  const body = await response.json().catch(() => null);
  if (!response.ok) throw new Error(body?.error || `Request failed (${response.status}).`);
  return body;
}

export default function BatchIntakePage() {
  const { projectId } = useProject();
  const [name, setName] = useState("");
  const [urls, setUrls] = useState("");
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [runId, setRunId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [offset, setOffset] = useState(0);
  const [entityOffset, setEntityOffset] = useState(0);
  const [statusFilter, setStatusFilter] = useState("");
  const [brandFilter, setBrandFilter] = useState("");
  const [entityReview, setEntityReview] = useState("");
  const [search, setSearch] = useState("");
  const [appliedSearch, setAppliedSearch] = useState("");
  const [loadingRuns, setLoadingRuns] = useState(true);
  const [loadingSnapshot, setLoadingSnapshot] = useState(false);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnostics, setDiagnostics] = useState<DiagnosticEvent[]>([]);
  const [diagnosticsTotal, setDiagnosticsTotal] = useState(0);
  const [diagnosticsOffset, setDiagnosticsOffset] = useState(0);
  const [diagnosticsBrand, setDiagnosticsBrand] = useState("");
  const [diagnosticsStage, setDiagnosticsStage] = useState("");
  const [diagnosticsStatus, setDiagnosticsStatus] = useState("");
  const [loadingDiagnostics, setLoadingDiagnostics] = useState(false);
  const [diagnosticsError, setDiagnosticsError] = useState<string | null>(null);
  const [entityTypeChoices, setEntityTypeChoices] = useState<Record<string, string>>({});
  const [working, setWorking] = useState(false);
  const [deletingRunId, setDeletingRunId] = useState<string | null>(null);
  const [selectedRunIds, setSelectedRunIds] = useState<Set<string>>(new Set());
  const [bulkDeleteBusy, setBulkDeleteBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [invalidLinks, setInvalidLinks] = useState<string[]>([]);
  const autoResumeKey = useRef("");
  const actionLock = useRef(false);

  const loadRuns = useCallback(async () => {
    const response = await fetch(`/api/batch-intake?projectId=${encodeURIComponent(projectId)}`, { cache: "no-store" });
    const body = await responseJson(response);
    setRuns(body.runs ?? []);
    setSelectedRunIds((current) => new Set(
      [...current].filter((id) =>
        body.runs?.some((task: RunSummary) => task.id === id && !task.deletion_requested_at),
      ),
    ));
    setLoadingRuns(false);
    if (!runId && body.runs?.[0]?.id) setRunId(body.runs[0].id);
  }, [projectId, runId]);

  const loadSnapshot = useCallback(async (showLoading: boolean) => {
    if (!runId) return;
    if (showLoading) setLoadingSnapshot(true);
    const params = new URLSearchParams({
      projectId,
      offset: String(offset),
      entityOffset: String(entityOffset),
      limit: String(PAGE_SIZE),
      ...(entityReview ? { entityReview } : {}),
    });
    if (statusFilter) params.set("status", statusFilter);
    if (brandFilter) params.set("brandJobId", brandFilter);
    if (appliedSearch) params.set("search", appliedSearch);
    const response = await fetch(`/api/batch-intake/${encodeURIComponent(runId)}?${params}`, { cache: "no-store" });
    const body = await responseJson(response);
    setSnapshot(body);
    setLoadingSnapshot(false);
    setError(null);
    if (!["queued", "processing", "committing"].includes(body.run.status)) {
      setNotice((current) =>
        current === "Saved work is continuing in the background." ? null : current,
      );
    }
    if (!body.run.deletion_requested_at &&
      ["queued", "processing", "committing"].includes(body.run.status) &&
      !body.run.control_request &&
      (body.run.status === "queued" || body.leaseStale)) {
      const resumeKey = `${runId}:${body.run.status}:${body.run.updated_at}`;
      if (autoResumeKey.current !== resumeKey) {
        autoResumeKey.current = resumeKey;
        const resumeResponse = await fetch(`/api/batch-intake/${encodeURIComponent(runId)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId, action: "resume" }),
        });
        const resumeBody = await responseJson(resumeResponse);
        if (resumeBody.scheduled) setNotice("Saved work is continuing in the background.");
      }
    }
  }, [runId, projectId, offset, entityOffset, statusFilter, entityReview, brandFilter, appliedSearch]);

  const loadDiagnostics = useCallback(async () => {
    if (!runId) return;
    setLoadingDiagnostics(true);
    setDiagnosticsError(null);
    const params = new URLSearchParams({
      projectId,
      diagnostics: "1",
      offset: String(diagnosticsOffset),
      limit: "50",
    });
    if (diagnosticsBrand) params.set("brandJobId", diagnosticsBrand);
    if (diagnosticsStage) params.set("stage", diagnosticsStage);
    if (diagnosticsStatus) params.set("status", diagnosticsStatus);
    try {
      const body = await responseJson(await fetch(
        `/api/batch-intake/${encodeURIComponent(runId)}?${params}`,
        { cache: "no-store" },
      ));
      setDiagnostics(body.events ?? []);
      setDiagnosticsTotal(body.totalItems ?? 0);
    } catch (loadError) {
      setDiagnosticsError(loadError instanceof Error ? loadError.message : String(loadError));
    } finally {
      setLoadingDiagnostics(false);
    }
  }, [runId, projectId, diagnosticsOffset, diagnosticsBrand, diagnosticsStage, diagnosticsStatus]);

  useEffect(() => {
    if (!diagnosticsOpen) return;
    const timer = window.setTimeout(() => { void loadDiagnostics(); }, 0);
    return () => window.clearTimeout(timer);
  }, [diagnosticsOpen, loadDiagnostics]);

  useEffect(() => {
    let active = true;
    const load = async () => {
      try {
        await loadRuns();
      } catch (loadError) {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
          setLoadingRuns(false);
        }
      }
    };
    void load();
    return () => { active = false; };
  }, [loadRuns]);

  useEffect(() => {
    if (!runId) return;
    let active = true;
    const refresh = async (showLoading: boolean) => {
      try {
        await loadSnapshot(showLoading);
        await loadRuns();
        if (diagnosticsOpen) await loadDiagnostics();
      } catch (loadError) {
        if (active) {
          setError(loadError instanceof Error ? loadError.message : String(loadError));
          setLoadingSnapshot(false);
        }
      }
    };
    void refresh(true);
    const timer = window.setInterval(() => { void refresh(false); }, 4_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [runId, loadSnapshot, loadRuns, diagnosticsOpen, loadDiagnostics]);

  const createTask = async (event: React.FormEvent) => {
    event.preventDefault();
    if (bulkDeleteBusy || deletingRunId) return;
    setError(null);
    setNotice(null);
    setWorking(true);
    try {
      const body = await responseJson(await fetch("/api/batch-intake", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, name, urls }),
      }));
      setSnapshot(null);
      setRunId(body.run.id);
      setName("");
      setUrls("");
      setOffset(0);
      setStatusFilter("");
      setEntityReview("");
      setBrandFilter("");
      setAppliedSearch("");
      setInvalidLinks(body.invalidLinks ?? []);
      if (body.invalidCount > 0) setNotice(`${body.invalidCount} invalid URL(s) were skipped; ${body.run.unique_link_count} unique links were queued.`);
      await loadRuns();
    } catch (createError) {
      setError(createError instanceof Error ? createError.message : String(createError));
    } finally {
      setWorking(false);
    }
  };

  const requestTaskDeletion = async (task: RunSummary) =>
    responseJson(await fetch(`/api/batch-intake/${encodeURIComponent(task.id)}`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ projectId }),
    }));

  const deleteTask = async (task: RunSummary) => {
    if (bulkDeleteBusy || deletingRunId) return;
    const transferredProducts = task.committed_product_count;
    const transferredEntities = task.committed_entity_count ?? 0;
    const transferNote = transferredProducts + transferredEntities > 0
      ? ` ${transferredProducts} product(s) and ${transferredEntities} entity record(s) already transferred will be kept.`
      : " No products or entities have been transferred.";
    const confirmation = `Delete "${task.name}" task history, staged results, and diagnostics?${transferNote} This does not delete transferred catalogue products or brands.`;
    if (!window.confirm(confirmation)) return;
    setDeletingRunId(task.id);
    setError(null);
    try {
      const body = await requestTaskDeletion(task);
      setNotice(body.pending
        ? `Deletion requested for "${task.name}". Active work is stopping safely; transferred catalogue data will remain.`
        : `Deleted "${task.name}" task history and staged data. Transferred catalogue records were kept.`);
      setSelectedRunIds((current) => {
        const next = new Set(current);
        next.delete(task.id);
        return next;
      });
      await loadRuns();
      if (!body.pending) {
        setRuns((current) => current.filter((saved) => saved.id !== task.id));
      }
      if (runId === task.id) {
        setSnapshot(null);
        setRunId(runs.find((saved) => saved.id !== task.id)?.id ?? null);
      }
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : String(deleteError));
    } finally {
      setDeletingRunId(null);
    }
  };

  const deleteTasks = async (tasks: RunSummary[], scope: "selected" | "all") => {
    if (!tasks.length || bulkDeleteBusy || deletingRunId) return;
    const transferredProducts = tasks.reduce((total, task) => total + task.committed_product_count, 0);
    const transferredEntities = tasks.reduce((total, task) => total + (task.committed_entity_count ?? 0), 0);
    const activeCount = tasks.filter((task) =>
      ["queued", "processing", "committing"].includes(task.status),
    ).length;
    const description = scope === "all"
      ? `all ${tasks.length} deletable saved task(s)`
      : `${tasks.length} selected task(s)`;
    const confirmation = [
      `Delete ${description}: their task history, staged results, and diagnostics?`,
      activeCount ? `${activeCount} active task(s) will be safely cancelled first.` : "Any active work will be safely cancelled first.",
      transferredProducts || transferredEntities
        ? `${transferredProducts} transferred product(s) and ${transferredEntities} transferred entity record(s) will be kept.`
        : "No transferred catalogue records will be deleted.",
      "This does not delete products, brands, or entities already transferred to the project or Library.",
    ].join("\n\n");
    if (!window.confirm(confirmation)) return;

    setBulkDeleteBusy(true);
    setError(null);
    setNotice(null);
    const handledIds = new Set<string>();
    const failures: string[] = [];
    let deleted = 0;
    let pending = 0;
    try {
      for (const task of tasks) {
        try {
          const result = await requestTaskDeletion(task);
          handledIds.add(task.id);
          if (result.pending) pending++;
          else deleted++;
        } catch (deleteError) {
          failures.push(`${task.name}: ${deleteError instanceof Error ? deleteError.message : String(deleteError)}`);
        }
      }

      setSelectedRunIds((current) => new Set([...current].filter((id) => !handledIds.has(id))));
      await loadRuns();
      if (runId && handledIds.has(runId)) {
        setSnapshot(null);
        setRunId(runs.find((task) => !handledIds.has(task.id) && !task.deletion_requested_at)?.id ?? null);
      }
      setNotice(`Bulk deletion finished: ${deleted} deleted, ${pending} cancellation/deletion(s) pending, ${failures.length} failed.`);
      if (failures.length) setError(failures.join("\n"));
    } catch (refreshError) {
      setError(`Deletion requests were sent, but the saved task list could not be refreshed: ${refreshError instanceof Error ? refreshError.message : String(refreshError)}`);
    } finally {
      setBulkDeleteBusy(false);
    }
  };

  const runAction = async (action: "retry" | "move" | "resume" | "pause" | "stop") => {
    if (!runId || actionLock.current || bulkDeleteBusy || deletingRunId === runId) return;
    actionLock.current = true;
    setWorking(true);
    setError(null);
    setNotice(null);
    try {
      if (action === "move") {
        const previewBody = await responseJson(await fetch(`/api/batch-intake/${encodeURIComponent(runId)}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId, action: "preview" }),
        }));
        const preview = previewBody.preview;
        const confirmed = window.confirm([
          "Pre-transfer summary",
          "",
          `Products / works to add: ${preview.products} (${preview.brandImportProducts} to Brand Import, ${preview.globalLibraryProducts} to Global Library)`,
          `Duplicate products to skip / reconcile: ${preview.duplicateProducts}`,
          `Entities to add: ${preview.entities}`,
          `Duplicate entities to reuse: ${preview.duplicateEntities}`,
          `Approved relationships to add: ${preview.relationships}`,
          `Unsupported entity types: ${preview.unsupportedEntities} (${Object.entries(preview.unsupportedEntityTypes)
            .map(([type, count]) => `${type}: ${count}`).join(", ") || "none"})`,
          "",
          `Left out: ${preview.unapprovedProducts + preview.unapprovedEntities} unapproved, ${preview.uncertainEntities} uncertain, ${preview.ignoredEntities} ignored, ${preview.unsupportedEntities} unsupported types, ${preview.failedProducts + preview.failedEntities} failed.`,
          "Nothing unapproved, uncertain, or ignored will be transferred.",
          "",
          "Continue with this transfer?",
        ].join("\n"));
        if (!confirmed) return;
      }
      const body = await responseJson(await fetch(`/api/batch-intake/${encodeURIComponent(runId)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, action }),
      }));
      setNotice(action === "move"
        ? `Moving ${body.approvedCount} approved works and ${body.approvedEntityCount ?? 0} approved entities.`
        : action === "retry"
          ? "Retry queued; successful products and discovery results are retained."
          : action === "pause"
            ? body.pending ? "Pause requested. The current operation will finish before the task pauses." : "Task paused at a safe checkpoint."
            : action === "stop"
              ? body.pending ? "Stop requested. Active work will stop at the next safe checkpoint." : "Task stopped. Completed results are preserved."
              : "Saved work is continuing in the background.");
      await loadSnapshot(false);
      await loadRuns();
      if (diagnosticsOpen) await loadDiagnostics();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      actionLock.current = false;
      setWorking(false);
    }
  };

  const setApproved = async (item: BatchItem, approved: boolean) => {
    if (!runId) return;
    try {
      const response = await fetch(`/api/batch-intake/${encodeURIComponent(runId)}/items/${encodeURIComponent(item.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, approved }),
      });
      await responseJson(response);
      setSnapshot((current) => current ? {
        ...current,
        items: current.items.map((row) => row.id === item.id
          ? { ...row, approved, reviewed_at: approved ? new Date().toISOString() : null }
          : row),
        run: {
          ...current.run,
          approved_product_count: Math.max(0, current.run.approved_product_count + (approved ? 1 : -1)),
        },
      } : current);
    } catch (approvalError) {
      setError(approvalError instanceof Error ? approvalError.message : String(approvalError));
    }
  };

  const setEntityApproved = async (entity: BatchEntity, approved: boolean) => {
    if (!runId) return;
    const entityType = entityTypeChoices[entity.id] || (entity.entity_type === "unknown" ? undefined : entity.entity_type);
    if (entity.entity_type === "unknown" && approved && !entityType) {
      setError("Choose the correct entity type before approving this source.");
      return;
    }
    try {
      const body = await responseJson(await fetch(
        `/api/batch-intake/${encodeURIComponent(runId)}/entities/${encodeURIComponent(entity.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectId,
            approved,
            ...(entity.entity_type === "unknown" && entityType ? { entityType } : {}),
          }),
        },
      ));
      setSnapshot((current) => current ? {
        ...current,
        entities: current.entities.map((row) => row.id === entity.id
          ? {
            ...row,
            approved,
            reviewed_at: body.entity.reviewed_at,
            entity_type: body.entity.entity_type,
            status: body.entity.status,
          }
          : row),
      } : current);
      setError(null);
      await loadSnapshot(false);
    } catch (approvalError) {
      setError(approvalError instanceof Error ? approvalError.message : String(approvalError));
    }
  };

  const setEntityIgnored = async (entity: BatchEntity, ignored: boolean) => {
    if (!runId) return;
    try {
      await responseJson(await fetch(
        `/api/batch-intake/${encodeURIComponent(runId)}/entities/${encodeURIComponent(entity.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId, action: ignored ? "ignore" : "restore" }),
        },
      ));
      setEntityOffset(0);
      await loadSnapshot(false);
    } catch (ignoreError) {
      setError(ignoreError instanceof Error ? ignoreError.message : String(ignoreError));
    }
  };

  const mapItemCategory = async (item: BatchItem, categoryHint: string) => {
    if (!runId || !CATEGORY_SLUGS.includes(categoryHint as CategorySlug)) return;
    try {
      const body = await responseJson(await fetch(
        `/api/batch-intake/${encodeURIComponent(runId)}/items/${encodeURIComponent(item.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId, action: "map-category", categoryHint }),
        },
      ));
      setSnapshot((current) => current ? {
        ...current,
        items: current.items.map((row) => row.id === item.id
          ? { ...row, extracted_data: body.item.extracted_data, needs_attention: body.item.needs_attention, attention_reasons: body.item.attention_reasons }
          : row),
      } : current);
    } catch (mappingError) {
      setError(mappingError instanceof Error ? mappingError.message : String(mappingError));
    }
  };

  const approveVisible = async (approved: boolean) => {
    if (!snapshot) return;
    setWorking(true);
    setError(null);
    try {
      const reviewable = snapshot.items.filter((item) => ["extracted", "duplicate"].includes(item.status));
      await Promise.all(reviewable.map((item) => fetch(
        `/api/batch-intake/${encodeURIComponent(snapshot.run.id)}/items/${encodeURIComponent(item.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId, approved }),
        },
      ).then(responseJson)));
      const reviewableEntities = snapshot.entities.filter((entity) =>
        entity.status === "extracted" && entity.entity_type !== "unknown",
      );
      await Promise.all(reviewableEntities.map((entity) => fetch(
        `/api/batch-intake/${encodeURIComponent(snapshot.run.id)}/entities/${encodeURIComponent(entity.id)}`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId, approved }),
        },
      ).then(responseJson)));
      await loadSnapshot(false);
    } catch (approvalError) {
      setError(approvalError instanceof Error ? approvalError.message : String(approvalError));
    } finally {
      setWorking(false);
    }
  };

  const applySearch = (event: React.FormEvent) => {
    event.preventDefault();
    setOffset(0);
    setAppliedSearch(search.trim());
  };

  const run = snapshot?.run;
  const runActionsDisabled = bulkDeleteBusy || deletingRunId === runId;
  const selectableRuns = runs.filter((task) =>
    !task.deletion_requested_at && task.id !== deletingRunId,
  );
  const selectedTasks = selectableRuns.filter((task) => selectedRunIds.has(task.id));
  const allTasksSelected = selectableRuns.length > 0 && selectedTasks.length === selectableRuns.length;
  const canReview = run && ["review", "partial", "failed", "stopped"].includes(run.status);
  const polling = run && ["queued", "processing", "committing"].includes(run.status);
  const showRetry = run && ["review", "partial", "failed"].includes(run.status) &&
    (run.failed_product_count > 0 || snapshot?.jobs.some((job) => job.status === "partial" || job.status === "failed"));
  const sourceKindLabel = (kinds: string[]) =>
    kinds.map((kind) => kind === "product" ? "Direct product" : kind === "collection" ? "Category" : "Brand catalogue").join(" + ");

  return (
    <main className="h-full overflow-y-auto bg-background px-5 py-6 sm:px-8">
      <div className="mx-auto max-w-7xl space-y-6">
        <header className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-xs font-medium tracking-[0.2em] text-accent">Intake</p>
            <h1 className="mt-1 font-semibold text-3xl text-foreground">Batch Intake</h1>
            <p className="mt-2 max-w-2xl text-sm text-muted">
              Paste manufacturer, professional, gallery, marketplace, collection, and work URLs. Altossa Product Library classifies each source, stages uncertain cases for review, and keeps entity types distinct.
            </p>
          </div>
          {run && (
            <span className={`rounded-md border px-3 py-1 text-xs capitalize ${statusClass(run.status)}`}>
              {run.deletion_requested_at ? "deleting" : statusLabel(run.status)}
            </span>
          )}
        </header>

        {error && (
          <div role="alert" className="flex items-start justify-between gap-4 rounded-lg border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-red-700">
            <span>{error}</span>
            <button type="button" className="text-xs underline" onClick={() => { setError(null); void loadRuns(); if (runId) void loadSnapshot(true); }}>
              Retry loading
            </button>
          </div>
        )}
        {notice && <div role="status" className="rounded-lg border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-foreground">{notice}</div>}

        <section className="rounded-lg border border-border bg-surface p-5">
          <form onSubmit={createTask} className="grid gap-4 lg:grid-cols-[minmax(220px,0.7fr)_minmax(0,2fr)_150px_auto] lg:items-end">
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-muted">Task name</span>
              <input
                required
                maxLength={120}
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder="Spring client shortlist"
                className="h-10 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground outline-none focus:border-accent"
              />
            </label>
            <label className="block">
              <span className="mb-1.5 block text-xs font-medium text-muted">Mixed URL list</span>
              <textarea
                required
                rows={3}
                value={urls}
                onChange={(event) => setUrls(event.target.value)}
                placeholder={"Paste one URL per line, for example:\nhttps://brand.example/\nhttps://brand.example/collections/sofas\nhttps://brand.example/products/model"}
                className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2.5 font-mono text-xs text-foreground outline-none focus:border-accent"
              />
              <span className="mt-1 block text-[11px] text-muted">Up to 2,000 unique public links. Repeated links and tracking parameters are deduplicated.</span>
            </label>
            <button
              type="submit"
              disabled={working || bulkDeleteBusy || Boolean(deletingRunId)}
              className="h-10 rounded-lg bg-accent px-5 text-sm font-medium text-accent-foreground transition-opacity hover:opacity-90 disabled:opacity-50"
            >
              {working ? "Working…" : "Start intake"}
            </button>
          </form>
          {invalidLinks.length > 0 && (
            <details className="mt-3 text-xs text-amber-800">
              <summary>{invalidLinks.length} invalid link(s) were skipped</summary>
              <ul className="mt-2 space-y-1 pl-4">{invalidLinks.map((link, index) => <li key={`${link}-${index}`} className="break-all">{link}</li>)}</ul>
            </details>
          )}
        </section>

        <section className="grid gap-5 xl:grid-cols-[260px_minmax(0,1fr)]">
          <aside className="rounded-lg border border-border bg-surface p-4">
            <div className="mb-3 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-foreground">Saved tasks</h2>
              <button type="button" disabled={bulkDeleteBusy} onClick={() => void loadRuns()} className="text-xs text-accent hover:underline disabled:opacity-50">Refresh</button>
            </div>
            {loadingRuns ? <p className="py-6 text-center text-xs text-muted">Loading saved tasks…</p>
              : runs.length === 0 ? <p className="py-6 text-center text-xs text-muted">No intake tasks yet.</p>
                : <>
                  <div className="mb-3 space-y-2 border-b border-border pb-3">
                    <div className="flex items-center justify-between gap-2">
                      <label className="flex items-center gap-2 text-[10px] text-muted">
                        <input
                          type="checkbox"
                          checked={allTasksSelected}
                          disabled={bulkDeleteBusy || Boolean(deletingRunId) || selectableRuns.length === 0}
                          onChange={(event) => setSelectedRunIds(
                            event.target.checked
                              ? new Set(selectableRuns.map((task) => task.id))
                              : new Set(),
                          )}
                        />
                        Select all ({selectableRuns.length})
                      </label>
                      <button
                        type="button"
                        disabled={bulkDeleteBusy || Boolean(deletingRunId) || selectableRuns.length === 0}
                        onClick={() => void deleteTasks(selectableRuns, "all")}
                        className="rounded-md px-2 py-1 text-[10px] text-red-700 hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {bulkDeleteBusy ? "Deleting…" : `Delete all (${selectableRuns.length})`}
                      </button>
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[10px] text-muted">{selectedTasks.length} selected</span>
                      <button
                        type="button"
                        disabled={bulkDeleteBusy || Boolean(deletingRunId) || selectedTasks.length === 0}
                        onClick={() => void deleteTasks(selectedTasks, "selected")}
                        className="rounded-md border border-rose-500/30 px-2 py-1 text-[10px] text-red-700 hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Delete selected ({selectedTasks.length})
                      </button>
                    </div>
                    <p className="text-[10px] text-muted">Active tasks are safely cancelled first. Transferred catalogue records are kept.</p>
                  </div>
                  <div className="space-y-2">
                  {runs.map((saved) => (
                    <div
                      key={saved.id}
                      className={`rounded-lg border p-2 transition-colors ${runId === saved.id ? "border-accent/60 bg-accent/5" : "border-border hover:border-accent/30"}`}
                    >
                      <div className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          aria-label={`Select ${saved.name}`}
                          checked={selectedRunIds.has(saved.id)}
                          disabled={bulkDeleteBusy || Boolean(deletingRunId) || Boolean(saved.deletion_requested_at)}
                          onChange={(event) => setSelectedRunIds((current) => {
                            const next = new Set(current);
                            if (event.target.checked) next.add(saved.id);
                            else next.delete(saved.id);
                            return next;
                          })}
                          className="mt-2"
                        />
                        <div className="min-w-0 flex-1">
                          <button
                            type="button"
                            disabled={bulkDeleteBusy || Boolean(deletingRunId) || Boolean(saved.deletion_requested_at)}
                            onClick={() => { setSnapshot(null); setRunId(saved.id); setOffset(0); setEntityOffset(0); setStatusFilter(""); setEntityReview(""); setBrandFilter(""); setAppliedSearch(""); }}
                            className="w-full p-1 text-left disabled:cursor-not-allowed"
                          >
                            <span className="block truncate text-sm font-medium text-foreground">{saved.name}</span>
                            <span className="mt-1 flex items-center justify-between gap-2 text-[10px] text-muted">
                              <span className={`rounded-full border px-2 py-0.5 capitalize ${statusClass(saved.deletion_requested_at ? "stopped" : saved.status)}`}>
                                {saved.deletion_requested_at ? "deleting" : statusLabel(saved.status)}
                              </span>
                              <span>{saved.extracted_product_count} products</span>
                            </span>
                          </button>
                          <button
                            type="button"
                            disabled={bulkDeleteBusy || Boolean(deletingRunId) || Boolean(saved.deletion_requested_at)}
                            onClick={() => void deleteTask(saved)}
                            className="mt-1 w-full rounded-md px-1 py-1 text-left text-[10px] text-red-700 hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            {deletingRunId === saved.id
                              ? "Deleting…"
                              : saved.deletion_requested_at ? "Deletion pending…" : "Delete task"}
                          </button>
                        </div>
                      </div>
                    </div>
                  ))}
                  </div>
                </>}
          </aside>

          <section className="min-w-0 rounded-lg border border-border bg-surface p-4 sm:p-5">
            {!run && <div className="py-16 text-center text-sm text-muted">Create a task or select a saved one to see progress and review.</div>}
            {run && (
              <>
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="truncate font-semibold text-xl text-foreground">{run.name}</h2>
                    <p className="mt-1 text-xs text-muted">{run.progress_message || "Progress is saved as work completes."}</p>
                    {run.error && <p className="mt-2 text-xs text-amber-800">{run.error}</p>}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    {polling && (
                      <span className="rounded-lg border border-border px-3 py-2 text-xs text-muted">
                        {run.control_request === "pause" ? "Pausing at checkpoint…" : run.control_request === "stop" ? "Stopping at checkpoint…" : "Background task active"}
                      </span>
                    )}
                    {(run.status === "queued" || run.status === "paused" || snapshot?.leaseStale) && (
                      <button type="button" disabled={working || runActionsDisabled} onClick={() => void runAction("resume")} className="rounded-lg border border-border px-3 py-2 text-xs text-foreground hover:border-accent disabled:opacity-50">Resume task</button>
                    )}
                    {polling && !run.control_request && (
                      <>
                        <button type="button" disabled={working || runActionsDisabled} onClick={() => void runAction("pause")} className="rounded-lg border border-border px-3 py-2 text-xs text-foreground hover:border-accent disabled:opacity-50">Pause</button>
                        <button
                          type="button"
                          disabled={working || runActionsDisabled}
                          onClick={() => {
                            if (window.confirm("Stop this Batch Intake task? Completed results and diagnostics will be kept.")) {
                              void runAction("stop");
                            }
                          }}
                          className="rounded-lg border border-rose-500/40 px-3 py-2 text-xs text-red-700 hover:bg-rose-500/10 disabled:opacity-50"
                        >Stop</button>
                      </>
                    )}
                    {showRetry && (
                      <button type="button" disabled={working || runActionsDisabled} onClick={() => void runAction("retry")} className="rounded-lg border border-amber-500/40 px-3 py-2 text-xs text-amber-800 hover:bg-amber-500/10 disabled:opacity-50">Continue / retry sources</button>
                    )}
                    {canReview && (
                      <button type="button" disabled={working || runActionsDisabled ||
                        (run.approved_product_count <= run.committed_product_count &&
                          (run.approved_entity_count ?? 0) <= (run.committed_entity_count ?? 0))}
                        onClick={() => void runAction("move")}
                        className="rounded-lg bg-accent px-4 py-2 text-xs font-semibold text-accent-foreground hover:opacity-90 disabled:opacity-50">
                        {run.committed_product_count + (run.committed_entity_count ?? 0) > 0
                          ? `Move ${Math.max(0, run.approved_product_count - run.committed_product_count) +
                            Math.max(0, (run.approved_entity_count ?? 0) - (run.committed_entity_count ?? 0))} remaining`
                          : `Move ${run.approved_product_count + (run.approved_entity_count ?? 0)}`} to Project
                      </button>
                    )}
                  </div>
                </div>

                {snapshot?.stalled && (
                  <div role="status" className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-800">
                    This import is taking longer than expected.
                    {snapshot.leaseStale
                      ? " We'll resume from saved progress when possible."
                      : " We'll keep checking and continue automatically."}
                  </div>
                )}
                <p className="mt-2 text-[11px] text-muted">
                  Stage: <span className="text-foreground">{run.active_stage || "queued"}</span>
                  {run.current_brand_job_id && snapshot?.jobs.find((job) => job.id === run.current_brand_job_id) && (
                    <> · Brand: <span className="text-foreground">{snapshot?.jobs.find((job) => job.id === run.current_brand_job_id)?.brand_name}</span></>
                  )}
                  {run.last_progress_at && <> · Last progress {new Date(run.last_progress_at).toLocaleString()}</>}
                </p>

                <div className="mt-5 grid grid-cols-2 gap-2 md:grid-cols-4 2xl:grid-cols-9">
                  {[
                    ["Links", run.unique_link_count],
                    ["Source groups", `${run.completed_brand_count}/${run.brand_count}`],
                    ["Works", run.extracted_work_count ?? run.extracted_product_count],
                    ["People / orgs", run.extracted_entity_count ?? 0],
                    ["Needs classification", run.uncertain_classification_count ?? 0],
                    ["Direct", run.direct_product_count],
                    ["From categories", run.category_product_count],
                    ["Manufacturer products", run.brand_product_count],
                    ["Source overlaps", run.source_overlap_product_count],
                    ["Duplicates", run.duplicate_product_count],
                    ["Failed / attention", `${run.failed_product_count} / ${run.attention_count}`],
                  ].map(([label, value]) => (
                    <div key={label} className="rounded-lg border border-border bg-background px-3 py-2">
                      <span className="block text-[10px] text-muted">{label}</span>
                      <span className="mt-1 block text-sm font-semibold text-foreground">{value}</span>
                    </div>
                  ))}
                </div>
                <p className="mt-2 text-[10px] text-muted">
                  Source totals can overlap; input duplicates: {run.duplicate_link_count} · invalid links: {run.invalid_link_count}.
                </p>
                {run.status === "committing" && (
                  <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-background"><div className="h-full w-1/3 animate-pulse rounded-full bg-accent" /></div>
                )}
                {run.status === "complete" && (
                  <p className="mt-3 text-xs text-emerald-700">Handoff complete: {run.committed_product_count} product(s) moved to the project. Batch tags are recorded on the Brand Import runs and newly added library products.</p>
                )}

                <div className="mt-5 flex flex-wrap items-end gap-2 border-y border-border py-3">
                  <label className="min-w-36">
                    <span className="mb-1 block text-[10px] text-muted">Source group</span>
                    <select value={brandFilter} onChange={(event) => { setBrandFilter(event.target.value); setOffset(0); }} className="h-9 w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground">
                      <option value="">All source groups</option>
                      {snapshot?.jobs.map((job) => <option key={job.id} value={job.id}>{job.brand_name}</option>)}
                    </select>
                  </label>
                  <label className="min-w-32">
                    <span className="mb-1 block text-[10px] text-muted">Result</span>
                    <select value={statusFilter} onChange={(event) => { setStatusFilter(event.target.value); setOffset(0); }} className="h-9 w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground">
                      <option value="">All results</option>
                      <option value="extracted">Extracted</option>
                      <option value="duplicate">Duplicates</option>
                      <option value="failed">Failed</option>
                      <option value="committed">Moved</option>
                      <option value="stopped">Stopped</option>
                    </select>
                  </label>
                  <form onSubmit={applySearch} className="flex min-w-48 flex-1 gap-2">
                    <label className="min-w-0 flex-1">
                      <span className="mb-1 block text-[10px] text-muted">Search source URL</span>
                      <input value={search} onChange={(event) => setSearch(event.target.value)} className="h-9 w-full rounded-lg border border-border bg-background px-3 text-xs text-foreground" placeholder="Search URLs" />
                    </label>
                    <button type="submit" className="mt-[18px] h-9 rounded-lg border border-border px-3 text-xs text-foreground hover:border-accent">Search</button>
                  </form>
                  {canReview && snapshot && (
                    <div className="flex gap-2">
                      <button type="button" disabled={working || runActionsDisabled} onClick={() => void approveVisible(true)} className="h-9 rounded-lg px-2 text-xs text-accent hover:underline disabled:opacity-50">Approve visible</button>
                      <button type="button" disabled={working || runActionsDisabled} onClick={() => void approveVisible(false)} className="h-9 rounded-lg px-2 text-xs text-muted hover:text-foreground disabled:opacity-50">Clear visible</button>
                    </div>
                  )}
                </div>

                <div className="mt-4 space-y-2">
                  {snapshot?.jobs.map((job) => (
                    <details key={job.id} className="rounded-lg border border-border px-3 py-2">
                      <summary className="flex cursor-pointer list-none flex-wrap items-center justify-between gap-2 text-xs">
                        <span className="font-medium text-foreground">{job.brand_name}</span>
                        <span className="flex items-center gap-2 text-muted">
                          <span>{job.extracted_count} extracted · {job.duplicate_count} duplicates · {job.failed_count} failed</span>
                          <span className={`rounded-full border px-2 py-0.5 capitalize ${statusClass(job.status)}`}>{statusLabel(job.status)}</span>
                        </span>
                      </summary>
                      <div className="mt-2 space-y-1 border-t border-border pt-2 text-[11px] text-muted">
                        <a href={job.website_url} target="_blank" rel="noreferrer" className="break-all text-accent hover:underline">{job.website_url}</a>
                        {job.source_type && <p>Detected type: {statusLabel(job.source_type)} · {Math.round((job.classification_confidence ?? 0) * 100)}% confidence</p>}
                        {job.classification_evidence?.length ? <p>Evidence: {job.classification_evidence.join("; ")}</p> : null}
                        <p>{job.discovery_complete ? "Discovery complete for submitted sources." : "Some submitted sources still need discovery/retry."} · {job.discovered_count} product URLs discovered</p>
                        <p>Stage: {job.active_stage || job.status} · Attempts: {job.attempt_count ?? 0}{job.last_progress_at ? ` · Last progress ${new Date(job.last_progress_at).toLocaleString()}` : ""}</p>
                        {job.current_source_url && <a href={job.current_source_url} target="_blank" rel="noreferrer" className="block break-all text-accent hover:underline">{job.current_source_url}</a>}
                        {job.error && <p className="text-amber-800">{job.error}</p>}
                      </div>
                    </details>
                  ))}
                </div>

                <section className="mt-4 overflow-hidden rounded-lg border border-border">
                  <div className="flex flex-wrap items-center justify-between gap-3 bg-background px-3 py-2.5">
                    <button
                      type="button"
                      aria-expanded={diagnosticsOpen}
                      onClick={() => setDiagnosticsOpen((open) => !open)}
                      className="text-left text-xs font-medium text-foreground hover:text-accent"
                    >
                      {diagnosticsOpen ? "Hide" : "Show"} Run History / Diagnostics
                      {diagnosticsOpen && ` · ${diagnosticsTotal} event(s)`}
                    </button>
                    <a
                      href={`/api/batch-intake/${encodeURIComponent(run.id)}?projectId=${encodeURIComponent(projectId)}&diagnostics=1&export=1`}
                      className="text-xs text-accent hover:underline"
                    >Export latest 1,000</a>
                  </div>
                  {diagnosticsOpen && (
                    <div className="space-y-3 border-t border-border p-3">
                      <div className="grid gap-2 sm:grid-cols-3">
                        <label className="text-[10px] text-muted">
                          Brand
                          <select
                            value={diagnosticsBrand}
                            onChange={(event) => { setDiagnosticsBrand(event.target.value); setDiagnosticsOffset(0); }}
                            className="mt-1 h-9 w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground"
                          >
                            <option value="">All brands</option>
                            {(snapshot?.jobs ?? []).map((job) => <option key={job.id} value={job.id}>{job.brand_name}</option>)}
                          </select>
                        </label>
                        <label className="text-[10px] text-muted">
                          Stage
                          <select
                            value={diagnosticsStage}
                            onChange={(event) => { setDiagnosticsStage(event.target.value); setDiagnosticsOffset(0); }}
                            className="mt-1 h-9 w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground"
                          >
                            <option value="">All stages</option>
                            {["url_parsing", "classification", "brand_identity", "brand_discovery", "category_discovery", "entity_discovery", "product_extraction", "duplicate_detection", "staging", "review", "transfer_brand_import", "transfer_global_catalogue", "transfer_entity", "transfer_entities", "transfer", "control", "retry", "recovery", "task_deletion", "brand_job", "run"].map((stage) => <option key={stage} value={stage}>{statusLabel(stage)}</option>)}
                          </select>
                        </label>
                        <label className="text-[10px] text-muted">
                          Status
                          <select
                            value={diagnosticsStatus}
                            onChange={(event) => { setDiagnosticsStatus(event.target.value); setDiagnosticsOffset(0); }}
                            className="mt-1 h-9 w-full rounded-lg border border-border bg-background px-2 text-xs text-foreground"
                          >
                            <option value="">All statuses</option>
                            {["started", "completed", "failed", "timeout", "retrying", "requested", "resumed", "paused", "stopped", "partial", "complete", "review", "queued"].map((status) => <option key={status} value={status}>{statusLabel(status)}</option>)}
                          </select>
                        </label>
                      </div>
                      {diagnosticsError && (
                        <div role="alert" className="flex items-center justify-between gap-2 text-xs text-red-700">
                          <span>{diagnosticsError}</span>
                          <button type="button" onClick={() => void loadDiagnostics()} className="underline">Retry</button>
                        </div>
                      )}
                      <p className="text-[10px] text-muted">Live timeline · refreshes every 4 seconds while this panel is open.</p>
                      {loadingDiagnostics ? <p className="py-4 text-center text-xs text-muted">Loading diagnostics…</p>
                        : diagnostics.length === 0 ? <p className="py-4 text-center text-xs text-muted">No events match these filters.</p>
                          : <ol className="space-y-2 border-l border-border pl-3">
                            {[...diagnostics].reverse().map((event) => {
                              const brand = String(event.details?.brandName ?? "") ||
                                snapshot?.jobs.find((job) => job.id === event.brand_job_id)?.brand_name;
                              return (
                                <details key={event.id} className="relative rounded-lg border border-border bg-background px-3 py-2">
                                  <span aria-hidden="true" className="absolute -left-[18px] top-3 h-2 w-2 rounded-full bg-accent" />
                                  <summary className="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-[11px]">
                                    <span className="font-medium text-foreground">{brand || "Run"} · {statusLabel(event.stage)}</span>
                                    <span className="flex items-center gap-2 text-muted">
                                      <span>{event.retry_count ? `retry ${event.retry_count} · ` : ""}{event.duration_ms != null ? `${event.duration_ms}ms · ` : ""}{new Date(event.created_at).toLocaleString()}</span>
                                      <span className={`rounded-full border px-2 py-0.5 capitalize ${statusClass(event.status)}`}>{statusLabel(event.status)}</span>
                                    </span>
                                  </summary>
                                  <div className="mt-2 space-y-1 break-words border-t border-border pt-2 text-[10px] text-muted">
                                    {event.source_url && <a href={event.source_url} target="_blank" rel="noreferrer" className="block break-all text-accent hover:underline">{event.source_url}</a>}
                                    {typeof event.details?.taskName === "string" && <p>Task: {event.details.taskName}</p>}
                                    {event.error && <p className="text-red-700">{event.error}</p>}
                                    {Object.keys(event.progress ?? {}).length > 0 && <p>Progress: {JSON.stringify(event.progress)}</p>}
                                    {Object.keys(event.details ?? {}).length > 0 && <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{JSON.stringify(event.details, null, 2)}</pre>}
                                  </div>
                                </details>
                              );
                            })}
                          </ol>}
                      <div className="flex items-center justify-between text-[10px] text-muted">
                        <span>{diagnosticsTotal} event(s)</span>
                        <div className="flex items-center gap-2">
                          <button type="button" disabled={diagnosticsOffset === 0 || loadingDiagnostics} onClick={() => setDiagnosticsOffset(Math.max(0, diagnosticsOffset - 50))} className="rounded border border-border px-2 py-1 disabled:opacity-40">Previous</button>
                          <button type="button" disabled={diagnosticsOffset + diagnostics.length >= diagnosticsTotal || loadingDiagnostics} onClick={() => setDiagnosticsOffset(diagnosticsOffset + 50)} className="rounded border border-border px-2 py-1 disabled:opacity-40">Next</button>
                        </div>
                      </div>
                    </div>
                  )}
                </section>

                <section className="mt-4 rounded-lg border border-border bg-background p-3">
                  <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
                    <div>
                      <h3 className="text-sm font-semibold text-foreground">People, organizations & collections</h3>
                      <p className="mt-0.5 text-[10px] text-muted">
                        {snapshot?.totalEntities ?? 0} matching records · review and approve individually
                      </p>
                    </div>
                    <label className="min-w-40 text-[10px] text-muted">
                      Review state
                      <select
                        value={entityReview}
                        onChange={(event) => { setEntityReview(event.target.value); setEntityOffset(0); }}
                        className="mt-1 h-9 w-full rounded-lg border border-border bg-surface px-2 text-xs text-foreground"
                      >
                        <option value="">All source records</option>
                        <option value="approved">Approved ({snapshot?.entityReviewTotals.approved ?? 0})</option>
                        <option value="unapproved">Unapproved ({snapshot?.entityReviewTotals.unapproved ?? 0})</option>
                        <option value="uncertain">Uncertain ({snapshot?.entityReviewTotals.uncertain ?? 0})</option>
                        <option value="ignored">Ignored / not an entity ({snapshot?.entityReviewTotals.ignored ?? 0})</option>
                      </select>
                    </label>
                  </div>
                  {snapshot?.entities.length ? (
                    <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                      {snapshot.entities.map((entity) => {
                        const entityType = entityTypeChoices[entity.id] ||
                          (entity.entity_type === "unknown" ? "" : entity.entity_type);
                        const reviewable = canReview && ["extracted", "uncertain", "duplicate", "failed"].includes(entity.status);
                        return (
                          <article key={entity.id} className="rounded-lg border border-border bg-surface p-3">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="line-clamp-2 text-sm font-medium text-foreground">{entity.name}</p>
                                <p className="mt-1 text-[10px] capitalize text-muted">
                                  {statusLabel(entity.entity_type)} · {Math.round(entity.classification_confidence * 100)}% confidence
                                </p>
                              </div>
                              <span className={`shrink-0 rounded-full border px-2 py-0.5 capitalize ${statusClass(entity.status)}`}>
                                {statusLabel(entity.status)}
                              </span>
                            </div>
                            {entity.profile && <p className="mt-2 line-clamp-3 text-xs text-muted">{entity.profile}</p>}
                            {(entity.location || entity.discipline) && (
                              <p className="mt-2 text-[10px] text-muted">
                                {[entity.location, entity.discipline].filter(Boolean).join(" · ")}
                              </p>
                            )}
                            {entity.materials?.length > 0 && <p className="mt-1 text-[10px] text-muted">Materials: {entity.materials.join(", ")}</p>}
                            {reviewable && entity.status !== "ignored" && (
                              <div className="mt-3 flex items-center justify-between gap-2">
                                {entity.entity_type === "unknown" ? (
                                  <select
                                    value={entityType}
                                    onChange={(event) => setEntityTypeChoices((current) => ({ ...current, [entity.id]: event.target.value }))}
                                    className="h-8 min-w-0 flex-1 rounded-lg border border-border bg-background px-2 text-[11px] text-foreground"
                                    aria-label={`Classify ${entity.name}`}
                                  >
                                    <option value="">Choose type…</option>
                                    {["designer", "artist_artisan", "workshop", "association", "directory", "gallery_curator", "marketplace"].map((type) =>
                                      <option key={type} value={type}>{statusLabel(type)}</option>,
                                    )}
                                  </select>
                                ) : <span className="text-[10px] text-muted">Confirm source type</span>}
                                <label className="flex items-center gap-1.5 text-xs text-foreground">
                                  <input
                                    type="checkbox"
                                    checked={entity.approved}
                                    disabled={runActionsDisabled || entity.status === "failed" || (entity.entity_type === "unknown" && !entityType)}
                                    onChange={(event) => void setEntityApproved(entity, event.target.checked)}
                                  />
                                  Approve
                                </label>
                              </div>
                            )}
                            {canReview && entity.status !== "committed" && (
                              <button
                                type="button"
                                disabled={runActionsDisabled}
                                onClick={() => void setEntityIgnored(entity, entity.status !== "ignored")}
                                className="mt-2 text-[10px] text-muted underline hover:text-foreground disabled:cursor-not-allowed disabled:opacity-50"
                              >
                                {entity.status === "ignored" ? "Restore to review" : "Mark as not an entity"}
                              </button>
                            )}
                            {(entity.classification_evidence?.length > 0 || entity.status === "uncertain") && (
                              <details className="mt-2 rounded-md border border-border bg-background px-2 py-1.5 text-[10px] text-muted">
                                <summary className="cursor-pointer">Source evidence & review details</summary>
                                {entity.profile && <p className="mt-2 whitespace-pre-wrap">{entity.profile}</p>}
                                {entity.classification_evidence?.length > 0 && (
                                  <ul className="mt-2 list-disc space-y-1 pl-4">
                                    {entity.classification_evidence.map((evidence, index) => <li key={`${entity.id}-evidence-${index}`}>{evidence}</li>)}
                                  </ul>
                                )}
                              </details>
                            )}
                            {entity.parent_source_url && (
                              <p className="mt-2 text-[10px] text-muted">
                                Relationship: {statusLabel(entity.relationship_type ?? "associated_with")}
                              </p>
                            )}
                            {entity.error && <p className="mt-2 text-[10px] text-red-700">{entity.error}</p>}
                            <a href={entity.source_url} target="_blank" rel="noreferrer" className="mt-2 block truncate text-[10px] text-accent hover:underline">
                              {entity.source_url}
                            </a>
                          </article>
                        );
                      })}
                    </div>
                  ) : <p className="py-5 text-center text-xs text-muted">No entity profiles have been staged yet.</p>}
                  <div className="mt-3 flex items-center justify-between text-[10px] text-muted">
                    <span>{snapshot ? `${snapshot.entityOffset + (snapshot.entities.length ? 1 : 0)}–${snapshot.entityOffset + snapshot.entities.length} of ${snapshot.totalEntities}` : "—"}</span>
                    <div className="flex items-center gap-2">
                      <button type="button" disabled={entityOffset === 0 || loadingSnapshot} onClick={() => setEntityOffset(Math.max(0, entityOffset - PAGE_SIZE))} className="rounded border border-border px-2 py-1 disabled:opacity-40">Previous</button>
                      <button type="button" disabled={!snapshot?.hasMoreEntities || loadingSnapshot} onClick={() => setEntityOffset(entityOffset + PAGE_SIZE)} className="rounded border border-border px-2 py-1 disabled:opacity-40">Next</button>
                    </div>
                  </div>
                </section>

                <div className="mt-5 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs text-muted">
                    {loadingSnapshot ? "Loading products…" : `${snapshot?.totalItems ?? 0} staged product URL(s) · ${snapshot?.run.approved_product_count ?? 0} approved`}
                  </p>
                  <div className="flex items-center gap-2">
                    <button type="button" disabled={offset === 0 || loadingSnapshot} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))} className="rounded-lg border border-border px-3 py-1.5 text-xs text-foreground disabled:opacity-40">Previous</button>
                    <span className="text-xs text-muted">{snapshot ? `${snapshot.offset + (snapshot.items.length ? 1 : 0)}–${snapshot.offset + snapshot.items.length} of ${snapshot.totalItems}` : "—"}</span>
                    <button type="button" disabled={!snapshot?.hasMore || loadingSnapshot} onClick={() => setOffset(offset + PAGE_SIZE)} className="rounded-lg border border-border px-3 py-1.5 text-xs text-foreground disabled:opacity-40">Next</button>
                  </div>
                </div>

                {loadingSnapshot && !snapshot ? (
                  <div className="py-12 text-center text-sm text-muted">Loading saved progress…</div>
                ) : snapshot?.items.length ? (
                  <div className="mt-3 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
                    {snapshot.items.map((item) => {
                      const image = item.extracted_data?.imageUrls?.[0];
                      const selectable = canReview && ["extracted", "duplicate"].includes(item.status);
                      return (
                        <article key={item.id} className="overflow-hidden rounded-lg border border-border bg-background">
                          <div className="relative flex h-44 items-center justify-center bg-surface">
                            {image ? (
                              // eslint-disable-next-line @next/next/no-img-element
                              <img src={image} alt={item.extracted_data?.name ?? "Product"} loading="lazy" className="h-full w-full object-contain p-3" />
                            ) : <span className="text-xs text-muted">No image extracted</span>}
                            {selectable && (
                              <label className="absolute left-3 top-3 flex items-center gap-2 rounded-lg border border-border bg-background/90 px-2 py-1 text-xs text-foreground">
                                <input type="checkbox" checked={item.approved} disabled={runActionsDisabled} onChange={(event) => void setApproved(item, event.target.checked)} />
                                Approve
                              </label>
                            )}
                          </div>
                          <div className="space-y-2 p-3">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="line-clamp-2 text-sm font-medium text-foreground">{item.extracted_data?.name ?? item.source_url}</p>
                                <p className="mt-0.5 text-xs text-muted">{item.extracted_data?.brandName || "Brand pending"} · {item.extracted_data?.sourceCategoryHint || item.category_hints?.map((hint) => hint.name).join(" / ") || "Category pending"}</p>
                              </div>
                              <span className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] capitalize ${statusClass(item.status)}`}>{statusLabel(item.status)}</span>
                            </div>
                            <p className="text-[10px] text-muted">{sourceKindLabel(item.source_kinds ?? [])}</p>
                            {item.source_type && (
                              <p className="text-[10px] capitalize text-muted">
                                Work source: {statusLabel(item.source_type)} · {Math.round((item.classification_confidence ?? 0) * 100)}% confidence · {item.transfer_route === "global_catalogue" ? "Global Library" : "Brand Import"}
                              </p>
                            )}
                            {item.classification_evidence?.length ? (
                              <p className="text-[10px] text-muted">Evidence: {item.classification_evidence.join("; ")}</p>
                            ) : null}
                            {selectable && item.source_type === "individual_product_work" &&
                              item.extracted_data?.sourceCategoryHint && (
                                <label className="block text-[10px] text-muted">
                                  Source category: {item.extracted_data.sourceCategoryHint}. Optional taxonomy mapping:
                                  <select
                                    disabled={runActionsDisabled}
                                    value={item.extracted_data.categoryHintSource === "manual"
                                      ? item.extracted_data.categoryHint ?? ""
                                      : ""}
                                    onChange={(event) => void mapItemCategory(item, event.target.value)}
                                    className="mt-1 h-8 w-full rounded-lg border border-border bg-surface px-2 text-xs text-foreground"
                                  >
                                    <option value="">Keep source category; no taxonomy mapping</option>
                                    {CATEGORY_SLUGS.map((slug) => (
                                      <option key={slug} value={slug}>
                                        {slug.split("-").map((part) => part[0].toUpperCase() + part.slice(1)).join(" ")}
                                      </option>
                                    ))}
                                  </select>
                                </label>
                              )}
                            {item.needs_attention && <p className="text-[11px] text-amber-800">{item.attention_reasons?.join(" ") || "Needs review."}</p>}
                            {item.error && <p className="text-[11px] text-red-700">{item.error}</p>}
                            <a href={item.source_url} target="_blank" rel="noreferrer" title={item.source_url} className="block truncate text-[10px] text-accent hover:underline">{item.source_url}</a>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                ) : (
                  <div className="py-12 text-center text-sm text-muted">
                    {snapshot?.totalItems ? "No products match these filters." : polling ? "Discovery is finding products; results will appear as work completes." : "No product URLs have been staged yet."}
                  </div>
                )}
              </>
            )}
          </section>
        </section>
      </div>
    </main>
  );
}
