"use client";

import { useEffect, useMemo, useState } from "react";
import { fetchInspirations } from "@/lib/client/api";
import type { Inspiration } from "@/lib/types";
import { SmartImage } from "@/components/common/SmartImage";
import { useChat } from "@/components/chat/ChatContext";
import { useProject } from "@/components/project/ProjectContext";
import { useCachedList } from "@/components/project/CatalogCacheContext";
import { useProjectPresentation } from "@/components/project/ProjectPresentationContext";

const KIND_LABEL: Record<string, string> = {
  artisan: "Artisan",
  "artisan-directory": "Artisan directory",
  gallery: "Gallery",
  collection: "Collection",
  brand: "Brand",
  reference: "Reference",
};

function kindFor(item: Inspiration): string {
  for (const tag of item.tags) {
    if (KIND_LABEL[tag]) return KIND_LABEL[tag];
  }
  return "Directory entry";
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

const missingFallback = (
  <div className="flex h-full w-full items-center justify-center text-muted">
    <span className="text-xl">-</span>
  </div>
);

export function ManufacturerDirectory() {
  const { projectId } = useProject();
  const { catalogVersion } = useChat();
  const { selectedItems, toggleSelection, addSelections, removeSelections, clearSelection, setSelectionModeActive } = useProjectPresentation();
  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");
  const [selecting, setSelecting] = useState(false);
  const selectedIds = useMemo(
    () => new Set(selectedItems.filter((item) => item.type === "inspiration").map((item) => item.id)),
    [selectedItems],
  );
  const selectionActive = selecting || selectedIds.size > 0;

  useEffect(() => {
    const handle = setTimeout(() => setQDebounced(q), 250);
    return () => clearTimeout(handle);
  }, [q]);

  const { data: items, loading } = useCachedList(
    `manufacturers:${projectId}:${qDebounced}`,
    () =>
      fetchInspirations(projectId, { q: qDebounced || undefined, platform: "manufacturer", limit: 120 }).then(
        (r) => r.inspirations
      ),
    catalogVersion
  );
  const list = items ?? [];
  const toggleVisible = () => {
    const visibleIds = list.map((item) => item.id);
    const allVisible = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
    if (allVisible) removeSelections("inspiration", visibleIds);
    else addSelections(visibleIds.map((id) => ({ type: "inspiration" as const, id })));
  };

  useEffect(() => () => setSelectionModeActive(false), [setSelectionModeActive]);

  return (
    <div className="px-6 py-6">
      <header className="mb-5 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-semibold text-2xl text-foreground">Manufacturers &amp; Artisans</h1>
          <p className="text-sm text-muted">{list.length} directory entries</p>
        </div>
        <div className="flex flex-wrap items-center justify-end gap-2">
          {selectionActive && (
            <button type="button" onClick={toggleVisible} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:text-foreground">
              Select visible
            </button>
          )}
          <button type="button" onClick={() => {
            if (selectionActive) {
              clearSelection();
              setSelecting(false);
              setSelectionModeActive(false);
            } else {
              setSelecting(true);
              setSelectionModeActive(true);
            }
          }} className="rounded-md border border-border px-3 py-1.5 text-xs text-muted hover:text-foreground">
            {selectionActive ? "Cancel selection" : "Select"}
          </button>
          <input value={q} onChange={(event) => setQ(event.target.value)} placeholder="Search manufacturers…" className="w-56 rounded-md border border-border bg-surface px-4 py-1.5 text-sm text-foreground outline-none transition-colors placeholder:text-muted focus:border-accent" />
        </div>
      </header>

      {loading && !items ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 6 }).map((_, index) => <div key={index} className="h-28 animate-pulse rounded-lg bg-surface" />)}
        </div>
      ) : list.length === 0 ? (
        <p className="py-16 text-center text-sm text-muted">No manufacturers, artisans, or galleries saved yet - bulk-import a directory or profile link in chat and it will appear here.</p>
      ) : (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {list.map((item) => (
            <article key={item.id} className={`relative rounded-lg border bg-surface p-4 transition-colors ${selectedIds.has(item.id) ? "border-accent" : "border-border hover:border-accent/40"}`}>
              <a href={item.source_url} target="_blank" rel="noopener noreferrer" className="flex gap-3 pr-8">
                <div className="relative h-16 w-16 shrink-0 overflow-hidden rounded-lg bg-background">
                  <SmartImage src={item.image_status === "stored" ? item.image_public_url : item.image_original_url} alt={item.title ?? "Manufacturer"} className="object-cover" fallback={missingFallback} />
                </div>
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <div className="flex items-start justify-between gap-2">
                    <p className="line-clamp-1 font-semibold text-[15px] text-foreground">{item.title ?? hostOf(item.source_url)}</p>
                    <span className="shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] text-muted">{kindFor(item)}</span>
                  </div>
                  {item.caption && <p className="truncate text-xs text-muted">{item.caption}</p>}
                  {item.description && <p className="line-clamp-2 text-xs text-muted">{item.description}</p>}
                  <p className="mt-0.5 truncate text-[11px] text-muted/70">{hostOf(item.source_url)} ↗</p>
                </div>
              </a>
              {selectionActive && (
                <label className="absolute right-3 top-3 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-border bg-surface shadow">
                  <input type="checkbox" checked={selectedIds.has(item.id)} onChange={() => toggleSelection({ type: "inspiration", id: item.id })} aria-label={`Select ${item.title ?? "manufacturer"}`} className="h-4 w-4 accent-[var(--accent)]" />
                </label>
              )}
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
