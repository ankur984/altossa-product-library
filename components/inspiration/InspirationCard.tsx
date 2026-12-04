"use client";

import type { Inspiration } from "@/lib/types";
import { SmartImage } from "@/components/common/SmartImage";
import { SitePreview } from "@/components/common/SitePreview";
import { prefersOwnImage } from "@/lib/sitePreview";

const PLATFORM_LABEL: Record<string, string> = {
  pinterest: "Pinterest",
  instagram: "Instagram",
  manufacturer: "Manufacturer",
  brand: "Brand",
  other: "Other",
};

const missingFallback = (
  <div className="flex h-full w-full flex-col items-center justify-center gap-1 text-muted">
    <span className="text-2xl">-</span>
    <span className="text-[11px]">No preview</span>
  </div>
);

export function InspirationCard({
  item,
  onOpen,
  selecting = false,
  selected = false,
  onToggleSelected,
}: {
  item: Inspiration;
  onOpen: (i: Inspiration) => void;
  selecting?: boolean;
  selected?: boolean;
  onToggleSelected?: (id: string) => void;
}) {
  const img = item.image_status === "stored" ? item.image_public_url : item.image_original_url;

  return (
    <div className="group relative min-w-0">
      <button
        onClick={() => onOpen(item)}
        className={`flex w-full min-w-0 flex-col overflow-hidden rounded-lg border bg-surface text-left transition-all ${
          selected ? "border-accent" : "border-border hover:border-accent/40"
        }`}
      >
        <div className="relative w-full overflow-hidden bg-background">
          {prefersOwnImage(item.source_url) ? (
            <div className="relative aspect-[16/10] w-full">
              <SmartImage
                src={img}
                alt={item.title ?? "Inspiration"}
                className="object-contain p-2"
                fallback={missingFallback}
              />
            </div>
          ) : (
            <SitePreview url={item.source_url} fallbackSrc={img} alt={item.title ?? "Inspiration"} />
          )}
          <span className="absolute left-2 top-2 rounded-full border border-border bg-surface/90 px-2 py-0.5 text-[10px] text-muted">
            {PLATFORM_LABEL[item.platform] ?? item.platform}
          </span>
          {item.is_owner === false && (
            <span className="absolute right-2 top-2 rounded-full border border-border bg-surface/90 px-2 py-0.5 text-[10px] text-muted">
              Shared
            </span>
          )}
        </div>
        <div className="flex flex-1 flex-col gap-1 border-t border-border p-3.5">
          <p className="line-clamp-2 font-semibold text-[15px] leading-snug text-foreground">
            {item.title ?? "Untitled inspiration"}
          </p>
          {item.tags.length > 0 && (
            <p className="truncate text-xs text-muted">{item.tags.slice(0, 3).join(" · ")}</p>
          )}
        </div>
      </button>
      {selecting && onToggleSelected && (
        <label className="absolute right-3 top-3 z-10 flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-border bg-surface/95 shadow">
          <input
            type="checkbox"
            checked={selected}
            onChange={() => onToggleSelected(item.id)}
            aria-label={`Select ${item.title ?? "inspiration"}`}
            className="h-4 w-4 accent-[var(--accent)]"
          />
        </label>
      )}
    </div>
  );
}
