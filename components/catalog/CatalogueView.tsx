"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { fetchBrands, fetchCategories, fetchProducts } from "@/lib/client/api";
import { CategoryFilterBar } from "@/components/catalog/CategoryFilterBar";
import { ProductGrid } from "@/components/catalog/ProductGrid";
import { AddProductDialog } from "@/components/catalog/AddProductDialog";
import { CopyProductsDialog } from "@/components/project/CopyProductsDialog";
import { useChat } from "@/components/chat/ChatContext";
import { useProject } from "@/components/project/ProjectContext";
import { useCachedList } from "@/components/project/CatalogCacheContext";
import { useProjectPresentation } from "@/components/project/ProjectPresentationContext";

export function CatalogueView() {
  const { projectId } = useProject();
  const { catalogVersion, openProduct } = useChat();
  const {
    selectedItems,
    toggleSelection,
    addSelections,
    removeSelections,
    clearSelection,
    setSelectionModeActive,
    setSelectionMessage,
  } = useProjectPresentation();
  const [category, setCategory] = useState<string | null>(null);
  const [brand, setBrand] = useState("");
  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");
  const [showAdd, setShowAdd] = useState(false);
  const [selecting, setSelecting] = useState(false);
  const [showCopy, setShowCopy] = useState(false);
  const selectedIds = useMemo(
    () => new Set(selectedItems.filter((item) => item.type === "product").map((item) => item.id)),
    [selectedItems],
  );

  useEffect(() => {
    const handle = setTimeout(() => setQDebounced(q), 250);
    return () => clearTimeout(handle);
  }, [q]);

  const { data: categories } = useCachedList(
    `categories:${projectId}`,
    () => fetchCategories(projectId).then((r) => r.categories),
    catalogVersion
  );
  const { data: brands } = useCachedList(
    `brands:${projectId}`,
    () => fetchBrands(projectId).then((r) => r.brands),
    catalogVersion
  );
  const { data: products, loading } = useCachedList(
    `products:${projectId}:${qDebounced}:${category ?? ""}:${brand}`,
    () => fetchProducts(projectId, { q: qDebounced || undefined, category: category || undefined, brand: brand || undefined }).then((r) => r.products),
    catalogVersion
  );

  const toggleSelected = (id: string) => {
    toggleSelection({ type: "product", id });
  };
  const selectionActive = selecting || selectedIds.size > 0;

  const toggleVisible = useCallback(() => {
    const visibleIds = (products ?? []).map((product) => product.id);
    const allVisible = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
    if (allVisible) removeSelections("product", visibleIds);
    else addSelections(visibleIds.map((id) => ({ type: "product" as const, id })));
  }, [products, selectedIds, removeSelections, addSelections]);

  useEffect(() => () => setSelectionModeActive(false), [setSelectionModeActive]);

  return (
    <div className="flex min-h-full flex-col">
      <div className="flex flex-wrap items-center gap-2 px-6 pt-6">
        <div className="flex min-w-0 items-center gap-3">
          <div>
            <h1 className="font-semibold text-2xl text-foreground">Catalogue</h1>
            <p className="text-sm text-muted">{(products ?? []).length} pieces</p>
          </div>
          <button
            onClick={() => setShowAdd(true)}
            className="rounded-md bg-accent px-4 py-1.5 text-xs font-medium text-accent-foreground transition-colors hover:bg-accent-hover"
          >
            Add product
          </button>
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center gap-2">
          <input
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Search products…"
            className="w-full rounded-md border border-border bg-surface px-4 py-1.5 text-sm text-foreground outline-none transition-colors placeholder:text-muted focus:border-accent sm:w-48"
          />
          <select
            value={brand}
            onChange={(e) => setBrand(e.target.value)}
            className="w-full rounded-md border border-border bg-surface px-4 py-1.5 text-sm text-foreground outline-none transition-colors focus:border-accent sm:w-auto"
          >
            <option value="">All brands</option>
            {(brands ?? [])
              .filter((b) => b.product_count > 0)
              .map((b) => (
                <option key={b.id} value={b.slug}>
                  {b.name} ({b.product_count})
                </option>
              ))}
          </select>
          {selectionActive && (
            <>
              <button
                type="button"
                onClick={toggleVisible}
                className="rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:text-foreground"
              >
                Select visible
              </button>
              {selectedIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => setShowCopy(true)}
                  className="rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:text-foreground"
                >
                  Copy to project
                </button>
              )}
            </>
          )}
          <button
            onClick={() => {
              if (selectionActive) {
                clearSelection();
                setSelecting(false);
                setSelectionModeActive(false);
              } else {
                setSelecting(true);
                setSelectionModeActive(true);
              }
            }}
            className={`rounded-full border px-4 py-1.5 text-xs transition-colors ${
              selectionActive ? "border-accent text-accent" : "border-border text-muted hover:text-foreground"
            }`}
          >
            {selectionActive ? "Cancel selection" : "Select products"}
          </button>
        </div>

      </div>
      <CategoryFilterBar categories={categories ?? []} active={category} onSelect={setCategory} />

      <ProductGrid
        products={products ?? []}
        loading={loading && !products}
        onOpen={openProduct}
        selecting={selectionActive}
        selectedIds={selectedIds}
        onToggleSelected={toggleSelected}
      />

      {showAdd && <AddProductDialog onClose={() => setShowAdd(false)} />}
      {showCopy && (
        <CopyProductsDialog
          productIds={[...selectedIds]}
          sourceProjectId={projectId}
          onClose={() => setShowCopy(false)}
          onCopied={(result) => {
            removeSelections("product", selectedIds);
            setSelectionMessage(`Copied ${result.added} product(s); ${result.duplicates} duplicate(s) skipped.`);
          }}
        />
      )}
    </div>
  );
}
