"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useProject } from "@/components/project/ProjectContext";
import { useCatalogCache } from "@/components/project/CatalogCacheContext";
import { useChat } from "@/components/chat/ChatContext";
import { useProjectPresentation } from "@/components/project/ProjectPresentationContext";
import type { CatalogueProduct, ExtractProgressEvent } from "@/lib/bulk/brandCatalogueService";
import type { CatalogueReconciliationPreview } from "@/lib/bulk/catalogueReconciliation";
import type { BrandCatalogueQaIssue, BrandCatalogueQaReport } from "@/lib/bulk/brandCatalogueQaCore";
import { canonicalProductCategoryLabel } from "@/lib/categoryLabel";

type Phase = "idle" | "discovering" | "extracting" | "paused" | "stopped" | "done" | "error";

interface ProgressState {
  phase: Phase;
  message: string;
  processed: number;
  added: number;
  duplicates: number;
  failed: number;
  total: number;
  hasMore: boolean;
  truncated: boolean;
  brandId: string | null;
  brandName: string | null;
  runId: string | null;
  failureDetails: Record<string, string>;
}

const PRODUCT_PAGE_SIZE = 36;
const ALL_CATEGORY_NAMES: string[] = [];
type BrandCategoryCount = { name: string; count: number; categoryId: string | null; sourceNames?: string[] };
type BrandBuckets = Record<string, {
  name: string;
  products: CatalogueProduct[];
  archivedAt: string | null;
  productCount: number;
  activeProductCount: number;
  archivedDuplicateCount: number;
  categories: BrandCategoryCount[];
}>;
type SavedBrandBucket = {
  id: string;
  name: string;
  archivedAt: string | null;
  products?: CatalogueProduct[];
  productCount?: number;
  activeProductCount?: number;
  archivedDuplicateCount?: number;
  categories?: BrandCategoryCount[];
};

function bucketsFromSavedBrands(brands: SavedBrandBucket[] | undefined): BrandBuckets {
  return Object.fromEntries((brands ?? []).map((brand) => [brand.id, {
    name: brand.name,
    products: brand.products ?? [],
    archivedAt: brand.archivedAt ?? null,
    productCount: brand.productCount ?? brand.products?.length ?? 0,
    activeProductCount: brand.activeProductCount
      ?? brand.products?.filter((product) => !product.duplicate_of_id).length
      ?? 0,
    archivedDuplicateCount: brand.archivedDuplicateCount
      ?? brand.products?.filter((product) => Boolean(product.duplicate_of_id)).length
      ?? 0,
    categories: brand.categories ?? [],
  }]));
}

// ─── Catalogue product card ───────────────────────────────────────────────────

function CatalogCard({
  product, selected, alreadyInProject, onToggle,
}: {
  product: CatalogueProduct; selected: boolean; alreadyInProject: boolean; onToggle: (id: string) => void;
}) {
  const img = product.primary_image_url ?? (Array.isArray(product.images) ? product.images[0] : null);
  return (
    <div
      className={`group relative flex min-w-0 flex-col overflow-hidden rounded-lg border transition-all
        ${selected
          ? "border-accent"
          : alreadyInProject
            ? "cursor-pointer border-border opacity-75"
            : "border-border hover:border-accent/40"}`}
    >
      <button
        type="button"
        onClick={() => onToggle(product.id)}
        aria-pressed={selected}
        aria-label={`${selected ? "Deselect" : "Select"} ${product.name}`}
        className="relative flex min-w-0 w-full flex-1 flex-col text-left disabled:cursor-default"
      >
        {!alreadyInProject && (
          <div className={`absolute right-2.5 top-2.5 z-10 h-5 w-5 rounded-full border-2 transition-colors
            ${selected ? "border-accent bg-accent" : "border-border bg-surface"}`}>
            {selected && (
              <svg className="h-full w-full p-0.5 text-accent-foreground" viewBox="0 0 12 12" fill="none">
                <path d="M2 6l3 3 5-5" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
              </svg>
            )}
          </div>
        )}
        {alreadyInProject && (
          <div className="absolute right-2.5 top-2.5 z-10 rounded-full bg-surface/90 border border-border px-1.5 py-0.5 text-[9px] text-muted">
            In project
          </div>
        )}
        <div className="relative h-48 w-full overflow-hidden bg-background sm:h-52">
          {img ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={img} alt={product.name}
              loading="lazy"
              decoding="async"
              className="h-full w-full object-contain p-3 transition-transform duration-300 group-hover:scale-[1.03]"
              onError={(e) => { (e.target as HTMLImageElement).style.display = "none"; }}
            />
          ) : (
            <div className="flex h-full items-center justify-center text-2xl text-muted">-</div>
          )}
        </div>
        <div className="flex flex-1 flex-col gap-0.5 border-t border-border bg-surface p-3">
          {canonicalProductCategoryLabel(product.category_name) && (
            <p className="truncate text-[10px] text-muted">{canonicalProductCategoryLabel(product.category_name)}</p>
          )}
          <p className="line-clamp-2 font-semibold text-[14px] leading-snug text-foreground">{product.name}</p>
          {product.batch_intake_name && (
            <p className="mt-1 truncate text-[9px] text-accent" title={`Batch Intake: ${product.batch_intake_name}`}>
              Batch: {product.batch_intake_name}
            </p>
          )}
        </div>
      </button>
      <a
        href={product.source_url}
        target="_blank"
        rel="noreferrer"
        className="block truncate border-t border-border bg-surface px-3 py-2 text-[10px] text-accent hover:underline"
        title={product.source_url}
      >
        {product.source_url}
      </a>
    </div>
  );
}

const MemoCatalogCard = memo(CatalogCard);

// ─── Main page ────────────────────────────────────────────────────────────────

export default function BrandImportPage() {
  const { projectId } = useProject();
  const { bumpCatalog } = useChat();
  const { selectedItems, toggleSelection, addSelections, removeSelections } = useProjectPresentation();
  const cache = useCatalogCache();
  const catalogueCacheKey = `brandCatalogue:v3:${projectId}`;
  const cachedBrands = cache.get<SavedBrandBucket[]>(catalogueCacheKey);

  const [url, setUrl] = useState(() => {
    try { return sessionStorage.getItem("brand-import-url") ?? ""; } catch { return ""; }
  });

  // Per-brand buckets: brandId → products
  const [brandBuckets, setBrandBuckets] = useState<BrandBuckets>(() => bucketsFromSavedBrands(cachedBrands));
  const [brandBucketsLoaded, setBrandBucketsLoaded] = useState(() => cache.isFresh(catalogueCacheKey));
  const [activeBrandId, setActiveBrandId] = useState<string | null>(() => cachedBrands?.[0]?.id ?? null);
  const [catalogueLoadError, setCatalogueLoadError] = useState("");
  const [brandPageLoading, setBrandPageLoading] = useState(false);
  const [brandPageError, setBrandPageError] = useState("");
  const [selectionError, setSelectionError] = useState("");
  const [selectionErrorAction, setSelectionErrorAction] = useState(true);
  const [productResultTotal, setProductResultTotal] = useState<number | null>(null);
  const [categoryFacetsLoading, setCategoryFacetsLoading] = useState(false);
  const [categoryFacetsError, setCategoryFacetsError] = useState("");
  const [productPageRefresh, setProductPageRefresh] = useState(0);
  const [categoryFacetRefresh, setCategoryFacetRefresh] = useState(0);
  const [archivedDuplicateProducts, setArchivedDuplicateProducts] = useState<CatalogueProduct[]>([]);
  const [archivedDuplicateTotal, setArchivedDuplicateTotal] = useState(0);
  const [archivedDuplicateBrandId, setArchivedDuplicateBrandId] = useState<string | null>(null);
  const [archivedDuplicateLoading, setArchivedDuplicateLoading] = useState(false);
  const [archivedDuplicateError, setArchivedDuplicateError] = useState("");
  const [archivedDuplicateRefresh, setArchivedDuplicateRefresh] = useState(0);
  const [selectingAll, setSelectingAll] = useState(false);
  const [showArchivedBrands, setShowArchivedBrands] = useState(false);
  const selected = useMemo(
    () => new Set(selectedItems.filter((item) => item.type === "catalogue_product").map((item) => item.id)),
    [selectedItems],
  );
  const [alreadyInProject, setAlreadyInProject] = useState<Set<string>>(new Set());
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [categoryFilterMenuOpen, setCategoryFilterMenuOpen] = useState(false);
  const [categoryFilterSearch, setCategoryFilterSearch] = useState("");
  const [productSearch, setProductSearch] = useState("");

  const [progress, setProgress] = useState<ProgressState>({
    phase: "idle", message: "", processed: 0, added: 0, duplicates: 0, failed: 0, total: 0,
    hasMore: false, truncated: false, brandId: null, brandName: null, runId: null, failureDetails: {},
  });
  const [progressDismissed, setProgressDismissed] = useState(false);
  const [controlPending, setControlPending] = useState<"pause" | "stop" | null>(null);
  const [controlError, setControlError] = useState("");

  const [adding, setAdding] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [deleteMessage, setDeleteMessage] = useState("");
  const [addResult, setAddResult] = useState<{ added: number; duplicates: number } | null>(null);
  const [categoryEdit, setCategoryEdit] = useState("");
  const [categoryMenuOpen, setCategoryMenuOpen] = useState(false);
  const [categorySaving, setCategorySaving] = useState(false);
  const [categoryResult, setCategoryResult] = useState("");
  const categoryFilterRef = useRef<HTMLDivElement>(null);
  const categoryPickerRef = useRef<HTMLDivElement>(null);
  const resumeInitializedRef = useRef(false);
  const [reconciliationOpen, setReconciliationOpen] = useState(false);
  const [reconciliationLoading, setReconciliationLoading] = useState(false);
  const [reconciliationApplying, setReconciliationApplying] = useState(false);
  const [reconciliationError, setReconciliationError] = useState("");
  const [reconciliationPreview, setReconciliationPreview] = useState<CatalogueReconciliationPreview | null>(null);
  const [selectedCorrectionIds, setSelectedCorrectionIds] = useState<Set<string>>(new Set());
  const [selectedDuplicateGroupIds, setSelectedDuplicateGroupIds] = useState<Set<string>>(new Set());
  const [duplicateKeepers, setDuplicateKeepers] = useState<Record<string, string>>({});
  const [restoringDuplicateId, setRestoringDuplicateId] = useState<string | null>(null);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [diagnosticsLoading, setDiagnosticsLoading] = useState(false);
  const [diagnosticsText, setDiagnosticsText] = useState("");
  const [diagnosticsError, setDiagnosticsError] = useState("");
  const [qaReport, setQaReport] = useState<BrandCatalogueQaReport | null>(null);
  const [qaBusy, setQaBusy] = useState(false);
  const [qaError, setQaError] = useState("");
  const [qaReviewOpen, setQaReviewOpen] = useState(false);
  const [qaSelectedIssueIds, setQaSelectedIssueIds] = useState<Set<string>>(new Set());
  const [qaApplying, setQaApplying] = useState(false);
  const [resumeFlag, setResumeFlag] = useState(0);
  const readerRef = useRef<ReadableStreamDefaultReader<Uint8Array> | null>(null);
  const runIdRef = useRef<string | null>(null);
  const retryModeRef = useRef(false);
  const qaProductIdsRef = useRef<Set<string>>(new Set());
  const qaQueueRef = useRef<Promise<void>>(Promise.resolve());
  const qaPendingJobsRef = useRef(0);
  // Set to true when a "done+hasMore" event has already scheduled the next
  // batch - prevents the stream-closure fallback from firing a duplicate resume.
  const hasMorePendingRef = useRef(false);
  const pageLoadsRef = useRef(new Set<string>());
  const brandBucketsRef = useRef(brandBuckets);
  brandBucketsRef.current = brandBuckets;
  const pageRequestRef = useRef<AbortController | null>(null);
  const pageRequestIdRef = useRef(0);
  const archivedDuplicateProductsRef = useRef(archivedDuplicateProducts);
  archivedDuplicateProductsRef.current = archivedDuplicateProducts;
  const archivedDuplicateTotalRef = useRef(archivedDuplicateTotal);
  archivedDuplicateTotalRef.current = archivedDuplicateTotal;
  const archivedDuplicateRequestRef = useRef<AbortController | null>(null);
  const archivedDuplicateRequestIdRef = useRef(0);

  const enqueueQa = useCallback((runId: string, productIds: string[]) => {
    const ids = [...new Set(productIds)];
    if (ids.length === 0) return;
    const batches = Array.from({ length: Math.ceil(ids.length / 50) }, (_, index) =>
      ids.slice(index * 50, (index + 1) * 50),
    );
    qaPendingJobsRef.current++;
    setQaBusy(true);
    setQaError("");
    const task = qaQueueRef.current
      .catch(() => {})
      .then(async () => {
        for (const batch of batches) {
          while (sessionStorage.getItem("brand-import-running") === projectId) {
            await new Promise((resolve) => window.setTimeout(resolve, 750));
          }
          const response = await fetch("/api/brand-catalogue/qa", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ action: "analyze", projectId, runId, productIds: batch }),
          });
          const data = await response.json().catch(() => null);
          if (!response.ok || !data?.report) {
            throw new Error(typeof data?.error === "string" ? data.error : "Catalogue QA could not finish.");
          }
          if (runIdRef.current === runId) {
            setQaReport(data.report as BrandCatalogueQaReport);
            setQaError(typeof data.report.error === "string" ? data.report.error : "");
          }
          const key = `brand-import-qa-product-ids:${projectId}:${runId}`;
          try {
            const stored = JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown;
            if (Array.isArray(stored)) {
              const remaining = stored.filter((id) => typeof id === "string" && !batch.includes(id));
              if (remaining.length > 0) sessionStorage.setItem(key, JSON.stringify(remaining));
              else sessionStorage.removeItem(key);
            }
          } catch {}
        }
      })
      .catch((error: unknown) => {
        if (runIdRef.current === runId) {
          setQaError(error instanceof Error ? error.message : "Catalogue QA could not finish.");
        }
      })
      .finally(() => {
        qaPendingJobsRef.current = Math.max(0, qaPendingJobsRef.current - 1);
        if (qaPendingJobsRef.current === 0) setQaBusy(false);
      });
    qaQueueRef.current = task;
  }, [projectId]);

  const loadBrandProductPage = useCallback(async (
    brandId: string,
    reset = false,
    categoryNames: string[] = [],
    search = "",
  ) => {
    const bucket = brandBucketsRef.current[brandId];
    if (!bucket) return;
    const offset = reset ? 0 : bucket.products.length;
    const requestKey = `${brandId}:${offset}:${categoryNames.join("|")}:${search}`;
    if (!reset && pageLoadsRef.current.has(requestKey)) return;
    pageLoadsRef.current.add(requestKey);
    if (reset) {
      pageRequestRef.current?.abort();
      setProductResultTotal(null);
      setBrandBuckets((previous) => ({
        ...previous,
        [brandId]: previous[brandId] ? { ...previous[brandId], products: [] } : previous[brandId],
      }));
    }
    const requestId = ++pageRequestIdRef.current;
    const controller = new AbortController();
    pageRequestRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    setBrandPageLoading(true);
    setBrandPageError("");
    try {
      const params = new URLSearchParams({
        projectId,
        brandId,
        offset: String(offset),
        limit: String(PRODUCT_PAGE_SIZE),
      });
      if (categoryNames.length > 0) params.set("categoryNames", JSON.stringify(categoryNames));
      if (search) params.set("search", search);
      const response = await fetch(`/api/brand-catalogue?${params.toString()}`, { signal: controller.signal });
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data?.products)) {
        throw new Error(typeof data?.error === "string" ? data.error : "Could not load this brand's products.");
      }
      if (requestId !== pageRequestIdRef.current) return;
      setProductResultTotal(typeof data.total === "number" ? data.total : 0);
      setBrandBuckets((previous) => {
        const current = previous[brandId];
        if (!current) return previous;
        const productsById = new Map(
          (reset ? [] : current.products).map((product) => [product.id, product]),
        );
        for (const product of data.products as CatalogueProduct[]) productsById.set(product.id, product);
        return {
          ...previous,
          [brandId]: {
            ...current,
            name: typeof data.brand?.name === "string" ? data.brand.name : current.name,
            archivedAt: data.brand?.archivedAt ?? current.archivedAt,
            products: [...productsById.values()],
          },
        };
      });
    } catch (error) {
      if (requestId === pageRequestIdRef.current) {
        setBrandPageError(controller.signal.aborted
          ? "Loading products timed out. Retry the request."
          : error instanceof Error ? error.message : "Could not load this brand's products.");
      }
    } finally {
      window.clearTimeout(timeout);
      pageLoadsRef.current.delete(requestKey);
      if (requestId === pageRequestIdRef.current) setBrandPageLoading(false);
    }
  }, [projectId]);

  const loadArchivedDuplicatePage = useCallback(async (brandId: string, reset = false) => {
    const bucket = brandBucketsRef.current[brandId];
    if (!bucket) return;
    const offset = reset ? 0 : archivedDuplicateProductsRef.current.length;
    if (!reset && offset >= archivedDuplicateTotalRef.current) return;
    if (reset) {
      archivedDuplicateRequestRef.current?.abort();
      setArchivedDuplicateProducts([]);
      setArchivedDuplicateTotal(0);
      setArchivedDuplicateBrandId(null);
      archivedDuplicateTotalRef.current = 0;
    }
    const requestId = ++archivedDuplicateRequestIdRef.current;
    const controller = new AbortController();
    archivedDuplicateRequestRef.current = controller;
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    setArchivedDuplicateLoading(true);
    setArchivedDuplicateError("");
    try {
      const params = new URLSearchParams({
        projectId,
        brandId,
        archivedOnly: "true",
        offset: String(offset),
        limit: String(PRODUCT_PAGE_SIZE),
      });
      const response = await fetch(`/api/brand-catalogue?${params.toString()}`, { signal: controller.signal });
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data?.products)) {
        throw new Error(typeof data?.error === "string" ? data.error : "Could not load archived duplicate records.");
      }
      if (requestId !== archivedDuplicateRequestIdRef.current) return;
      const total = typeof data.total === "number" ? data.total : 0;
      setArchivedDuplicateTotal(total);
      archivedDuplicateTotalRef.current = total;
      setArchivedDuplicateBrandId(brandId);
      setArchivedDuplicateProducts((previous) => {
        const byId = new Map((reset ? [] : previous).map((product) => [product.id, product]));
        for (const product of data.products as CatalogueProduct[]) byId.set(product.id, product);
        return [...byId.values()];
      });
    } catch (error) {
      if (requestId === archivedDuplicateRequestIdRef.current) {
        setArchivedDuplicateError(controller.signal.aborted
          ? "Loading archived duplicates timed out."
          : error instanceof Error ? error.message : "Could not load archived duplicate records.");
      }
    } finally {
      window.clearTimeout(timeout);
      if (requestId === archivedDuplicateRequestIdRef.current) setArchivedDuplicateLoading(false);
    }
  }, [projectId]);

  const refreshBrandSummaries = useCallback(async (excludeProductIds: ReadonlySet<string> = new Set()) => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    try {
      const response = await fetch(`/api/brand-catalogue?projectId=${projectId}`, { signal: controller.signal });
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data?.brands)) {
        throw new Error(typeof data?.error === "string" ? data.error : "Could not load saved brand catalogues.");
      }
      const summaries = data.brands as SavedBrandBucket[];
      setBrandBuckets((previous) => {
        const next = bucketsFromSavedBrands(summaries);
        for (const brand of summaries) {
          const current = previous[brand.id];
          if (current) {
            next[brand.id].products = current.products.filter((product) => !excludeProductIds.has(product.id));
            next[brand.id].categories = current.categories;
          }
        }
        return next;
      });
      cache.set(catalogueCacheKey, summaries);
      setBrandBucketsLoaded(true);
      return summaries;
    } catch (error) {
      if (controller.signal.aborted) throw new Error("Loading saved brand catalogues timed out.");
      throw error;
    } finally {
      window.clearTimeout(timeout);
    }
  }, [cache, catalogueCacheKey, projectId]);

  const selectCurrentBrandProducts = useCallback(async (select: boolean) => {
    if (!activeBrandId || selectingAll) return;
    setSelectingAll(true);
    setSelectionError("");
    setSelectionErrorAction(select);
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 30_000);
    try {
      const params = new URLSearchParams({ projectId, brandId: activeBrandId, idsOnly: "true" });
      const response = await fetch(`/api/brand-catalogue?${params.toString()}`, { signal: controller.signal });
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data?.ids)) {
        throw new Error(typeof data?.error === "string" ? data.error : "Could not load product selection.");
      }
      const ids = data.ids.filter((id: unknown): id is string => typeof id === "string");
      if (select) addSelections(ids.map((id: string) => ({ type: "catalogue_product" as const, id })));
      else removeSelections("catalogue_product", new Set(ids));
    } catch (error) {
      setSelectionError(controller.signal.aborted
        ? "Loading the full product selection timed out. Retry the selection."
        : error instanceof Error ? error.message : "Could not load product selection.");
    } finally {
      window.clearTimeout(timeout);
      setSelectingAll(false);
    }
  }, [activeBrandId, addSelections, projectId, removeSelections, selectingAll]);

  useEffect(() => {
    try { sessionStorage.setItem("brand-import-url", url); } catch {}
  }, [url]);

  useEffect(() => {
    if (!categoryMenuOpen && !categoryFilterMenuOpen) return;
    const closeOnOutsidePointer = (event: PointerEvent) => {
      if (event.target instanceof Node) {
        if (!categoryPickerRef.current?.contains(event.target)) setCategoryMenuOpen(false);
        if (!categoryFilterRef.current?.contains(event.target)) setCategoryFilterMenuOpen(false);
      }
    };
    document.addEventListener("pointerdown", closeOnOutsidePointer);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePointer);
  }, [categoryMenuOpen, categoryFilterMenuOpen]);

  useEffect(() => {
    if (!brandBucketsLoaded) return;
    const savedBrands = Object.entries(brandBuckets).map(([id, bucket]) => ({
      id,
      name: bucket.name,
      archivedAt: bucket.archivedAt ?? null,
      productCount: bucket.productCount,
      activeProductCount: bucket.activeProductCount,
      archivedDuplicateCount: bucket.archivedDuplicateCount,
      categories: bucket.categories,
    }));
    cache.set(catalogueCacheKey, savedBrands);
  }, [brandBuckets, brandBucketsLoaded, cache, catalogueCacheKey]);

  // Load lightweight brand summaries first; product details and facets are fetched separately.
  useEffect(() => {
    if (cache.isFresh(catalogueCacheKey)) return;
    let active = true;
    // Load persisted data after mount; state updates happen when the request resolves.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    refreshBrandSummaries()
      .then((brands) => {
        if (!active) return;
        setCatalogueLoadError("");
        if (brands.length > 0) {
          setActiveBrandId((previous) => previous && brands.some((brand) => brand.id === previous)
            ? previous
            : brands[0]?.id ?? null);
          setProductPageRefresh((current) => current + 1);
          setCategoryFacetRefresh((current) => current + 1);
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        setCatalogueLoadError(
          error instanceof Error ? error.message : "Could not load the saved brand catalogues.",
        );
      });
    return () => { active = false; };
  }, [cache, catalogueCacheKey, refreshBrandSummaries]);

  useEffect(() => {
    if (!brandBucketsLoaded || !activeBrandId) return;
    let active = true;
    const controller = new AbortController();
    const loadingTimer = window.setTimeout(() => {
      if (active) setCategoryFacetsLoading(true);
    }, 0);
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    fetch(`/api/brand-catalogue?projectId=${projectId}&brandId=${activeBrandId}&facetsOnly=true`, {
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => null);
        if (!response.ok || !Array.isArray(data?.categories)) {
          throw new Error(typeof data?.error === "string" ? data.error : "Could not load product categories.");
        }
        if (active) {
          setCategoryFacetsError("");
          setBrandBuckets((previous) => previous[activeBrandId]
            ? { ...previous, [activeBrandId]: { ...previous[activeBrandId], categories: data.categories as BrandCategoryCount[] } }
            : previous);
        }
      })
      .catch((error: unknown) => {
        if (active) {
          setCategoryFacetsError(controller.signal.aborted
            ? "Loading category filters timed out."
            : error instanceof Error ? error.message : "Could not load product categories.");
        }
      })
      .finally(() => {
        window.clearTimeout(loadingTimer);
        window.clearTimeout(timeout);
        if (active) setCategoryFacetsLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(loadingTimer);
      window.clearTimeout(timeout);
    };
  }, [activeBrandId, brandBucketsLoaded, categoryFacetRefresh, projectId]);

  useEffect(() => {
    if (!brandBucketsLoaded || !activeBrandId) return;
    const timer = window.setTimeout(() => {
      void loadArchivedDuplicatePage(activeBrandId, true);
    }, 0);
    return () => window.clearTimeout(timer);
  }, [activeBrandId, archivedDuplicateRefresh, brandBucketsLoaded, loadArchivedDuplicatePage]);

  useEffect(() => {
    if (resumeInitializedRef.current) return;
    resumeInitializedRef.current = true;
    const savedUrl = (() => { try { return sessionStorage.getItem("brand-import-url") ?? ""; } catch { return ""; } })();
    const wasRunning = (() => { try { return sessionStorage.getItem("brand-import-running") === projectId; } catch { return false; } })();
    const savedRunId = (() => { try { return sessionStorage.getItem("brand-import-run-id"); } catch { return null; } })();
    const savedControlState = (() => { try { return sessionStorage.getItem("brand-import-control-state"); } catch { return null; } })();
    retryModeRef.current = (() => {
      try { return sessionStorage.getItem("brand-import-retry-mode") === "true"; } catch { return false; }
    })();
    if (savedRunId) {
      runIdRef.current = savedRunId;
    }
    if (savedControlState === "paused" && savedRunId && savedUrl) {
      /* eslint-disable react-hooks/set-state-in-effect -- restoring a saved paused import */
      setProgress((current) => ({
        ...current,
        phase: "paused",
        message: "Import paused. Resume when you are ready.",
        hasMore: true,
        runId: savedRunId,
      }));
      /* eslint-enable react-hooks/set-state-in-effect */
    } else if (wasRunning && savedUrl) {
      runIdRef.current = savedRunId;
      setProgress((current) => ({ ...current, phase: "extracting", message: "Resuming interrupted extraction…" }));
      setResumeFlag(1);
    }
  }, [projectId]);

  useEffect(() => {
    let active = true;
    let resumeQaTimer: number | null = null;
    const savedRunId = (() => {
      try { return sessionStorage.getItem("brand-import-run-id"); } catch { return null; }
    })();
    if (!savedRunId) return;
    fetch(`/api/brand-catalogue/qa?projectId=${projectId}&runId=${savedRunId}`)
      .then(async (response) => {
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not load catalogue QA results.");
        return data;
      })
      .then((data) => {
        if (active && data?.report) {
          if (runIdRef.current === savedRunId) {
            setQaReport(data.report as BrandCatalogueQaReport);
            setQaError(typeof data.report.error === "string" ? data.report.error : "");
          }
        }
      })
      .catch((error: unknown) => {
        if (active) setQaError(error instanceof Error ? error.message : "Could not load catalogue QA results.");
      });
    const key = `brand-import-qa-product-ids:${projectId}:${savedRunId}`;
    try {
      const stored = JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown;
      if (Array.isArray(stored)) {
        const ids = stored.filter((id): id is string => typeof id === "string");
        if (ids.length > 0 && sessionStorage.getItem("brand-import-running") !== projectId) {
          resumeQaTimer = window.setTimeout(() => {
            if (active) enqueueQa(savedRunId, ids);
          }, 0);
        }
      }
    } catch {}
    return () => {
      active = false;
      if (resumeQaTimer !== null) window.clearTimeout(resumeQaTimer);
    };
  }, [projectId, enqueueQa]);

  const handleEvent = useCallback((event: ExtractProgressEvent) => {
    switch (event.type) {
      case "phase":
        setProgress((p) => ({
          ...p,
          phase: event.phase as Phase,
          message: event.message,
          runId: event.runId ?? p.runId,
        }));
        break;
      case "discovered":
        setActiveBrandId(event.brandId);
        runIdRef.current = event.runId;
        try { sessionStorage.setItem("brand-import-run-id", event.runId); } catch {}
        setBrandBuckets((prev) => ({
          ...prev,
          [event.brandId]: {
            name: event.brandName,
            products: prev[event.brandId]?.products ?? [],
            archivedAt: prev[event.brandId]?.archivedAt ?? null,
            productCount: prev[event.brandId]?.productCount ?? 0,
            activeProductCount: prev[event.brandId]?.activeProductCount ?? 0,
            archivedDuplicateCount: prev[event.brandId]?.archivedDuplicateCount ?? 0,
            categories: prev[event.brandId]?.categories ?? [],
          },
        }));
        setProgress((p) => ({
          ...p, phase: "extracting",
          processed: event.processed,
          added: event.added,
          duplicates: event.duplicates,
          failed: event.failed,
          total: event.total,
          hasMore: event.hasMore,
          brandId: event.brandId, brandName: event.brandName,
          runId: event.runId,
          message: `Discovered ${event.total} product pages on ${event.brandName}`,
        }));
        break;
      case "product":
        qaProductIdsRef.current.add(event.product.id);
        try {
          const runId = runIdRef.current;
          if (runId) {
            const key = `brand-import-qa-product-ids:${projectId}:${runId}`;
            const stored = JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown;
            const ids = Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
            if (!ids.includes(event.product.id)) ids.push(event.product.id);
            sessionStorage.setItem(key, JSON.stringify(ids));
          }
        } catch {}
        setBrandBuckets((prev) => {
          const bid = event.product.brand_id;
          const current = prev[bid];
          const existing = current?.products ?? [];
          if (existing.some((p) => p.id === event.product.id)) return prev;
          const categoryName = canonicalProductCategoryLabel(event.product.category_name);
          const categories = [...(current?.categories ?? [])];
          if (categoryName) {
            const categoryIndex = categories.findIndex((category) => category.name === categoryName);
            if (categoryIndex === -1) {
              categories.push({ name: categoryName, count: 1, categoryId: event.product.category_id });
            } else {
              categories[categoryIndex] = { ...categories[categoryIndex], count: categories[categoryIndex].count + 1 };
            }
          }
          return {
            ...prev,
            [bid]: {
              name: current?.name ?? "",
              products: [...existing, event.product],
              archivedAt: current?.archivedAt ?? null,
              productCount: (current?.productCount ?? 0) + 1,
              activeProductCount: (current?.activeProductCount ?? 0) + 1,
              archivedDuplicateCount: current?.archivedDuplicateCount ?? 0,
              categories,
            },
          };
        });
        setProgress((p) => ({
          ...p,
          processed: event.processed,
          added: event.added,
          duplicates: event.duplicates,
          failed: event.failed,
          total: event.total,
          failureDetails: Object.fromEntries(
            Object.entries(p.failureDetails).filter(([url]) => url !== event.product.source_url),
          ),
        }));
        break;
      case "skip":
        setProgress((p) => ({
          ...p,
          processed: event.processed,
          added: event.added,
          duplicates: event.duplicates,
          failed: event.failed,
          total: event.total,
          failureDetails: { ...p.failureDetails, [event.url]: event.reason },
        }));
        break;
      case "done":
        retryModeRef.current = event.retrying;
        try {
          if (event.hasMore) sessionStorage.setItem("brand-import-retry-mode", String(event.retrying));
          else sessionStorage.removeItem("brand-import-retry-mode");
        } catch {}
        if (!event.hasMore) {
          const qaIds = [...qaProductIdsRef.current];
          qaProductIdsRef.current.clear();
          try {
            const key = `brand-import-qa-product-ids:${projectId}:${event.runId}`;
            const stored = JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown;
            if (Array.isArray(stored)) {
              for (const id of stored) {
                if (typeof id === "string" && !qaIds.includes(id)) qaIds.push(id);
              }
            }
          } catch {}
          if (qaIds.length > 0) enqueueQa(event.runId, qaIds);
        }
        if (event.hasMore) {
          // More batches remain - resume without resetting UI.
          // Set the flag so stream-closure fallback doesn't fire a duplicate.
          hasMorePendingRef.current = true;
          setTimeout(() => {
            hasMorePendingRef.current = false;
            setResumeFlag((n) => n + 1);
          }, 400);
          setProgress((p) => ({
            ...p, phase: "extracting", processed: event.processed,
            added: event.added, duplicates: event.duplicates, failed: event.failed,
            total: event.total, hasMore: event.hasMore, truncated: event.truncated,
            message: `${event.retrying ? "Retried" : "Processed"} ${event.processed} of ${event.total}; continuing…`,
          }));
        } else {
          try { sessionStorage.removeItem("brand-import-running"); } catch {}
          try { sessionStorage.removeItem("brand-import-control-state"); } catch {}
          setProductPageRefresh((current) => current + 1);
          setCategoryFacetRefresh((current) => current + 1);
          void refreshBrandSummaries().catch((error: unknown) => {
            setCatalogueLoadError(error instanceof Error ? error.message : "Could not refresh catalogue counts.");
          });
          setProgress((p) => ({
            ...p, phase: "done", processed: event.processed, added: event.added,
            duplicates: event.duplicates, failed: event.failed,
            total: event.total, hasMore: event.hasMore, brandId: event.brandId,
            runId: event.runId, truncated: event.truncated,
            message: `Discovered ${event.total}; processed ${event.processed}; added ${event.added}; duplicates ${event.duplicates}; failed ${event.failed}.${event.truncated ? " Discovery reached a configured product, collection, or sitemap crawl limit; more products may remain." : ""}`,
          }));
        }
        break;
      case "controlled":
        try {
          sessionStorage.removeItem("brand-import-running");
          sessionStorage.setItem("brand-import-control-state", event.state);
          sessionStorage.setItem("brand-import-run-id", event.runId);
        } catch {}
        setControlPending(null);
        setControlError("");
        setProgress((p) => ({
          ...p,
          phase: event.state,
          processed: event.processed,
          added: event.added,
          duplicates: event.duplicates,
          failed: event.failed,
          total: event.total,
          hasMore: event.hasMore,
          brandId: event.brandId,
          runId: event.runId,
          message: event.state === "paused"
            ? "Import paused. Resume when you are ready."
            : "Import stopped. Completed products have been saved.",
        }));
        break;
      case "error":
        try { sessionStorage.removeItem("brand-import-running"); } catch {}
        setControlPending(null);
        setProgress((p) => ({ ...p, phase: "error", message: event.message }));
        break;
    }
  }, [enqueueQa, projectId, refreshBrandSummaries]);

  const runStream = useCallback(async (
    brandUrl: string,
    pid: string,
    options: { runId?: string; retryFailed?: boolean } = {},
  ) => {
    const res = await fetch("/api/brand-catalogue", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ brandUrl, projectId: pid, ...options }),
    });
    if (!res.ok || !res.body) {
      const body = await res.json().catch(() => null);
      setProgress((p) => ({
        ...p,
        phase: "error",
        message: typeof body?.error === "string" ? body.error : "Failed to connect. Please try again.",
      }));
      return;
    }
    const reader = res.body.getReader();
    readerRef.current = reader;
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n\n");
      buffer = lines.pop() ?? "";
      for (const chunk of lines) {
        const dataLine = chunk.split("\n").find((l) => l.startsWith("data: "));
        if (!dataLine) continue;
        try { handleEvent(JSON.parse(dataLine.slice(6))); } catch { /* ignore */ }
      }
    }
    // Stream closed - if still running AND no hasMore resume is already
    // pending, treat as an unexpected drop and auto-resume.
    setProgress((p) => {
      if (
        !hasMorePendingRef.current &&
        (p.phase === "discovering" || p.phase === "extracting")
      ) {
        setTimeout(() => setResumeFlag((n) => n + 1), 300);
        return { ...p, phase: "idle", message: "" };
      }
      return p;
    });
  }, [handleEvent]);

  // Auto-resume when stream drops mid-extraction or user returns to page
  useEffect(() => {
    if (resumeFlag === 0 || !url.trim()) return;
    try { sessionStorage.setItem("brand-import-running", projectId); } catch {}
    const timer = setTimeout(() => {
      setProgress((p) => ({ ...p, phase: "extracting", message: "Resuming…" }));
      runStream(url.trim(), projectId, {
        runId: runIdRef.current ?? undefined,
        retryFailed: retryModeRef.current,
      });
    }, 0);
    return () => clearTimeout(timer);
  }, [resumeFlag, url, projectId, runStream]);

  // Warn before reload/navigate-away while extraction is running
  useEffect(() => {
    const isRunningNow = ["discovering", "extracting"].includes(progress.phase);
    if (!isRunningNow) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ""; // required by Chrome/Edge to show the dialog
    };
    window.addEventListener("beforeunload", handler);
    return () => window.removeEventListener("beforeunload", handler);
  }, [progress.phase]);

  const startExtraction = useCallback(async () => {
    const trimmed = url.trim();
    if (!trimmed) return;
    try { new URL(trimmed); } catch { return; }

    readerRef.current?.cancel().catch(() => {});
    setAlreadyInProject(new Set());
    setProgressDismissed(false);
    setAddResult(null);
    setCategoryResult("");
    setDiagnosticsText("");
    setDiagnosticsError("");
    setDiagnosticsOpen(false);
    setQaReport(null);
    setQaError("");
    setQaSelectedIssueIds(new Set());
    qaProductIdsRef.current.clear();
    setCategoryFilter("all");
    setProductSearch("");
    runIdRef.current = null;
    retryModeRef.current = false;
    try {
      const previousRunId = sessionStorage.getItem("brand-import-run-id");
      if (previousRunId) sessionStorage.removeItem(`brand-import-qa-product-ids:${projectId}:${previousRunId}`);
      sessionStorage.removeItem("brand-import-run-id");
      sessionStorage.removeItem("brand-import-retry-mode");
    } catch {}
    setProgress({
      phase: "discovering", message: "Connecting…", processed: 0, added: 0, duplicates: 0, failed: 0,
      total: 0, hasMore: false, truncated: false, brandId: null, brandName: null,
      runId: null, failureDetails: {},
    });

    // Mark extraction as running so we can auto-resume if the user navigates away
    setControlError("");
    setControlPending(null);
    try { sessionStorage.setItem("brand-import-running", projectId); } catch {}
    try { sessionStorage.removeItem("brand-import-control-state"); } catch {}
    await runStream(trimmed, projectId);
  }, [url, projectId, runStream]);

  const resumeImport = useCallback(async (retryFailed = false) => {
    const runId = runIdRef.current;
    if (!runId || !url.trim()) return;
    if (progress.phase === "paused") {
      try {
        const response = await fetch("/api/brand-catalogue", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectId, runId, action: "resume_import" }),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) {
          throw new Error(typeof data?.error === "string" ? data.error : "Could not resume this import.");
        }
      } catch (error) {
        setControlError(error instanceof Error ? error.message : "Could not resume this import.");
        return;
      }
    }
    retryModeRef.current = retryFailed;
    setProgressDismissed(false);
    try { sessionStorage.setItem("brand-import-running", projectId); } catch {}
    try { sessionStorage.removeItem("brand-import-control-state"); } catch {}
    try { sessionStorage.setItem("brand-import-retry-mode", String(retryFailed)); } catch {}
    setProgress((p) => ({
      ...p,
      phase: "extracting",
      hasMore: true,
      message: retryFailed ? "Retrying failed product pages…" : "Continuing the saved import…",
    }));
    await runStream(url.trim(), projectId, { runId, retryFailed });
  }, [progress.phase, url, projectId, runStream]);

  const requestImportControl = useCallback(async (action: "pause_import" | "stop_import") => {
    const runId = runIdRef.current;
    if (!runId) return;
    const control = action === "pause_import" ? "pause" : "stop";
    setControlPending(control);
    setControlError("");
    try {
      const response = await fetch("/api/brand-catalogue", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, runId, action }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(typeof data?.error === "string" ? data.error : `Could not ${control} this import.`);
      }
      if (data?.controlState === "stopped") {
        try {
          sessionStorage.removeItem("brand-import-running");
          sessionStorage.setItem("brand-import-control-state", "stopped");
        } catch {}
        setProgress((current) => ({
          ...current,
          phase: "stopped",
          message: "Import stopped. Completed products have been saved.",
        }));
      } else {
        setProgress((current) => ({
          ...current,
          message: control === "pause"
            ? "Pausing after the current product pages finish…"
            : "Stopping after the current product pages finish…",
        }));
      }
    } catch (error) {
      setControlError(error instanceof Error ? error.message : `Could not ${control} this import.`);
    } finally {
      setControlPending(null);
    }
  }, [projectId]);

  const toggleSelect = useCallback((id: string) => {
    toggleSelection({ type: "catalogue_product", id });
  }, [toggleSelection]);

  const addToProject = async () => {
    if (selected.size === 0) return;
    const productIds = [...selected];
    const addedProductIds = new Set(productIds);
    setAdding(true);
    setAddResult(null);
    try {
      const res = await fetch("/api/brand-catalogue/select", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ projectId, productIds }),
      });
      const data = await res.json();
      setAddResult(data);
      setAlreadyInProject((prev) => {
        const next = new Set(prev);
        productIds.forEach((id) => next.add(id));
        return next;
      });
      removeSelections("catalogue_product", addedProductIds);
      bumpCatalog();
    } finally {
      setAdding(false);
    }
  };

  const deleteSelectedProducts = async () => {
    if (selected.size === 0 || deleting) return;
    if (selected.size > 500) {
      setDeleteError("Delete up to 500 selected products at a time.");
      return;
    }
    const productIds = [...selected];
    const selectedBrandNames = Object.entries(brandBuckets)
      .filter(([, bucket]) => bucket.products.some((product) => selected.has(product.id)))
      .map(([, bucket]) => bucket.name);
    const brandSummary = selectedBrandNames.length > 0 ? selectedBrandNames.join(", ") : "the selected brands";
    if (!window.confirm(`Permanently delete ${productIds.length} selected product(s) from Brand Import for ${brandSummary} and the Global Library? Products already copied into projects will remain.`)) return;
    setDeleting(true);
    setDeleteError("");
    setDeleteMessage("");
    try {
      const response = await fetch("/api/brand-catalogue", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "products", projectId, productIds }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not delete the selected products.");
      const removedIds = new Set(productIds);
      const summaries = await refreshBrandSummaries(removedIds);
      setProductPageRefresh((current) => current + 1);
      setCategoryFacetRefresh((current) => current + 1);
      removeSelections("catalogue_product", removedIds);
      if (activeBrandId && !(summaries.find((brand) => brand.id === activeBrandId)?.activeProductCount ?? 0)) {
        const nextActiveBrandId = summaries.find((brand) => (brand.activeProductCount ?? 0) > 0)?.id ?? null;
        if (nextActiveBrandId) {
          setActiveBrandId(nextActiveBrandId);
        }
        setCategoryFilter("all");
      }
      setDeleteMessage(`Deleted ${data.deleted} product(s).${data.imageCleanupWarning ? ` ${data.imageCleanupWarning}` : ""}`);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  };

  const deleteActiveBrandCatalogue = async () => {
    if (!activeBrandId || !activeBrand || deleting) return;
    const brandId = activeBrandId;
    const brandName = activeBrand.name;
    if (!window.confirm(`Permanently delete all ${brandName} catalogue products from Brand Import and the Global Library? The brand is also removed if nothing else uses it. Products already copied into projects will remain.`)) return;
    setDeleting(true);
    setDeleteError("");
    setDeleteMessage("");
    try {
      const response = await fetch("/api/brand-catalogue", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "brand", projectId, brandId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Could not delete ${activeBrand.name}.`);
      const deletedBrandId = brandId;
      const deletedBrandName = brandName;
      setBrandBuckets((previous) => {
        const next = { ...previous };
        delete next[deletedBrandId];
        return next;
      });
      setActiveBrandId(Object.keys(brandBuckets).find((brandId) => brandId !== deletedBrandId) ?? null);
      const deletedProductIds = new Set((brandBuckets[deletedBrandId]?.products ?? []).map((product) => product.id));
      removeSelections("catalogue_product", deletedProductIds);
      setCategoryFilter("all");
      if (progress.brandId === deletedBrandId) {
        runIdRef.current = null;
        try {
          sessionStorage.removeItem("brand-import-run-id");
          sessionStorage.removeItem("brand-import-running");
        } catch {}
        setProgress((current) => ({ ...current, runId: null, hasMore: false, message: "Catalogue deleted." }));
      }
      bumpCatalog();
      setDeleteMessage(`Deleted ${data.deleted} ${deletedBrandName} product(s).${data.brandRemoved ? " The brand was removed." : " The brand stays because other products use it."}${data.imageCleanupWarning ? ` ${data.imageCleanupWarning}` : ""}`);
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  };

  const toggleBrandArchive = async () => {
    if (!activeBrandId || !activeBrand || deleting) return;
    const brandId = activeBrandId;
    const isArchived = Boolean(activeBrand.archivedAt);
    const action = isArchived ? "restore" : "archive";
    if (!isArchived && !window.confirm(
      `Archive ${activeBrand.name} from Brand Import? Its products will remain in the Global Library and project catalogues.`,
    )) return;

    setDeleting(true);
    setDeleteError("");
    setDeleteMessage("");
    try {
      const response = await fetch("/api/brand-catalogue", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, projectId, brandId }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Could not ${action} ${activeBrand.name}.`);
      setBrandBuckets((previous) => ({
        ...previous,
        [brandId]: { ...previous[brandId], archivedAt: data.archivedAt ?? null },
      }));
      if (action === "archive") setShowArchivedBrands(true);
      setDeleteMessage(
        action === "archive"
          ? `${activeBrand.name} archived from Brand Import. Its products remain in your Library and project catalogues.`
          : `${activeBrand.name} restored to Brand Import.`,
      );
    } catch (error) {
      setDeleteError(error instanceof Error ? error.message : String(error));
    } finally {
      setDeleting(false);
    }
  };

  const changeSelectedCategory = async () => {
    const categoryName = categoryEdit.trim();
    if (!activeBrandId || selected.size === 0 || !categoryName || categorySaving) return;
    const productIds = [...selected];
    const selectedIds = new Set(productIds);
    const selectedBrandNames = Object.entries(brandBuckets)
      .filter(([, bucket]) => bucket.products.some((product) => selectedIds.has(product.id)))
      .map(([, bucket]) => bucket.name);
    const startedAt = performance.now();
    setCategorySaving(true);
    setCategoryResult("");
    try {
      const res = await fetch("/api/brand-catalogue/category", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectId,
          productIds,
          categoryName,
          categoryId: categoryIdByName.get(categoryName.toLocaleLowerCase()) ?? null,
          runId: progress.runId,
          brandName: selectedBrandNames.join(", ") || progress.brandName,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not update product categories.");

      setBrandBuckets((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const [brandId, bucket] of Object.entries(prev)) {
          if (!bucket.products.some((product) => selectedIds.has(product.id))) continue;
          next[brandId] = {
            ...bucket,
            products: bucket.products.map((product) => selectedIds.has(product.id)
              ? { ...product, category_name: data.categoryName, category_id: data.categoryId }
              : product),
          };
          changed = true;
        }
        return changed ? next : prev;
      });
      await refreshBrandSummaries();
      setProductPageRefresh((current) => current + 1);
      setCategoryFacetRefresh((current) => current + 1);
      removeSelections("catalogue_product", selectedIds);
      const hasSelectedActiveBrandProduct = (brandBuckets[activeBrandId]?.products ?? [])
        .some((product) => selectedIds.has(product.id));
      setCategoryFilter(hasSelectedActiveBrandProduct ? data.categoryName : "all");
      setCategoryEdit("");
      setCategoryMenuOpen(false);
      const durationSeconds = ((performance.now() - startedAt) / 1000).toFixed(1);
      setCategoryResult(`Updated ${data.updated} product${data.updated === 1 ? "" : "s"} to “${data.categoryName}” in ${durationSeconds}s.`);
    } catch (error) {
      setCategoryResult(`Error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setCategorySaving(false);
    }
  };

  const approveQaIssues = async (issueIds: string[]) => {
    if (!progress.runId || issueIds.length === 0 || qaApplying) return;
    const selectedIssues = issueIds
      .map((id) => qaReport?.issues.find((item) => item.id === id))
      .filter((item): item is BrandCatalogueQaIssue => Boolean(item && item.status === "pending" && item.suggestedValue));
    if (selectedIssues.length === 0) return;
    const duplicates = selectedIssues.filter((item) => item.type === "duplicate");
    if (duplicates.length > 0 && !window.confirm(
      `Approve ${selectedIssues.length} QA suggestion(s)? ${duplicates.length} suspected duplicate record(s) will be reversibly archived, not deleted.`,
    )) return;

    setQaApplying(true);
    setQaError("");
    try {
      const response = await fetch("/api/brand-catalogue/qa", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "approve",
          projectId,
          runId: progress.runId,
          issueIds: selectedIssues.map((item) => item.id),
          duplicateCanonicalIds: Object.fromEntries(
            duplicates.filter((item) => item.relatedProductId).map((item) => [item.id, item.relatedProductId]),
          ),
        }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.report) {
        throw new Error(typeof data?.error === "string" ? data.error : "Could not apply the selected QA suggestions.");
      }
      setQaReport(data.report as BrandCatalogueQaReport);
      setQaSelectedIssueIds((previous) => {
        const next = new Set(previous);
        for (const id of data.applied as string[]) next.delete(id);
        return next;
      });
      const brands = await refreshBrandSummaries();
      setBrandBuckets((previous) => {
        const next = { ...previous };
        if (activeBrandId && next[activeBrandId]) {
          next[activeBrandId] = { ...next[activeBrandId], products: [] };
        }
        return next;
      });
      setActiveBrandId((previous) => previous && brands.some((brand) => brand.id === previous)
        ? previous
        : brands[0]?.id ?? null);
      setArchivedDuplicateRefresh((current) => current + 1);
      bumpCatalog();
    } catch (error) {
      if (progress.runId) {
        const reportResponse = await fetch(`/api/brand-catalogue/qa?projectId=${projectId}&runId=${progress.runId}`);
        const reportData = await reportResponse.json().catch(() => null);
        if (reportResponse.ok && reportData?.report) setQaReport(reportData.report as BrandCatalogueQaReport);
      }
      setQaError(error instanceof Error ? error.message : "Could not apply the selected QA suggestions.");
    } finally {
      setQaApplying(false);
    }
  };

  const pendingQaIssues = qaReport?.issues.filter((item) => item.status === "pending") ?? [];
  const applicableQaIssues = pendingQaIssues.filter((item) => Boolean(item.suggestedValue));
  const toggleQaIssue = (id: string) => {
    setQaSelectedIssueIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const openReconciliation = async () => {
    if (!activeBrandId) return;
    setReconciliationLoading(true);
    setReconciliationError("");
    try {
      const res = await fetch("/api/brand-catalogue/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "preview", projectId, brandId: activeBrandId }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not preview catalogue corrections.");
      if (!Array.isArray(data?.categoryCorrections) || !Array.isArray(data?.duplicateCandidates)) {
        throw new Error("The reconciliation preview returned an invalid response.");
      }

      const preview: CatalogueReconciliationPreview = {
        categoryCorrections: data.categoryCorrections,
        duplicateCandidates: data.duplicateCandidates,
        identityReviews: Array.isArray(data.identityReviews) ? data.identityReviews : [],
      };
      setReconciliationPreview(preview);
      setSelectedCorrectionIds(new Set(preview.categoryCorrections.map((correction) => correction.id)));
      setSelectedDuplicateGroupIds(new Set());
      setDuplicateKeepers(Object.fromEntries(
        preview.duplicateCandidates.map((candidate) => [candidate.id, candidate.productIds[0]]),
      ));
      setReconciliationOpen(true);
    } catch (error) {
      setReconciliationError(error instanceof Error ? error.message : String(error));
    } finally {
      setReconciliationLoading(false);
    }
  };

  const applyReconciliation = async () => {
    if (!activeBrandId || !reconciliationPreview || reconciliationApplying) return;
    const categoryChanges = selectedCategoryCorrections
      .map(({ id, proposedCategory }) => ({ id, proposedCategory }));
    const duplicateLinks = selectedDuplicateLinks.map(({ id, canonicalId }) => ({
      duplicateId: id,
      canonicalId,
    }));
    if (categoryChanges.length === 0 && duplicateLinks.length === 0) {
      setReconciliationError("Select at least one category correction or duplicate group to apply.");
      return;
    }

    setReconciliationApplying(true);
    setReconciliationError("");
    try {
      const res = await fetch("/api/brand-catalogue/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply",
          projectId,
          brandId: activeBrandId,
          confirmed: true,
          categoryChanges,
          duplicateLinks,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not apply catalogue corrections.");

      const categoryMap = new Map<string, { category_name: string; category_id: string | null }>(
        (Array.isArray(data?.categoryChanges) ? data.categoryChanges : [])
          .filter((change: unknown) => Boolean(change && typeof change === "object" && "id" in change))
          .map((change: { id: string; category_name: string; category_id: string | null }) => [
            change.id,
            { category_name: change.category_name, category_id: change.category_id },
          ]),
      );
      const duplicateMap = new Map<string, string>(duplicateLinks.map(({ duplicateId, canonicalId }) => [duplicateId, canonicalId]));
      setBrandBuckets((prev) => {
        const bucket = prev[activeBrandId];
        if (!bucket) return prev;
        return {
          ...prev,
          [activeBrandId]: {
            ...bucket,
            products: bucket.products.map((product) => {
              const category = categoryMap.get(product.id);
              const duplicateOfId = duplicateMap.get(product.id);
              return category || duplicateOfId
                ? {
                    ...product,
                    ...(category ?? {}),
                    ...(duplicateOfId ? { duplicate_of_id: duplicateOfId } : {}),
                  }
                : product;
            }),
          },
        };
      });
      const currentBrandProductIds = new Set((brandBuckets[activeBrandId]?.products ?? []).map((product) => product.id));
      removeSelections("catalogue_product", currentBrandProductIds);
      setCategoryFilter("all");
      setReconciliationOpen(false);
      await refreshBrandSummaries();
      setProductPageRefresh((current) => current + 1);
      setCategoryFacetRefresh((current) => current + 1);
      setArchivedDuplicateRefresh((current) => current + 1);
      setCategoryResult(
        `Applied ${data.updatedCategories ?? categoryChanges.length} category correction${(data.updatedCategories ?? categoryChanges.length) === 1 ? "" : "s"} and archived ${data.archivedDuplicates ?? duplicateLinks.length} duplicate record${(data.archivedDuplicates ?? duplicateLinks.length) === 1 ? "" : "s"}.`,
      );
    } catch (error) {
      setReconciliationError(error instanceof Error ? error.message : String(error));
    } finally {
      setReconciliationApplying(false);
    }
  };

  const restoreDuplicate = async (productId: string) => {
    if (!activeBrandId || restoringDuplicateId) return;
    setRestoringDuplicateId(productId);
    setCategoryResult("");
    try {
      const res = await fetch("/api/brand-catalogue/reconcile", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "restore", projectId, brandId: activeBrandId, productIds: [productId] }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not restore the archived product.");
      setArchivedDuplicateProducts((previous) => previous.filter((product) => product.id !== productId));
      setArchivedDuplicateTotal((current) => Math.max(0, current - 1));
      archivedDuplicateTotalRef.current = Math.max(0, archivedDuplicateTotalRef.current - 1);
      setBrandBuckets((prev) => {
        const bucket = prev[activeBrandId];
        if (!bucket) return prev;
        return {
          ...prev,
          [activeBrandId]: {
            ...bucket,
            products: bucket.products.map((product) => product.id === productId
              ? { ...product, duplicate_of_id: null }
              : product),
          },
        };
      });
      await refreshBrandSummaries();
      setProductPageRefresh((current) => current + 1);
      setCategoryFacetRefresh((current) => current + 1);
      setArchivedDuplicateRefresh((current) => current + 1);
      setCategoryResult("Restored the archived product to the active catalogue.");
    } catch (error) {
      setCategoryResult(`Error: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setRestoringDuplicateId(null);
    }
  };

  const toggleDiagnostics = async () => {
    if (diagnosticsOpen) {
      setDiagnosticsOpen(false);
      return;
    }
    if (!progress.runId) return;
    setDiagnosticsLoading(true);
    setDiagnosticsError("");
    try {
      const res = await fetch(`/api/brand-catalogue/diagnostics?runId=${encodeURIComponent(progress.runId)}`, {
        cache: "no-store",
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not load local diagnostics.");
      const records = Array.isArray(data?.records) ? data.records : [];
      const fileNames = Array.isArray(data?.fileNames) ? data.fileNames.filter((name: unknown): name is string => typeof name === "string") : [];
      const savedFiles = fileNames.map((fileName: string) => `diagnostics/${fileName}`).join(", ");
      setDiagnosticsText(
        `${savedFiles ? `Saved locally: ${savedFiles}\n\n` : ""}${JSON.stringify(records, null, 2)}${data?.truncated ? "\n\nOlder log entries were omitted; showing the most recent records." : ""}`,
      );
      setDiagnosticsOpen(true);
    } catch (error) {
      setDiagnosticsError(error instanceof Error ? error.message : String(error));
    } finally {
      setDiagnosticsLoading(false);
    }
  };

  const isRunning = progress.phase === "discovering" || progress.phase === "extracting";
  const isDone = progress.phase === "done";
  const canControlImport = progress.phase === "extracting" && Boolean(progress.runId && progress.brandId);
  const pct = progress.total > 0 ? Math.round((progress.processed / progress.total) * 100) : 0;

  // Active brand's products
  const activeBrand = activeBrandId ? brandBuckets[activeBrandId] : null;
  const archivedDuplicates = archivedDuplicateBrandId === activeBrandId ? archivedDuplicateProducts : [];
  const activeArchivedDuplicateTotal = archivedDuplicateBrandId === activeBrandId ? archivedDuplicateTotal : 0;
  const allProducts = activeBrand?.products.filter((product) => !product.duplicate_of_id) ?? [];
  const activeProductCount = activeBrand?.activeProductCount ?? allProducts.length;
  const hasMoreBrandProducts = Boolean(activeBrand && (
    activeBrand.products.length < (productResultTotal ?? activeProductCount)
  ));

  // Category pills
  const categories = activeBrand?.categories.length
    ? activeBrand.categories.map((category) => category.name)
    : Array.from(new Set(
        allProducts.map((product) => canonicalProductCategoryLabel(product.category_name)).filter(Boolean) as string[],
      )).sort();
  const categoryOptions = [
    { value: "all", label: "All products", count: activeProductCount },
    ...categories.map((category) => {
      const summary = activeBrand?.categories.find((item) => item.name === category);
      return {
        value: category,
        label: category,
        count: summary?.count ?? allProducts.filter((product) => canonicalProductCategoryLabel(product.category_name) === category).length,
      };
    }),
  ];
  const matchingCategoryOptions = categoryOptions.filter((option) =>
    option.label.toLocaleLowerCase().includes(categoryFilterSearch.trim().toLocaleLowerCase()),
  );
  const selectedCategoryOption = categoryOptions.find((option) => option.value === categoryFilter) ?? categoryOptions[0];
  const selectedCategoryNames = useMemo(
    () => categoryFilter === "all"
      ? ALL_CATEGORY_NAMES
      : activeBrand?.categories.find((category) => category.name === categoryFilter)?.sourceNames ?? [categoryFilter],
    [activeBrand?.categories, categoryFilter],
  );

  useEffect(() => {
    if (!brandBucketsLoaded || !activeBrandId) return;
    const timer = window.setTimeout(() => {
      void loadBrandProductPage(activeBrandId, true, selectedCategoryNames, productSearch.trim());
    }, productSearch.trim() ? 250 : 0);
    return () => window.clearTimeout(timer);
  }, [
    activeBrandId,
    brandBucketsLoaded,
    loadBrandProductPage,
    productPageRefresh,
    productSearch,
    selectedCategoryNames,
  ]);

  const categoryIdByName = new Map<string, string>();
  for (const category of activeBrand?.categories ?? []) {
    if (category.categoryId) categoryIdByName.set(category.name.trim().toLocaleLowerCase(), category.categoryId);
  }
  for (const product of allProducts) {
    const categoryName = canonicalProductCategoryLabel(product.category_name);
    if (categoryName && product.category_id) {
      categoryIdByName.set(categoryName.trim().toLocaleLowerCase(), product.category_id);
    }
  }
  const categorySearch = categoryEdit.trim().toLocaleLowerCase();
  const matchingCategories = categories
    .filter((name) => !categorySearch || name.toLocaleLowerCase().includes(categorySearch))
    .slice(0, 20);
  const categoryExists = categories.some((name) => name.toLocaleLowerCase() === categorySearch);
  const visibleProducts = allProducts;
  const selectedCategoryCorrections = reconciliationPreview?.categoryCorrections
    .filter((correction) => selectedCorrectionIds.has(correction.id)) ?? [];
  const selectedDuplicateCandidates = reconciliationPreview?.duplicateCandidates
    .filter((candidate) => selectedDuplicateGroupIds.has(candidate.id)) ?? [];
  const selectedDuplicateLinks = selectedDuplicateCandidates.flatMap((candidate) => {
    const canonicalId = duplicateKeepers[candidate.id];
    if (!canonicalId || !candidate.productIds.includes(canonicalId)) return [];
    return candidate.productIds.filter((id) => id !== canonicalId).map((id) => ({ id, canonicalId }));
  });
  const sofaCategoryCount = activeBrand?.categories.find((category) => category.name.toLocaleLowerCase() === "sofas")?.count
    ?? allProducts.filter((product) => canonicalProductCategoryLabel(product.category_name)?.toLocaleLowerCase() === "sofas").length;
  const sofaCorrectionDelta = selectedCategoryCorrections.reduce((delta, correction) => {
    const wasSofa = canonicalProductCategoryLabel(correction.currentCategory)?.toLocaleLowerCase() === "sofas";
    const becomesSofa = canonicalProductCategoryLabel(correction.proposedCategory)?.toLocaleLowerCase() === "sofas";
    return delta + Number(becomesSofa) - Number(wasSofa);
  }, 0);
  const archivedSofaCount = selectedDuplicateLinks.filter(({ id }) =>
    selectedDuplicateCandidates.some((candidate) =>
      candidate.products.some((product) =>
        product.id === id && canonicalProductCategoryLabel(product.category_name)?.toLocaleLowerCase() === "sofas",
      ),
    ),
  ).length;
  const projectedSofaCount = Math.max(0, sofaCategoryCount + sofaCorrectionDelta - archivedSofaCount);

  const selectAll = () => void selectCurrentBrandProducts(true);
  const selectVisible = () => addSelections(visibleProducts.map((product) => ({
    type: "catalogue_product" as const,
    id: product.id,
  })));
  const deselectAll = () => void selectCurrentBrandProducts(false);
  // Brand tabs (all extracted brands this session)
  const allBrandIds = Object.keys(brandBuckets);
  const archivedBrandIds = allBrandIds.filter((brandId) => Boolean(brandBuckets[brandId].archivedAt));
  const brandIds = allBrandIds.filter((brandId) => showArchivedBrands || !brandBuckets[brandId].archivedAt);

  return (
    <div className="brand-import-content mx-auto max-w-6xl space-y-3 p-4 pb-20">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2.5">
        <h1 className="shrink-0 font-semibold text-xl text-foreground">Brand Import</h1>
        <div className="flex min-w-0 flex-1 basis-72 gap-2">
          <input
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && !isRunning && startExtraction()}
            placeholder="https://pianca.com"
            disabled={isRunning || progress.phase === "paused"}
            className="min-w-0 flex-1 rounded-lg border border-border bg-surface px-3 py-2 text-sm text-foreground placeholder:text-muted focus:border-accent/60 focus:outline-none disabled:opacity-50"
          />
          {isRunning ? (
            canControlImport ? (
              <div className="flex shrink-0 gap-2">
                <button
                  type="button"
                  onClick={() => void requestImportControl("pause_import")}
                  disabled={controlPending !== null}
                  className="rounded-lg border border-border px-4 py-2 text-sm font-medium text-foreground transition-colors hover:border-accent/50 disabled:opacity-50"
                >
                  {controlPending === "pause" ? "Pausing…" : "Pause"}
                </button>
                <button
                  type="button"
                  onClick={() => void requestImportControl("stop_import")}
                  disabled={controlPending !== null}
                  className="rounded-lg border border-danger/40 px-4 py-2 text-sm font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
                >
                  {controlPending === "stop" ? "Stopping…" : "Stop"}
                </button>
              </div>
            ) : (
              <button
                type="button"
                disabled
                className="shrink-0 rounded-lg border border-border px-4 py-2 text-sm font-medium text-muted opacity-70"
              >
                Preparing…
              </button>
            )
          ) : (
            <button
              onClick={() => progress.phase === "paused" ? void resumeImport(retryModeRef.current) : void startExtraction()}
              disabled={!url.trim() || controlPending !== null}
              className="shrink-0 rounded-lg bg-accent px-4 py-2 text-sm font-medium text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50"
            >
              {progress.phase === "paused" ? "Resume import" : "Extract"}
            </button>
          )}
        </div>
      </div>
      {controlError && <p role="alert" className="text-sm text-danger">{controlError}</p>}
      {!brandBucketsLoaded && !catalogueLoadError && (
        <p role="status" className="rounded-lg border border-border bg-surface px-4 py-3 text-sm text-muted">
          Loading saved brand catalogues…
        </p>
      )}
      {catalogueLoadError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/40 bg-surface px-4 py-3 text-sm text-danger">
          <span>Could not load saved brand catalogues: {catalogueLoadError}</span>
          <button
            type="button"
            onClick={() => {
              setCatalogueLoadError("");
              void refreshBrandSummaries()
                .then((brands) => {
                  if (brands.length > 0) {
                    setActiveBrandId((previous) => previous && brands.some((brand) => brand.id === previous)
                      ? previous
                      : brands[0]?.id ?? null);
                  }
                })
                .catch((error: unknown) => {
                  setCatalogueLoadError(error instanceof Error ? error.message : "Could not load saved brand catalogues.");
                });
            }}
            className="rounded-lg border border-danger/40 px-3 py-1.5 text-xs font-medium hover:bg-danger/10"
          >
            Retry loading
          </button>
        </div>
      )}
      {brandPageError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/40 bg-surface px-4 py-3 text-sm text-danger">
          <span>{brandPageError}</span>
          <button
            type="button"
            onClick={() => activeBrandId && void loadBrandProductPage(
              activeBrandId,
              true,
              selectedCategoryNames,
              productSearch.trim(),
            )}
            disabled={brandPageLoading}
            className="rounded-lg border border-danger/40 px-3 py-1.5 text-xs font-medium hover:bg-danger/10 disabled:opacity-50"
          >
            Retry
          </button>
        </div>
      )}
      {selectionError && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-danger/40 bg-surface px-4 py-3 text-sm text-danger">
          <span>{selectionError}</span>
          <button
            type="button"
            onClick={() => void selectCurrentBrandProducts(selectionErrorAction)}
            disabled={selectingAll}
            className="rounded-lg border border-danger/40 px-3 py-1.5 text-xs font-medium hover:bg-danger/10 disabled:opacity-50"
          >
            {selectingAll ? "Loading…" : "Retry selection"}
          </button>
        </div>
      )}
      {activeBrandId && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          {(brandIds.length > 1 || archivedBrandIds.length > 0) && (
            <div aria-label="Imported brands" className="flex min-w-0 flex-wrap items-center gap-2">
              {brandIds.map((bid) => (
                <button
                  key={bid}
                  onClick={() => {
                    setActiveBrandId(bid);
                    setCategoryFilter("all");
                    setProductSearch("");
                  }}
                  className={`whitespace-nowrap rounded-full border px-3 py-1 text-xs transition-colors ${
                    activeBrandId === bid
                      ? "border-accent bg-accent/20 text-foreground ring-1 ring-accent/30"
                      : "border-border text-muted hover:border-accent/50 hover:text-foreground"
                  }`}
                >
                  {brandBuckets[bid].name}
                  {brandBuckets[bid].archivedAt && <span className="ml-1 text-[10px] text-muted">(archived)</span>}
                  <span className="ml-1 text-[10px] text-muted">
                    ({brandBuckets[bid].activeProductCount})
                  </span>
                </button>
              ))}
              {archivedBrandIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    const nextShowArchived = !showArchivedBrands;
                    setShowArchivedBrands(nextShowArchived);
                    if (!nextShowArchived && activeBrandId && brandBuckets[activeBrandId]?.archivedAt) {
                      setActiveBrandId(allBrandIds.find((brandId) => !brandBuckets[brandId].archivedAt) ?? null);
                    }
                  }}
                  className="whitespace-nowrap rounded-md border border-border px-3 py-1 text-xs text-muted transition-colors hover:border-accent/50 hover:text-foreground"
                >
                  {showArchivedBrands ? "Hide archived" : `Show archived (${archivedBrandIds.length})`}
                </button>
              )}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-1.5 sm:ml-auto">
            {allProducts.length > 0 && (
              <button
                type="button"
                onClick={openReconciliation}
                disabled={reconciliationLoading || isRunning || deleting}
                className="rounded-lg border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:border-accent/50 disabled:opacity-50"
              >
                {reconciliationLoading ? "Preparing preview…" : "Review saved catalogue"}
              </button>
            )}
            <button
              type="button"
              onClick={() => void toggleBrandArchive()}
              disabled={deleting || isRunning}
              className="rounded-lg border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:border-accent/50 disabled:opacity-50"
            >
              {activeBrand?.archivedAt ? "Restore brand" : "Archive brand"}
            </button>
            <button
              type="button"
              onClick={() => void deleteActiveBrandCatalogue()}
              disabled={deleting || isRunning}
              className="rounded-lg border border-danger/40 px-3 py-1.5 text-xs text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
            >
              {deleting ? "Deleting…" : "Delete brand catalogue"}
            </button>
          </div>
        </div>
      )}
      {!isRunning && !["paused", "stopped"].includes(progress.phase) && progress.runId && progress.hasMore && (
        <button
          onClick={() => resumeImport(false)}
          className="rounded-lg border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:border-accent/50"
        >
          Continue import
        </button>
      )}
      {!isRunning && !["paused", "stopped"].includes(progress.phase) && progressDismissed && progress.runId && progress.failed > 0 && (
        <button
          onClick={() => resumeImport(true)}
          className="rounded-lg border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:border-accent/50"
        >
          Retry {progress.failed} failed page{progress.failed === 1 ? "" : "s"}
        </button>
      )}

      {/* Progress bar */}
      {(isRunning || (!progressDismissed && (isDone || ["paused", "stopped", "error"].includes(progress.phase)))) && (
        <div className="rounded-lg border border-border bg-surface p-5">
          <div className="mb-3 flex items-center justify-between">
            <p className="text-sm text-foreground">{progress.message}</p>
            <div className="flex shrink-0 items-center gap-3">
              {progress.total > 0 && (
                <p className="font-semibold text-sm text-foreground">
                  {progress.processed} <span className="text-muted">/ {progress.total}</span>
                </p>
              )}
              {!isRunning && (
                <button
                  type="button"
                  aria-label="Dismiss extraction summary"
                  title="Dismiss extraction summary"
                  onClick={() => setProgressDismissed(true)}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-lg leading-none text-muted transition-colors hover:bg-background hover:text-foreground"
                >
                  ×
                </button>
              )}
            </div>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-background">
            <div className="h-full rounded-full bg-accent transition-all duration-500" style={{ width: `${pct}%` }} />
          </div>
          {progress.failed > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <p className="text-xs text-muted">{progress.failed} failed; failures are saved for retry.</p>
              {!isRunning && progress.runId && (
                <button
                  onClick={() => resumeImport(true)}
                  className="text-xs font-medium text-accent hover:underline"
                >
                  Retry failed pages
                </button>
              )}
            </div>
          )}
          {Object.entries(progress.failureDetails).length > 0 && (
            <ul className="mt-3 space-y-1 text-xs text-muted">
              {Object.entries(progress.failureDetails).slice(0, 5).map(([failedUrl, reason]) => (
                <li key={failedUrl} className="break-all">
                  <a href={failedUrl} target="_blank" rel="noreferrer" className="underline">{failedUrl}</a>
                  {" - "}{reason}
                </li>
              ))}
            </ul>
          )}
          {progress.truncated && (
            <p className="mt-2 text-xs text-muted">
              Discovery reached a configured product, collection, or sitemap crawl limit; more products may remain. Import a specific public category page to continue discovery.
            </p>
          )}
          {process.env.NODE_ENV !== "production" && progress.runId && (
            <div className="mt-3">
              <button
                type="button"
                onClick={toggleDiagnostics}
                disabled={diagnosticsLoading}
                className="text-xs text-accent underline-offset-2 hover:underline disabled:opacity-50"
              >
                {diagnosticsLoading ? "Loading local diagnostics…" : diagnosticsOpen ? "Hide local diagnostics" : "View local diagnostics"}
              </button>
              {diagnosticsError && <p role="alert" className="mt-2 text-xs text-red-700">{diagnosticsError}</p>}
              {diagnosticsOpen && (
                <pre className="mt-2 max-h-96 overflow-auto rounded-lg border border-border bg-background p-3 text-[10px] leading-relaxed text-muted">
                  {diagnosticsText || "No diagnostic events were recorded for this run."}
                </pre>
              )}
            </div>
          )}
        </div>
      )}

      {progress.runId && (qaBusy || qaReport || qaError) && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface px-4 py-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-foreground">AI Catalogue QA</p>
            <p className="mt-0.5 text-xs text-muted">
              {qaError ? "Some checks need attention" : qaBusy ? "Checking imported products in the background…" : "Source-page checks complete"}{" "}
              · Checked {qaReport?.checkedProductIds.length ?? 0}
              {" · "}{qaReport?.issues.length ?? 0} issue{qaReport?.issues.length === 1 ? "" : "s"} found
            </p>
            {qaError && <p role="alert" className="mt-1 text-xs text-red-700">{qaError}</p>}
          </div>
          <button
            type="button"
            onClick={() => {
              setQaSelectedIssueIds(new Set());
              setQaReviewOpen(true);
            }}
            disabled={!qaReport || qaReport.issues.length === 0}
            className="shrink-0 rounded-lg border border-border px-3 py-1.5 text-xs text-foreground transition-colors hover:border-accent/50 disabled:opacity-50"
          >
            Review suggestions
          </button>
        </section>
      )}

      {/* Add result */}
      {addResult && (
        <div className="rounded-lg border border-border bg-surface p-4 text-sm">
          {addResult.added > 0 && (
            <p className="text-foreground">Added <strong>{addResult.added}</strong> product{addResult.added !== 1 ? "s" : ""} to your project.</p>
          )}
          {addResult.duplicates > 0 && (
            <p className="text-muted">{addResult.duplicates} already in project (skipped).</p>
          )}
        </div>
      )}
      {deleteError && <p role="alert" className="text-sm text-danger">{deleteError}</p>}
      {deleteMessage && <p role="status" className="text-sm text-muted">{deleteMessage}</p>}

      {activeBrand && allProducts.length === 0 && activeProductCount === 0 && (
        <div className="rounded-lg border border-border bg-surface px-3 py-2 text-sm text-muted">
          {brandPageLoading ? (
            <p role="status" className="text-sm text-muted">Loading the first product batch…</p>
          ) : (
            <p className="text-sm text-foreground">{activeBrand.name} catalogue has no active products.</p>
          )}
        </div>
      )}
      {activeBrand && allProducts.length === 0 && activeProductCount > 0 && productResultTotal === null && !brandPageError && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface px-3 py-2 text-sm text-muted">
          <p>
            {brandPageLoading
              ? "Loading products…"
              : "The product list is ready to load."}
          </p>
          {!brandPageLoading && (
            <button
              type="button"
              onClick={() => activeBrandId && void loadBrandProductPage(activeBrandId, true, selectedCategoryNames, productSearch.trim())}
              className="rounded-lg border border-border px-3 py-1.5 text-xs text-foreground hover:border-accent/50 disabled:opacity-50"
            >
              Retry loading
            </button>
          )}
        </div>
      )}

      {/* Products section */}
      {activeBrand && (activeProductCount > 0 || allProducts.length > 0 || brandPageLoading) && (
        <>
          {reconciliationError && !reconciliationOpen && (
            <p role="alert" className="text-xs text-red-700">{reconciliationError}</p>
          )}

          {/* Compact filtering and selection toolbar */}
          <div className="sticky top-0 z-40 -mx-4 border-b border-border bg-background/95 px-4 py-2 backdrop-blur supports-[backdrop-filter]:bg-background/90">
            <div className="grid min-w-0 grid-cols-1 gap-2 2xl:grid-cols-[minmax(0,1fr)_auto] 2xl:items-center">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <div ref={categoryFilterRef} className="relative min-w-0 shrink-0">
                  <button
                    type="button"
                    aria-haspopup="dialog"
                    aria-expanded={categoryFilterMenuOpen}
                    onClick={() => setCategoryFilterMenuOpen((open) => !open)}
                    className="flex h-9 max-w-full items-center gap-2 rounded-lg border border-border bg-surface px-3 text-sm text-foreground transition-colors hover:border-accent/50"
                  >
                    <span className="max-w-44 truncate">{selectedCategoryOption.label} ({selectedCategoryOption.count})</span>
                    <svg className="h-3.5 w-3.5 flex-shrink-0 text-muted" viewBox="0 0 16 16" fill="none" aria-hidden="true">
                      <path d="m3.5 6 4.5 4 4.5-4" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
                    </svg>
                  </button>
                  {categoryFilterMenuOpen && (
                    <div
                      role="dialog"
                      aria-label="Filter products by category"
                      className="absolute left-0 top-full z-[60] mt-1 w-64 max-w-[calc(100vw-2rem)] overflow-hidden rounded-lg border border-border bg-surface shadow-lg"
                    >
                      <input
                        type="search"
                        autoFocus
                        value={categoryFilterSearch}
                        onChange={(event) => setCategoryFilterSearch(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Escape") setCategoryFilterMenuOpen(false);
                        }}
                        placeholder="Search categories"
                        aria-label="Search categories"
                        className="w-full border-b border-border bg-background px-3 py-2 text-sm text-foreground outline-none placeholder:text-muted"
                      />
                      <div role="listbox" aria-label="Product categories" className="max-h-64 overflow-y-auto p-1.5">
                        {matchingCategoryOptions.map((option) => (
                          <button
                            key={option.value}
                            type="button"
                            role="option"
                            aria-selected={categoryFilter === option.value}
                            onClick={() => {
                              setCategoryFilter(option.value);
                              setCategoryFilterSearch("");
                              setCategoryFilterMenuOpen(false);
                            }}
                            className={`flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm transition-colors ${
                              categoryFilter === option.value
                                ? "bg-accent/10 text-foreground"
                                : "text-muted hover:bg-accent/10 hover:text-foreground"
                            }`}
                          >
                            <span>{option.label}</span>
                            <span className="ml-3 text-xs text-muted">{option.count}</span>
                          </button>
                        ))}
                        {matchingCategoryOptions.length === 0 && (
                          <p className="px-3 py-2 text-sm text-muted">No matching categories.</p>
                        )}
                      </div>
                    </div>
                  )}
                </div>
                <label className="flex h-9 min-w-36 flex-1 items-center gap-2 rounded-lg border border-border bg-surface px-3 focus-within:border-accent/60">
                  <svg className="h-4 w-4 flex-shrink-0 text-muted" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <circle cx="10.8" cy="10.8" r="6.8" stroke="currentColor" strokeWidth="1.7" />
                    <path d="m16 16 4.2 4.2" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                  </svg>
                  <input
                    type="search"
                    value={productSearch}
                    onChange={(event) => setProductSearch(event.target.value)}
                    placeholder="Search products"
                    aria-label="Search fetched products by name"
                    className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted"
                  />
                </label>
                <p className="shrink-0 whitespace-nowrap text-xs text-muted" aria-live="polite">
                  <span className="sm:hidden">{visibleProducts.length} products</span>
                  <span className="hidden sm:inline">
                    {brandPageLoading
                      ? "Loading products…"
                      : `${visibleProducts.length} shown · ${activeBrand.products.length} loaded of ${productResultTotal ?? selectedCategoryOption.count}`}
                  </span>
                </p>
              </div>
              <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 2xl:justify-end">
                <div className="flex items-center gap-1 whitespace-nowrap text-xs">
                  <span className="mr-1 font-medium tabular-nums text-foreground" aria-live="polite">{selected.size} selected</span>
                  <button type="button" onClick={selectAll} disabled={selectingAll} className="rounded px-2 py-1.5 text-muted transition-colors hover:bg-surface hover:text-foreground disabled:opacity-50">
                    {selectingAll ? "Selecting…" : "Select all"}
                  </button>
                  <button type="button" onClick={selectVisible} className="rounded px-2 py-1.5 text-muted transition-colors hover:bg-surface hover:text-foreground">Select visible</button>
                  <button type="button" onClick={deselectAll} disabled={selectingAll} className="rounded px-2 py-1.5 text-muted transition-colors hover:bg-surface hover:text-foreground disabled:opacity-50">None</button>
                </div>
                {categoryFacetsError && (
                  <p role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-danger">
                    <span>{categoryFacetsError}</span>
                    <button
                      type="button"
                      onClick={() => setCategoryFacetRefresh((current) => current + 1)}
                      className="underline underline-offset-2"
                    >
                      Retry category filters
                    </button>
                  </p>
                )}
                {categoryFacetsLoading && (
                  <p role="status" className="mt-2 text-xs text-muted">Loading category filters…</p>
                )}
                <div className="flex items-center gap-2 whitespace-nowrap">
                  <button
                    type="button"
                    onClick={addToProject}
                    disabled={selected.size === 0 || adding || deleting}
                    className="h-9 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50"
                  >
                    {adding ? "Adding…" : "Add to project"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteSelectedProducts()}
                    disabled={selected.size === 0 || deleting || isRunning}
                    className="h-9 rounded-lg border border-danger/40 px-3 text-xs font-medium text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
                  >
                    {deleting ? "Deleting…" : "Delete selected"}
                  </button>
                </div>
              </div>
            </div>
            {selected.size > 0 && (
              <div className="mt-2 flex flex-col gap-2 rounded-lg bg-surface/70 p-2 sm:flex-row sm:items-center">
                <span className="shrink-0 px-1 text-xs font-medium text-muted">Change category</span>
                <div ref={categoryPickerRef} className="relative min-w-0 flex-1">
                  <label htmlFor="brand-import-category" className="sr-only">Search or create a category</label>
                  <input
                    id="brand-import-category"
                    type="text"
                    role="combobox"
                    aria-autocomplete="list"
                    aria-expanded={categoryMenuOpen}
                    aria-controls="brand-import-category-options"
                    autoComplete="off"
                    maxLength={80}
                    value={categoryEdit}
                    onFocus={() => setCategoryMenuOpen(true)}
                    onChange={(event) => {
                      setCategoryEdit(event.target.value);
                      setCategoryMenuOpen(true);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") setCategoryMenuOpen(false);
                    }}
                    placeholder="Search or create a category"
                    className="h-9 w-full rounded-lg border border-border bg-background px-3 text-sm text-foreground placeholder:text-muted focus:border-accent/60 focus:outline-none"
                  />
                  {categoryMenuOpen && (
                    <div
                      id="brand-import-category-options"
                      role="listbox"
                      aria-label="Product categories"
                      className="absolute left-0 right-0 top-full z-50 mt-1 max-h-64 overflow-y-auto rounded-lg border border-border bg-surface p-1.5 shadow-lg"
                    >
                      {matchingCategories.map((name) => (
                        <button
                          key={name}
                          type="button"
                          role="option"
                          aria-selected={categoryEdit === name}
                          onClick={() => {
                            setCategoryEdit(name);
                            setCategoryMenuOpen(false);
                          }}
                          className="flex w-full items-center rounded-lg px-3 py-2 text-left text-sm text-foreground hover:bg-accent/10"
                        >
                          {name}
                        </button>
                      ))}
                      {categoryEdit.trim() && !categoryExists && (
                        <button
                          type="button"
                          role="option"
                          aria-selected="false"
                          onClick={() => {
                            setCategoryEdit(categoryEdit.trim());
                            setCategoryMenuOpen(false);
                          }}
                          className="mt-1 flex w-full items-start gap-2 rounded-lg border-t border-border px-3 py-2 text-left text-sm text-accent hover:bg-accent/10"
                        >
                          <span aria-hidden="true">+</span>
                          <span>Create new category <strong>“{categoryEdit.trim()}”</strong></span>
                        </button>
                      )}
                      {matchingCategories.length === 0 && !categoryEdit.trim() && (
                        <p className="px-3 py-2 text-sm text-muted">No categories available.</p>
                      )}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={() => void changeSelectedCategory()}
                  disabled={!categoryEdit.trim() || categorySaving || isRunning}
                  className="h-9 shrink-0 rounded-lg bg-accent px-3 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50"
                >
                  {categorySaving ? "Updating…" : categoryExists ? "Apply category" : "Create & apply"}
                </button>
              </div>
            )}
          </div>
          {categoryResult && (
            <p
              role={categoryResult.startsWith("Error:") ? "alert" : "status"}
              className={`text-xs ${categoryResult.startsWith("Error:") ? "text-red-700" : "text-muted"}`}
            >
              {categoryResult}
            </p>
          )}

          {/* Grid */}
          <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
            {visibleProducts.length === 0 && (
              <p className="col-span-full rounded-lg border border-border bg-surface p-5 text-sm text-muted">
                {brandPageLoading
                  ? "Loading products…"
                  : "No products match the current category and search filters."}
              </p>
            )}
            {visibleProducts.map((p) => (
              <MemoCatalogCard
                key={p.id}
                product={p}
                selected={selected.has(p.id)}
                alreadyInProject={alreadyInProject.has(p.id)}
                onToggle={toggleSelect}
              />
            ))}
            {isRunning && Array.from({ length: 4 }).map((_, i) => (
              <div key={`skel-${i}`} className="animate-pulse rounded-lg border border-border bg-surface">
                <div className="h-48 bg-background sm:h-52" />
                <div className="border-t border-border p-3">
                  <div className="mb-1.5 h-2 w-16 rounded bg-border" />
                  <div className="h-3 w-3/4 rounded bg-border" />
                </div>
              </div>
            ))}
          </div>
          {activeBrand && hasMoreBrandProducts && (
            <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
              <p className="text-xs text-muted">
                Loaded {activeBrand.products.length} of {productResultTotal ?? selectedCategoryOption.count} matching products.
              </p>
              <button
                type="button"
                onClick={() => activeBrandId && void loadBrandProductPage(
                  activeBrandId,
                  false,
                  selectedCategoryNames,
                  productSearch.trim(),
                )}
                disabled={brandPageLoading}
                className="rounded-lg border border-border px-4 py-2 text-sm text-foreground transition-colors hover:border-accent/50 disabled:opacity-50"
              >
                {brandPageLoading ? "Loading products…" : `Load next ${PRODUCT_PAGE_SIZE} products`}
              </button>
            </div>
          )}
        </>
      )}

      {/* Empty skeleton while discovering */}
      {isRunning && allProducts.length === 0 && (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
          {Array.from({ length: 10 }).map((_, i) => (
            <div key={i} className="animate-pulse rounded-lg border border-border bg-surface">
              <div className="h-48 bg-background sm:h-52" />
              <div className="border-t border-border p-3">
                <div className="mb-1.5 h-2 w-16 rounded bg-border" />
                <div className="h-3 w-3/4 rounded bg-border" />
              </div>
            </div>
          ))}
        </div>
      )}

      {activeBrand && (activeBrand.archivedDuplicateCount > 0 || archivedDuplicateProducts.length > 0) && (
        <details className="rounded-lg border border-border bg-surface p-4">
          <summary className="cursor-pointer text-sm text-foreground">
            Archived duplicate entries ({activeBrand?.archivedDuplicateCount ?? archivedDuplicates.length}) - reversible
          </summary>
          {archivedDuplicateLoading && (
            <p role="status" className="mt-2 text-xs text-muted">Loading archived duplicates…</p>
          )}
          {archivedDuplicateError && (
            <div role="alert" className="mt-2 flex flex-wrap items-center gap-2 text-xs text-danger">
              <span>{archivedDuplicateError}</span>
              <button
                type="button"
                onClick={() => activeBrandId && void loadArchivedDuplicatePage(activeBrandId, true)}
                disabled={archivedDuplicateLoading}
                className="underline underline-offset-2 disabled:opacity-50"
              >
                Retry
              </button>
            </div>
          )}
          {archivedDuplicates.length < activeArchivedDuplicateTotal && (
            <p className="mt-2 text-xs text-muted">
              Showing {archivedDuplicates.length} of {activeArchivedDuplicateTotal} archived duplicate records.
            </p>
          )}
          <div className="mt-3 space-y-2">
            {archivedDuplicates.map((product) => (
              <div key={product.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-2">
                <div className="min-w-0">
                  <p className="truncate text-sm text-foreground">{product.name}</p>
                  <a
                    href={product.source_url}
                    target="_blank"
                    rel="noreferrer"
                    className="block truncate text-xs text-accent hover:underline"
                  >
                    {product.source_url}
                  </a>
                </div>
                <button
                  type="button"
                  onClick={() => restoreDuplicate(product.id)}
                  disabled={restoringDuplicateId !== null}
                  className="rounded-md border border-border px-3 py-1.5 text-xs text-foreground hover:border-accent/50 disabled:opacity-50"
                >
                  {restoringDuplicateId === product.id ? "Restoring…" : "Restore"}
                </button>
              </div>
            ))}
          </div>
          {archivedDuplicates.length < activeArchivedDuplicateTotal && (
            <button
              type="button"
              onClick={() => activeBrandId && void loadArchivedDuplicatePage(activeBrandId)}
              disabled={archivedDuplicateLoading}
              className="mt-3 rounded-lg border border-border px-3 py-1.5 text-xs text-foreground hover:border-accent/50 disabled:opacity-50"
            >
              {archivedDuplicateLoading ? "Loading…" : `Load next ${PRODUCT_PAGE_SIZE} archived duplicates`}
            </button>
          )}
        </details>
      )}

      {reconciliationOpen && reconciliationPreview && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="presentation">
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="reconciliation-title"
            className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-lg border border-border bg-surface p-5 shadow-lg"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="reconciliation-title" className="font-semibold text-xl text-foreground">
                  Review {activeBrand?.name} catalogue
                </h2>
                <p className="mt-1 text-sm text-muted">
                  These are proposals based on each product URL and matching product images. Nothing changes until you apply the reviewed selections.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReconciliationOpen(false)}
                className="rounded-md border border-border px-3 py-1.5 text-sm text-muted hover:text-foreground"
              >
                Close
              </button>
            </div>

            {reconciliationError && (
              <p role="alert" className="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-700">
                {reconciliationError}
              </p>
            )}

            <div className="mt-5">
              <h3 className="text-sm font-medium text-foreground">
                Category corrections ({reconciliationPreview.categoryCorrections.length})
              </h3>
              <p className="mt-1 text-xs text-muted">
                Checked corrections replace the saved category with the category identified by that product&apos;s URL.
              </p>
              {reconciliationPreview.categoryCorrections.length === 0 ? (
                <p className="mt-2 text-sm text-muted">No route-obvious category corrections were found.</p>
              ) : (
                <div className="mt-2 divide-y divide-border rounded-lg border border-border">
                  {reconciliationPreview.categoryCorrections.map((correction) => (
                    <label key={correction.id} className="flex cursor-pointer items-start gap-3 p-3">
                      <input
                        type="checkbox"
                        checked={selectedCorrectionIds.has(correction.id)}
                        onChange={(event) => {
                          setSelectedCorrectionIds((previous) => {
                            const next = new Set(previous);
                            if (event.target.checked) next.add(correction.id);
                            else next.delete(correction.id);
                            return next;
                          });
                        }}
                        className="mt-1 accent-accent"
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block text-sm text-foreground">
                          {correction.name}: {correction.currentCategory || "Uncategorized"} → {correction.proposedCategory}
                        </span>
                        <a
                          href={correction.sourceUrl}
                          target="_blank"
                          rel="noreferrer"
                          onClick={(event) => event.stopPropagation()}
                          className="mt-1 block truncate text-xs text-accent hover:underline"
                        >
                          {correction.sourceUrl}
                        </a>
                      </span>
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="mt-5">
              <h3 className="text-sm font-medium text-foreground">
                Possible duplicate aliases ({reconciliationPreview.duplicateCandidates.length} groups)
              </h3>
              <p className="mt-1 text-xs text-muted">
                Only high-confidence identities appear here. Uncertain matches are listed separately for review and will not be archived automatically.
              </p>
              {reconciliationPreview.duplicateCandidates.length === 0 ? (
                <p className="mt-2 text-sm text-muted">No high-confidence duplicate aliases were found.</p>
              ) : (
                <div className="mt-2 space-y-3">
                  {reconciliationPreview.duplicateCandidates.map((candidate) => {
                    const selected = selectedDuplicateGroupIds.has(candidate.id);
                    return (
                      <div key={candidate.id} className="rounded-lg border border-border p-3">
                        <label className="flex items-start gap-3">
                          <input
                            type="checkbox"
                            checked={selected}
                            onChange={(event) => {
                              setSelectedDuplicateGroupIds((previous) => {
                                const next = new Set(previous);
                                if (event.target.checked) next.add(candidate.id);
                                else next.delete(candidate.id);
                                return next;
                              });
                            }}
                            className="mt-1 accent-accent"
                          />
                          <span className="text-sm text-foreground">
                            Archive aliases for {candidate.name} · {candidate.category}
                          </span>
                        </label>
                        <select
                          value={duplicateKeepers[candidate.id] ?? ""}
                          onChange={(event) => setDuplicateKeepers((previous) => ({
                            ...previous,
                            [candidate.id]: event.target.value,
                          }))}
                          disabled={!selected}
                          aria-label={`Record to keep for ${candidate.name}`}
                          className="mt-3 w-full rounded-lg border border-border bg-background px-3 py-2 text-xs text-foreground disabled:opacity-50"
                        >
                          {candidate.products.map((product) => (
                            <option key={product.id} value={product.id}>
                              Keep: {product.category_name || "Uncategorized"} - {product.source_url}
                            </option>
                          ))}
                        </select>
                        <p className="mt-2 text-xs text-muted">
                          {candidate.productIds.length - 1} other record{candidate.productIds.length === 2 ? "" : "s"} will be reversibly archived.
                        </p>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="mt-5">
              <h3 className="text-sm font-medium text-foreground">
                Identity review queue ({reconciliationPreview.identityReviews.length} pairs)
              </h3>
              <p className="mt-1 text-xs text-muted">
                These records share some evidence but are not safe to merge without a human decision.
              </p>
              {reconciliationPreview.identityReviews.length === 0 ? (
                <p className="mt-2 text-sm text-muted">No uncertain identity pairs were found.</p>
              ) : (
                <div className="mt-2 space-y-2">
                  {reconciliationPreview.identityReviews.map((candidate) => (
                    <div key={candidate.id} className="rounded-lg border border-border p-3">
                      <div className="flex items-center justify-between gap-3 text-xs text-muted">
                        <span className="capitalize">{candidate.decision.replaceAll("_", " ")}</span>
                        <span>{Math.round(candidate.confidence * 100)}% confidence</span>
                      </div>
                      <p className="mt-1 text-sm text-foreground">{candidate.reason}</p>
                      <ul className="mt-2 space-y-1">
                        {candidate.products.map((product) => (
                          <li key={product.id}>
                            <a
                              href={product.source_url}
                              target="_blank"
                              rel="noreferrer"
                              className="block truncate text-xs text-accent hover:underline"
                            >
                              {product.name} · {product.category_name || "Uncategorized"}
                            </a>
                          </li>
                        ))}
                      </ul>
                      {candidate.evidence.length > 0 && (
                        <p className="mt-2 text-xs text-muted">Evidence: {candidate.evidence.join(", ")}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
              <p className="text-xs text-muted">
                Selected: {selectedCorrectionIds.size} category correction{selectedCorrectionIds.size === 1 ? "" : "s"} and{" "}
                {selectedDuplicateLinks.length} reversible duplicate record{selectedDuplicateLinks.length === 1 ? "" : "s"}; projected sofa count: {projectedSofaCount}.
              </p>
              <button
                type="button"
                onClick={applyReconciliation}
                disabled={reconciliationApplying || (selectedCorrectionIds.size === 0 && selectedDuplicateLinks.length === 0)}
                className="rounded-md bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent-hover disabled:opacity-50"
              >
                {reconciliationApplying ? "Applying…" : "Apply reviewed corrections"}
              </button>
            </div>
            <p className="mt-2 text-xs text-muted">
              Archived records can be restored from the catalogue page. Existing project products are not deleted or changed.
            </p>
          </section>
        </div>
      )}

      {qaReviewOpen && qaReport && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="presentation">
          <section
            role="dialog"
            aria-modal="true"
            aria-labelledby="catalogue-qa-title"
            className="max-h-[90vh] w-full max-w-3xl overflow-y-auto rounded-lg border border-border bg-surface p-5 shadow-lg"
          >
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 id="catalogue-qa-title" className="font-semibold text-xl text-foreground">AI Catalogue QA</h2>
                <p className="mt-1 text-sm text-muted">
                  Checked {qaReport.checkedProductIds.length} imported product(s). Suggestions use official source evidence; nothing changes until approved.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setQaReviewOpen(false)}
                className="rounded-md border border-border px-3 py-1.5 text-sm text-muted hover:text-foreground"
              >
                Close
              </button>
            </div>

            {qaError && (
              <p role="alert" className="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-700">
                {qaError}
              </p>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-muted">
                {pendingQaIssues.length} pending issue(s) · {applicableQaIssues.length} have a safe suggested correction
              </p>
              <button
                type="button"
                onClick={() => setQaSelectedIssueIds(new Set(applicableQaIssues.map((item) => item.id)))}
                disabled={applicableQaIssues.length === 0}
                className="rounded-lg border border-border px-3 py-1.5 text-xs text-foreground hover:border-accent/50 disabled:opacity-50"
              >
                Select all suggestions
              </button>
            </div>

            {qaReport.issues.length === 0 ? (
              <p className="mt-4 rounded-lg border border-border p-4 text-sm text-muted">
                No catalogue issues were found in the products checked so far.
              </p>
            ) : (
              <div className="mt-3 space-y-3">
                {qaReport.issues.map((item) => {
                  const canApprove = item.status === "pending" && Boolean(item.suggestedValue);
                  return (
                    <article key={item.id} className="rounded-lg border border-border p-3">
                      <div className="flex flex-wrap items-start gap-3">
                        {canApprove && (
                          <input
                            type="checkbox"
                            aria-label={`Select ${item.type} correction for ${item.productName}`}
                            checked={qaSelectedIssueIds.has(item.id)}
                            onChange={() => toggleQaIssue(item.id)}
                            className="mt-1 accent-accent"
                          />
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="rounded-full border border-border px-2 py-0.5 text-muted">
                              {item.type}
                            </span>
                            <span className="text-muted">{Math.round(item.confidence * 100)}% confidence</span>
                            {item.status !== "pending" && (
                              <span className="capitalize text-accent">{item.status}</span>
                            )}
                          </div>
                          <p className="mt-1 text-sm font-medium text-foreground">{item.productName}</p>
                          <p className="mt-1 break-words text-xs text-muted">
                            Existing: {item.existingValue || "Missing"}
                          </p>
                          <p className="mt-0.5 break-words text-xs text-foreground">
                            Suggested: {item.suggestedValue || "No safe correction found"}
                          </p>
                          {item.relatedProductName && (
                            <p className="mt-1 text-xs text-muted">
                              Similar catalogue record: {item.relatedProductName}. Approval will reversibly archive the suspected duplicate only.
                            </p>
                          )}
                          <p className="mt-2 text-xs text-muted">Evidence: {item.evidence}</p>
                          {item.evidenceUrl && (
                            <a
                              href={item.evidenceUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="mt-1 block truncate text-xs text-accent hover:underline"
                            >
                              {item.evidenceUrl}
                            </a>
                          )}
                        </div>
                        {canApprove && (
                          <button
                            type="button"
                            onClick={() => void approveQaIssues([item.id])}
                            disabled={qaApplying}
                            className="shrink-0 rounded-lg border border-border px-3 py-1.5 text-xs text-foreground hover:border-accent/50 disabled:opacity-50"
                          >
                            Approve
                          </button>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            )}

            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-4">
              <p className="text-xs text-muted">Selected: {qaSelectedIssueIds.size}</p>
              <button
                type="button"
                onClick={() => void approveQaIssues([...qaSelectedIssueIds])}
                disabled={qaApplying || qaSelectedIssueIds.size === 0}
                className="rounded-md bg-accent px-5 py-2.5 text-sm font-medium text-accent-foreground hover:bg-accent-hover disabled:opacity-50"
              >
                {qaApplying ? "Applying…" : "Approve selected"}
              </button>
            </div>
          </section>
        </div>
      )}
    </div>
  );
}
