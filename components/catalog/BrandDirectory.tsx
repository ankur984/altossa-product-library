"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { fetchBrands } from "@/lib/client/api";
import { useChat } from "@/components/chat/ChatContext";
import { useProject } from "@/components/project/ProjectContext";
import { useCachedList } from "@/components/project/CatalogCacheContext";
import { BrandActions } from "@/components/catalog/BrandActions";
import { SitePreview } from "@/components/common/SitePreview";

export function BrandDirectory() {
  const { projectId } = useProject();
  const { catalogVersion } = useChat();
  const [q, setQ] = useState("");
  const [qDebounced, setQDebounced] = useState("");

  useEffect(() => {
    const handle = setTimeout(() => setQDebounced(q), 250);
    return () => clearTimeout(handle);
  }, [q]);

  const { data: brands, loading } = useCachedList(
    `brandDirectory:${projectId}:${qDebounced}`,
    () => fetchBrands(projectId, qDebounced || undefined).then((r) => r.brands),
    catalogVersion
  );
  const list = brands ?? [];

  return (
    <div className="px-6 py-6">
      <div className="mb-5 flex items-center justify-between gap-4">
        <div>
          <h1 className="font-semibold text-2xl text-foreground">Brands</h1>
          <p className="text-sm text-muted">{list.length} brands</p>
        </div>
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search brands…"
          className="w-56 rounded-md border border-border bg-surface px-4 py-1.5 text-sm text-foreground outline-none transition-colors placeholder:text-muted focus:border-accent"
        />
      </div>

      {loading && !brands ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {Array.from({ length: 8 }).map((_, i) => (
            <div key={i} className="h-64 animate-pulse rounded-lg bg-surface" />
          ))}
        </div>
      ) : list.length === 0 ? (
        <p className="py-16 text-center text-sm text-muted">
          No brands yet - add a product from a URL in chat and its brand will appear here.
        </p>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {list.map((b) => (
            <div key={b.id} className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-border bg-surface transition-colors hover:border-accent/50">
              <Link href={`/p/${projectId}/brands/${b.id}`} aria-label={`Open ${b.name}`} className="block border-b border-border">
                <SitePreview url={b.preview_url} fallbackSrc={b.cover_image} alt={b.name} />
              </Link>
              <div className="flex flex-1 flex-col gap-2 p-4">
              <Link href={`/p/${projectId}/brands/${b.id}`} className="flex flex-col gap-1">
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold text-base text-foreground">{b.name}</p>
                {b.is_owner === false && (
                  <span className="flex-shrink-0 rounded-full border border-border px-2 py-0.5 text-[10px] text-muted">
                    Shared
                  </span>
                )}
              </div>
              <p className="text-xs text-muted">
                {b.product_count} product{b.product_count === 1 ? "" : "s"}
                {b.country ? ` · ${b.country}` : ""}
              </p>
              </Link>
              <BrandActions brand={b} owned={b.is_owner !== false} productCount={b.product_count} />
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
