"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { SmartImage } from "@/components/common/SmartImage";
import { CopyProductsDialog } from "@/components/project/CopyProductsDialog";

type LibraryProduct = {
  id: string;
  name: string;
  brand_name: string | null;
  source_url: string | null;
  description: string | null;
  images: string[];
  primary_image_url: string | null;
  image_public_url: string | null;
  category_name: string | null;
  category: { name: string; slug: string } | null;
  extracted_at: string;
};

type ImportRun = {
  id: string;
  brandName: string | null;
  discovered: number;
  processed: number;
  added: number;
  duplicates: number;
  failed: number;
  failedUrlCount: number;
  discoveryTruncated: boolean;
  hasMore: boolean;
  status: string;
};

const PAGE_SIZE = 60;
const MAX_DISCOVERED_PRODUCTS = 5000;
const LIBRARY_RUN_KEY = "altossa-library-run";
const missingImage = <div className="flex h-full items-center justify-center text-xs text-muted">Image unavailable</div>;

export function LibraryView({ returnProjectId }: { returnProjectId: string | null }) {
  const [products, setProducts] = useState<LibraryProduct[]>([]);
  const [total, setTotal] = useState(0);
  const [brands, setBrands] = useState<string[]>([]);
  const [categories, setCategories] = useState<{ name: string; slug: string }[]>([]);
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [brand, setBrand] = useState("");
  const [category, setCategory] = useState("");
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [url, setUrl] = useState("");
  const [importing, setImporting] = useState(false);
  const [stopping, setStopping] = useState(false);
  const stopRef = useRef(false);
  const [run, setRun] = useState<ImportRun | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [showCopy, setShowCopy] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query), 250);
    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    let active = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- show loading while server-side filters refresh
    setLoading(true);
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (debouncedQuery) params.set("q", debouncedQuery);
    if (brand) params.set("brand", brand);
    if (category) params.set("category", category);
    fetch(`/api/library?${params}`)
      .then(async (response) => {
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Could not load the Library.");
        if (!active) return;
        setError(null);
        setProducts(data.products);
        setTotal(data.total);
        setBrands(data.brands);
        setCategories(data.categories);
      })
      .catch((cause) => { if (active) setError((cause as Error).message); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [debouncedQuery, brand, category]);

  useEffect(() => {
    const savedRunId = sessionStorage.getItem(LIBRARY_RUN_KEY);
    if (!savedRunId) return;
    sessionStorage.setItem(LIBRARY_RUN_KEY, savedRunId);
    fetch(`/api/library/import?runId=${encodeURIComponent(savedRunId)}`)
      .then(async (response) => {
        const data = await response.json();
        if (response.ok) setRun(data.run);
        else sessionStorage.removeItem(LIBRARY_RUN_KEY);
      })
      .catch(() => {});
  }, []);

  const refreshProducts = async (filters?: { q?: string; brand?: string; category?: string }) => {
    const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
    const activeFilters = filters ?? { q: debouncedQuery, brand, category };
    if (activeFilters.q) params.set("q", activeFilters.q);
    if (activeFilters.brand) params.set("brand", activeFilters.brand);
    if (activeFilters.category) params.set("category", activeFilters.category);
    const response = await fetch(`/api/library?${params}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Could not refresh the Library.");
    setProducts(data.products);
    setTotal(data.total);
    setBrands(data.brands);
    setCategories(data.categories);
  };

  const loadMore = async () => {
    setLoadingMore(true);
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String(products.length) });
      if (debouncedQuery) params.set("q", debouncedQuery);
      if (brand) params.set("brand", brand);
      if (category) params.set("category", category);
      const response = await fetch(`/api/library?${params}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not load more products.");
      setProducts((current) => [...current, ...data.products]);
      setTotal(data.total);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setLoadingMore(false);
    }
  };

  // Leaving the page ends the loop after the batch in progress.
  useEffect(() => {
    stopRef.current = false;
    return () => { stopRef.current = true; };
  }, []);

  useEffect(() => {
    if (!importing) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [importing]);

  const requestImport = async (body: Record<string, unknown>, repeatable: boolean) => {
    for (let attempt = 1; ; attempt++) {
      let response: Response | null = null;
      try {
        response = await fetch("/api/library/import", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch (cause) {
        if (!repeatable || attempt >= 3) throw cause;
      }
      if (response) {
        const data = await response.json().catch(() => null);
        if (response.ok && data?.run) return data;
        if (!repeatable || attempt >= 3 || ![502, 503, 504].includes(response.status)) {
          throw new Error(data?.error || `Library import failed (${response.status}).`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 3000));
    }
  };

  /** Runs batch after batch until every discovered page is read, or Stop is pressed. */
  const submitImport = async (action: "start" | "process" | "retry_failed" | "discover_more") => {
    setImporting(true);
    setStopping(false);
    stopRef.current = false;
    setError(null);
    setMessage(null);
    const totals = { added: 0, duplicates: 0, failed: 0, imageFailures: 0 };
    const counts = () =>
      `added ${totals.added}, duplicates ${totals.duplicates}, failed ${totals.failed}` +
      (totals.imageFailures ? `, images unavailable ${totals.imageFailures}` : "");
    try {
      let step = action;
      let runId = run?.id;
      let discovered = run?.discovered ?? 0;
      for (;;) {
        const data = await requestImport(step === "start" ? { action: step, url } : { action: step, runId }, step !== "start");
        const current: ImportRun = data.run;
        totals.added += data.batch.added;
        totals.duplicates += data.batch.duplicates;
        totals.failed += data.batch.failed;
        totals.imageFailures += data.batch.imageFailures ?? 0;
        setRun(current);
        sessionStorage.setItem(LIBRARY_RUN_KEY, current.id);
        if (step === "start") setUrl("");
        setMessage(`Extracting ${current.brandName ?? "products"}: ${current.processed} of ${current.discovered} pages read; ${counts()}. Keep this page open.`);
        await refreshProducts().catch(() => {});
        const nothingNew = step === "discover_more" && current.discovered <= discovered;
        discovered = current.discovered;
        runId = current.id;
        const more = current.hasMore
          ? "process"
          : current.discoveryTruncated && current.discovered < MAX_DISCOVERED_PRODUCTS && !nothingNew
            ? "discover_more"
            : null;
        if (!more || stopRef.current) {
          const noMore = nothingNew ? " No further product pages were found from this link; for more, paste a category page link." : "";
          setMessage(`${more ? "Stopped" : "Finished"}: ${current.processed} of ${current.discovered} pages read; ${counts()}.${noMore}`);
          break;
        }
        step = more;
      }
    } catch (cause) {
      setError(`${(cause as Error).message} Products saved so far are kept.`);
    } finally {
      setImporting(false);
      setStopping(false);
    }
  };

  const continueRun = () => {
    if (!run) return;
    if (run.hasMore) void submitImport("process");
    else if (run.discoveryTruncated && run.discovered < MAX_DISCOVERED_PRODUCTS) void submitImport("discover_more");
    else if (run.failedUrlCount > 0) void submitImport("retry_failed");
  };

  const toggleProduct = (id: string) => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleVisible = () => {
    setSelectedIds((previous) => {
      const next = new Set(previous);
      const visibleIds = products.map((product) => product.id);
      const allSelected = visibleIds.length > 0 && visibleIds.every((id) => next.has(id));
      for (const id of visibleIds) {
        if (allSelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

  const deleteSelectedProducts = async () => {
    const productIds = [...selectedIds];
    if (productIds.length === 0 || deleting) return;
    if (!window.confirm(`Permanently delete ${productIds.length} selected product(s) from the Global Library? Products already copied into projects will remain there.`)) return;
    setDeleting(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch("/api/library", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "products", productIds }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not delete the selected products.");
      setSelectedIds(new Set());
      await refreshProducts();
      setMessage(`Deleted ${data.deleted} product(s) from the Global Library.${data.imageCleanupWarning ? ` ${data.imageCleanupWarning}` : ""}`);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  const deleteSelectedBrand = async () => {
    const brandName = brand;
    if (!brandName || deleting) return;
    if (!window.confirm(`Permanently delete every "${brandName}" product from the Global Library, including records from Brand Import? Products already copied into projects will remain.`)) return;
    setDeleting(true);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch("/api/library", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "brand", brandName }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || `Could not delete ${brandName}.`);
      setBrand("");
      setSelectedIds(new Set());
      await refreshProducts({ q: debouncedQuery, brand: "", category });
      setMessage(`Deleted ${data.deleted} product(s) for ${brandName}.${data.imageCleanupWarning ? ` ${data.imageCleanupWarning}` : ""}`);
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setDeleting(false);
    }
  };

  const hasActiveFilters = Boolean(query.trim() || brand || category);
  const librarySummary = [
    {
      label: "Products in view",
      value: total,
      detail: hasActiveFilters ? "Matching current filters" : "Shared across projects",
      tone: "text-accent",
    },
    { label: "Brands", value: brands.length, detail: "Represented in the collection", tone: "text-foreground" },
    { label: "Categories", value: categories.length, detail: "Available to browse", tone: "text-foreground" },
    {
      label: "Selected",
      value: selectedIds.size,
      detail: selectionMode ? "Ready for copy or presentation" : "Enter selection mode to choose",
      tone: "text-foreground",
    },
  ];

  const downloadPresentation = async () => {
    if (selectedIds.size === 0) return;
    setExporting(true);
    setError(null);
    try {
      const response = await fetch("/api/presentations", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ source: "library", productIds: [...selectedIds] }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.error || "Could not generate the presentation.");
      }
      const href = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = href;
      link.download = `altossa-product-library-${new Date().toISOString().slice(0, 10)}.pptx`;
      link.click();
      URL.revokeObjectURL(href);
      const missingImages = Number(response.headers.get("X-Missing-Images") ?? "0");
      setMessage(missingImages ? `Presentation downloaded; ${missingImages} product(s) had no accessible image.` : "Presentation downloaded.");
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="min-h-full">
      <header className="border-b border-border/80 bg-header/80">
        <div className="w-full">
          <section className="flex flex-wrap items-end justify-between gap-5 px-6 py-7 sm:px-8 xl:px-10">
            <div>
              <Link
                href={returnProjectId ? `/p/${returnProjectId}` : "/"}
                className="text-xs tracking-[0.16em] text-muted transition-colors hover:text-foreground"
              >
                {returnProjectId ? "← Project catalogue" : "← Projects"}
              </Link>
              <h1 className="mt-3 font-semibold text-3xl tracking-tight text-foreground sm:text-4xl">Global Library</h1>
              <p className="mt-2 max-w-2xl text-sm text-muted">
                A shared product index for discovering, organizing, and reusing design pieces across client projects.
              </p>
            </div>
            <div className="flex items-center gap-3">
            </div>
          </section>

          <section aria-label="Library overview" className="grid grid-cols-2 gap-3 px-6 sm:px-8 lg:grid-cols-4 xl:px-10">
            {librarySummary.map((item) => (
              <div key={item.label} className="relative overflow-hidden rounded-lg border border-border bg-surface p-4 sm:p-5">
                <div className="mb-4 flex items-center justify-between gap-2">
                  <p className="text-[10px] font-semibold tracking-[0.15em] text-muted">{item.label}</p>
                </div>
                <p className={`font-semibold text-3xl tabular-nums ${item.tone}`}>{item.value.toLocaleString()}</p>
                <p className="mt-1 text-xs text-muted">{item.detail}</p>
              </div>
            ))}
          </section>

          <section aria-label="Library search and import" className="mx-6 mt-6 rounded-lg border border-border bg-surface/50 p-3 sm:mx-8 sm:p-4 xl:mx-10">
            <div className="grid grid-cols-1 gap-3 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
              <div className="flex min-w-0 items-center gap-3 rounded-lg border border-border bg-background px-4 py-3 transition-colors focus-within:border-accent">
                <svg className="h-4 w-4 shrink-0 text-muted" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                  <circle cx="11" cy="11" r="6.5" stroke="currentColor" strokeWidth="1.6" />
                  <path d="m16 16 4 4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                </svg>
                <input
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  placeholder="Search products by name, brand, or category…"
                  aria-label="Search Library products by name, brand, or category"
                  className="min-w-0 flex-1 bg-transparent text-sm text-foreground outline-none placeholder:text-muted"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    aria-label="Clear Library search"
                    className="shrink-0 text-xs text-muted hover:text-foreground"
                  >
                    Clear
                  </button>
                )}
              </div>

              <form
                className="flex min-w-0 flex-wrap gap-2"
                onSubmit={(event) => { event.preventDefault(); void submitImport("start"); }}
              >
                <input
                  value={url}
                  onChange={(event) => setUrl(event.target.value)}
                  placeholder="Paste a brand website or individual product URL"
                  aria-label="Brand or product URL"
                  className="min-w-[220px] flex-1 rounded-lg border border-border bg-background px-4 py-2 text-sm text-foreground outline-none focus:border-accent"
                  type="text"
                  required
                />
                <button disabled={importing} className="rounded-lg bg-accent px-5 py-2 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-50">
                  {importing ? "Extracting…" : "Add to Library"}
                </button>
              </form>
            </div>
          </section>

          <section className="mt-5 flex flex-wrap items-center justify-between gap-4 px-6 pb-6 sm:px-8 xl:px-10">
            <div>
              <h2 className="font-semibold text-lg text-foreground">Browse collection</h2>
              <p className="mt-1 text-xs text-muted">Filter products by brand or category</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select value={brand} onChange={(event) => setBrand(event.target.value)} aria-label="Filter by brand" className="rounded-lg border border-border bg-surface px-4 py-2.5 text-sm text-foreground">
                <option value="">All brands</option>
                {brands.map((name) => <option key={name} value={name}>{name}</option>)}
              </select>
              <select value={category} onChange={(event) => setCategory(event.target.value)} aria-label="Filter by category" className="rounded-lg border border-border bg-surface px-4 py-2.5 text-sm text-foreground">
                <option value="">All categories</option>
                {categories.map((item) => <option key={item.slug} value={item.slug}>{item.name}</option>)}
              </select>
              <button
                onClick={() => {
                  setSelectionMode((current) => !current);
                  setSelectedIds(new Set());
                }}
                className="rounded-lg border border-border px-4 py-2.5 text-sm text-muted transition-colors hover:border-accent/50 hover:text-foreground"
              >
                {selectionMode ? "Cancel selection" : "Select products"}
              </button>
              {selectionMode && (
                <>
                  <span className="px-1 text-xs tabular-nums text-muted">{selectedIds.size} selected</span>
                  <button onClick={toggleVisible} className="rounded-lg border border-border px-3 py-2.5 text-xs text-muted transition-colors hover:border-accent/50 hover:text-foreground">
                    Select visible
                  </button>
                  <button onClick={() => setShowCopy(true)} disabled={!selectedIds.size} className="rounded-lg border border-border px-3 py-2.5 text-xs text-muted transition-colors hover:border-accent/50 hover:text-foreground disabled:opacity-40">
                    Copy to project
                  </button>
                  <button onClick={downloadPresentation} disabled={!selectedIds.size || exporting} className="rounded-lg bg-accent px-3 py-2.5 text-xs font-semibold text-accent-foreground transition-colors hover:bg-accent-hover disabled:opacity-40">
                    {exporting ? "Generating…" : "Download PPT"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteSelectedProducts()}
                    disabled={!selectedIds.size || deleting}
                    className="rounded-lg border border-danger/40 px-3 py-2.5 text-xs font-semibold text-danger transition-colors hover:bg-danger/10 disabled:opacity-40"
                  >
                    {deleting ? "Deleting…" : "Delete selected"}
                  </button>
                </>
              )}
              {brand && (
                <button
                  type="button"
                  onClick={() => void deleteSelectedBrand()}
                  disabled={deleting}
                  className="rounded-lg border border-danger/40 px-4 py-2.5 text-sm text-danger transition-colors hover:bg-danger/10 disabled:opacity-50"
                >
                  {deleting ? "Deleting…" : "Delete brand"}
                </button>
              )}
            </div>
          </section>

          {run && (importing || run.hasMore || run.discoveryTruncated || run.failedUrlCount > 0) && (
            <div className="mx-6 mb-5 flex flex-wrap items-center gap-3 rounded-lg border border-border bg-surface px-4 py-3 sm:mx-8 xl:mx-10">
              <p className="mr-auto text-sm text-muted">
                {run.brandName}: {run.discovered} discovered, {run.processed} processed, {run.added} added, {run.duplicates} duplicates, {run.failed} failed.
              </p>
              {importing && (
                <button
                  type="button"
                  onClick={() => { stopRef.current = true; setStopping(true); }}
                  disabled={stopping}
                  className="rounded-lg border border-border px-4 py-2 text-xs text-foreground disabled:opacity-50"
                >
                  {stopping ? "Stopping after this batch…" : "Stop"}
                </button>
              )}
              {!importing && (run.hasMore || (run.discoveryTruncated && run.discovered < MAX_DISCOVERED_PRODUCTS) || run.failedUrlCount > 0) && (
                <button onClick={continueRun} disabled={importing} className="rounded-lg border border-accent px-4 py-2 text-xs text-accent hover:bg-accent/10 disabled:opacity-50">
                  {importing ? "Working…" : run.hasMore ? "Continue extraction" : run.discoveryTruncated && run.discovered < MAX_DISCOVERED_PRODUCTS ? "Discover more products" : "Retry failed products"}
                </button>
              )}
            </div>
          )}
          {error && <p className="mx-6 mb-4 text-sm text-danger sm:mx-8 xl:mx-10" role="alert">{error}</p>}
          {message && <p className="mx-6 mb-4 text-sm text-muted sm:mx-8 xl:mx-10" role="status">{message}</p>}
          {!importing && run?.discoveryTruncated && !run.hasMore && (
            <p className="mx-6 mb-4 text-xs text-muted sm:mx-8 xl:mx-10">
              {run.discovered >= MAX_DISCOVERED_PRODUCTS
                ? "The 5,000-product safety limit is reached. Start another import from a specific category to continue safely."
                : "The site has more catalogue pages to scan; continue discovery to extend this import."}
            </p>
          )}
        </div>
      </header>

      <div className="flex flex-wrap items-end justify-between gap-3 px-6 pt-6 sm:px-8 xl:px-10">
        <div>
          <p className="text-[10px] font-semibold tracking-[0.18em] text-accent">Library inventory</p>
          <h2 className="mt-1 font-semibold text-xl text-foreground">Product collection</h2>
        </div>
        <p className="rounded-lg border border-border bg-surface px-3 py-2 text-xs tabular-nums text-muted">
          Showing {total === 0 ? 0 : 1}–{Math.min(products.length, total)} of {total.toLocaleString()}
        </p>
      </div>

      {loading ? (
        <div className="grid grid-cols-2 gap-4 px-6 pb-8 pt-4 sm:grid-cols-3 sm:px-8 lg:grid-cols-4 xl:grid-cols-5 xl:px-10 2xl:grid-cols-6">
          {Array.from({ length: 10 }, (_, index) => <div key={index} className="aspect-[4/5] animate-pulse rounded-lg border border-border bg-surface" />)}
        </div>
      ) : products.length === 0 ? (
        <div className="mx-6 my-4 flex min-h-64 flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border bg-surface/40 px-6 text-center text-muted sm:mx-8 xl:mx-10">
          <div className="mb-2 flex h-12 w-12 items-center justify-center rounded-lg border border-accent/20 bg-accent/10 text-xl text-accent">
            {hasActiveFilters ? "⌕" : "＋"}
          </div>
          <p className="font-semibold text-lg text-foreground">
            {hasActiveFilters ? "No products match these filters" : "Your Library is ready"}
          </p>
          <p className="max-w-md text-sm">
            {hasActiveFilters
              ? "Try another search or adjust the brand and category filters."
              : "Add a brand website to discover its catalogue, or paste a product link to add one item."}
          </p>
          {hasActiveFilters && (
            <button
              onClick={() => {
                setQuery("");
                setBrand("");
                setCategory("");
              }}
              className="mt-2 rounded-lg border border-border px-4 py-2 text-xs text-muted transition-colors hover:border-accent/50 hover:text-foreground"
            >
              Clear search and filters
            </button>
          )}
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 px-6 pb-8 pt-4 sm:grid-cols-3 sm:px-8 lg:grid-cols-4 xl:grid-cols-5 xl:px-10 2xl:grid-cols-6">
          {products.map((product) => {
            const image = product.image_public_url || product.primary_image_url || product.images?.[0] || null;
            const selected = selectedIds.has(product.id);
            const categoryName = product.category?.name || product.category_name;
            const cardContent = (
              <>
                <div className="relative aspect-[4/3] w-full overflow-hidden bg-background">
                  <SmartImage src={image} alt={product.name} className="object-contain p-3 transition-transform duration-300 group-hover:scale-[1.04]" fallback={missingImage} />
                </div>
                <div className="flex flex-1 flex-col border-t border-border p-3.5">
                  <p className="truncate text-[10px] font-semibold tracking-[0.14em] text-muted">{product.brand_name || "Unknown brand"}</p>
                  <p className="mt-1 line-clamp-2 font-semibold text-base leading-snug text-foreground">{product.name}</p>
                  <div className="mt-3 flex min-h-6 items-center justify-between gap-2">
                    {categoryName ? (
                      <span className="max-w-[calc(100%-1.5rem)] truncate rounded border border-border bg-background px-2 py-1 text-[9px] text-muted">{categoryName}</span>
                    ) : (
                      <span className="text-[10px] text-muted">Uncategorized</span>
                    )}
                    {product.source_url && <span className="shrink-0 text-sm text-accent" aria-hidden="true">↗</span>}
                  </div>
                </div>
              </>
            );
            return (
              <article key={product.id} className={`group relative flex min-w-0 flex-col overflow-hidden rounded-lg border bg-surface transition-all duration-200 ${selected ? "border-accent" : "border-border hover:border-accent/45"}`}>
                <div className="absolute left-0 top-4 z-10 h-10 w-0.5 rounded-r bg-accent/70 opacity-0 transition-opacity group-hover:opacity-100" />
                {product.source_url ? (
                  <a href={product.source_url} target="_blank" rel="noopener noreferrer" className="flex min-h-0 flex-1 flex-col" title="Open original product page">
                    {cardContent}
                  </a>
                ) : (
                  <div className="flex min-h-0 flex-1 flex-col">{cardContent}</div>
                )}
                {selectionMode && (
                  <label className="absolute right-3 top-3 z-10 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-border bg-surface/95 shadow">
                    <input type="checkbox" checked={selected} onChange={() => toggleProduct(product.id)} aria-label={`Select ${product.name}`} className="h-4 w-4 accent-[var(--accent)]" />
                  </label>
                )}
              </article>
            );
          })}
        </div>
      )}

      {!loading && products.length < total && (
        <div className="flex justify-center pb-8">
          <button onClick={loadMore} disabled={loadingMore} className="rounded-md border border-border px-5 py-2 text-xs text-muted hover:text-foreground disabled:opacity-50">
            {loadingMore ? "Loading…" : `Load more (${products.length} of ${total})`}
          </button>
        </div>
      )}

      {showCopy && (
        <CopyProductsDialog
          productIds={[...selectedIds]}
          onClose={() => setShowCopy(false)}
          onCopied={(result) => {
            setSelectedIds(new Set());
            setMessage(`Copied ${result.added} product(s); ${result.duplicates} duplicate(s) skipped.`);
          }}
        />
      )}
    </div>
  );
}
