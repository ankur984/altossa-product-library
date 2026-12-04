"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useState } from "react";
import { fetchBrand } from "@/lib/client/api";
import { ProductGrid } from "@/components/catalog/ProductGrid";
import { BrandActions } from "@/components/catalog/BrandActions";
import { listingCommand } from "@/lib/listingRequest";
import { CopyProductsDialog } from "@/components/project/CopyProductsDialog";
import { useChat } from "@/components/chat/ChatContext";
import { useProject } from "@/components/project/ProjectContext";
import { useCachedList } from "@/components/project/CatalogCacheContext";
import { useProjectPresentation } from "@/components/project/ProjectPresentationContext";

export function BrandDetailView({ brandId }: { brandId: string }) {
  const { projectId } = useProject();
  const router = useRouter();
  const { catalogVersion, openProduct, sendMessage, sending } = useChat();
  const {
    selectedItems,
    toggleSelection,
    addSelections,
    removeSelections,
    clearSelection,
    setSelectionModeActive,
    setSelectionMessage,
  } = useProjectPresentation();
  const [selecting, setSelecting] = useState(false);
  const [showCopy, setShowCopy] = useState(false);
  const selectedIds = useMemo(
    () => new Set(selectedItems.filter((item) => item.type === "product").map((item) => item.id)),
    [selectedItems],
  );
  const { data, loading } = useCachedList(
    `brandDetail:${projectId}:${brandId}`,
    () => fetchBrand(projectId, brandId),
    catalogVersion,
  );
  const brand = data?.brand ?? null;
  const products = data?.products ?? [];
  const selectionActive = selecting || selectedIds.size > 0;
  const toggleVisible = () => {
    const visibleIds = products.map((product) => product.id);
    const allVisible = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
    if (allVisible) removeSelections("product", visibleIds);
    else addSelections(visibleIds.map((id) => ({ type: "product" as const, id })));
  };

  useEffect(() => () => setSelectionModeActive(false), [setSelectionModeActive]);

  if (loading) return <div className="p-6 text-sm text-muted">Loading…</div>;
  if (!brand) return <div className="p-6 text-sm text-muted">Brand not found.</div>;

  const isOwner = brand.project_id === projectId;

  return (
    <div>
      <div className="px-6 pt-6">
        <Link href={`/p/${projectId}/brands`} className="text-xs text-muted hover:text-foreground">
          ← All brands
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <h1 className="font-semibold text-2xl text-foreground">{brand.name}</h1>
          {!isOwner && (
            <span className="rounded-full border border-border px-2 py-0.5 text-[10px] text-muted">
              Shared from another project
            </span>
          )}
          <div className="ml-auto flex flex-wrap items-center gap-2">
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
              className="rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:text-foreground"
            >
              {selectionActive ? "Cancel selection" : "Select products"}
            </button>
          </div>
        </div>
        {brand.description && <p className="mt-1 max-w-xl text-sm text-muted">{brand.description}</p>}
        {brand.website_url && (
          <a
            href={brand.website_url}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-1 inline-block max-w-full break-all text-sm text-accent underline decoration-dotted underline-offset-2 hover:decoration-solid"
          >
            {brand.website_url}
          </a>
        )}
        <div className="mt-3 flex flex-wrap items-start gap-2">
          {brand.website_url && (
            <button
              type="button"
              disabled={sending}
              onClick={() => sendMessage(listingCommand(brand.website_url!, { brand: brand.name }))}
              className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-foreground disabled:opacity-50"
              title="Read the products linked from this page and review them in the chat"
            >
              Find products on this page
            </button>
          )}
          <BrandActions key={brand.id} brand={brand} owned={isOwner} productCount={products.length} onDeleted={() => router.push(`/p/${projectId}/brands`)} />
        </div>
      </div>
      <ProductGrid
        products={products}
        loading={false}
        onOpen={openProduct}
        selecting={selectionActive}
        selectedIds={selectedIds}
        onToggleSelected={(id) => toggleSelection({ type: "product", id })}
      />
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
