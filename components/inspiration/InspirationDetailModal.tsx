"use client";

import { useState } from "react";
import type { Inspiration } from "@/lib/types";
import { deleteInspiration, updateInspiration } from "@/lib/client/api";
import { useProject } from "@/components/project/ProjectContext";
import { SmartImage } from "@/components/common/SmartImage";

const missingFallback = (
  <div className="flex h-full items-center justify-center text-muted">No preview available</div>
);

export function InspirationDetailModal({
  item,
  onClose,
  onChanged,
}: {
  item: Inspiration;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { projectId } = useProject();
  const [busy, setBusy] = useState(false);
  const [tagInput, setTagInput] = useState("");
  const img = item.image_status === "stored" ? item.image_public_url : item.image_original_url;

  const addTag = async () => {
    const tag = tagInput.trim();
    if (!tag || item.tags.includes(tag)) return;
    setBusy(true);
    try {
      await updateInspiration(projectId, item.id, { tags: [...item.tags, tag] });
      setTagInput("");
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const removeTag = async (tag: string) => {
    setBusy(true);
    try {
      await updateInspiration(projectId, item.id, { tags: item.tags.filter((t) => t !== tag) });
      onChanged();
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    const confirmMsg = item.is_owner === false
      ? `Remove this inspiration from this project? The original stays in its source project.`
      : "Delete this inspiration? This can't be undone.";
    if (!confirm(confirmMsg)) return;
    setBusy(true);
    try {
      await deleteInspiration(projectId, item.id);
      onChanged();
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={onClose}>
      <div
        className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-lg border border-border bg-surface-raised shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="relative h-80 w-full bg-background sm:h-96">
          <SmartImage
            src={img}
            alt={item.title ?? "Inspiration"}
            className="object-contain p-4"
            fallback={missingFallback}
          />
          <button
            onClick={onClose}
            className="absolute right-3 top-3 flex h-8 w-8 items-center justify-center rounded-full border border-border bg-surface/90 text-sm text-foreground transition-colors hover:border-accent/50"
          >
            ✕
          </button>
        </div>

        <div className="space-y-4 p-6">
          <div>
            <div className="flex items-center justify-between gap-2">
              <p className="text-xs text-muted">{item.platform}</p>
              {item.is_owner === false && (
                <span className="rounded-full border border-border px-2 py-0.5 text-[10px] text-muted">
                  Referenced from another project
                </span>
              )}
            </div>
            <h2 className="font-semibold text-2xl text-foreground">{item.title ?? "Untitled inspiration"}</h2>
          </div>

          {item.description && <p className="text-sm leading-relaxed text-foreground/90">{item.description}</p>}
          {item.caption && item.caption !== item.description && (
            <p className="text-sm italic leading-relaxed text-muted">&ldquo;{item.caption}&rdquo;</p>
          )}

          <div>
            <p className="mb-1.5 text-xs text-muted">Tags</p>
            <div className="flex flex-wrap items-center gap-2">
              {item.tags.map((tag) => (
                <span
                  key={tag}
                  className="flex items-center gap-1 rounded-md border border-border px-2.5 py-1 text-xs text-foreground"
                >
                  {tag}
                  {item.is_owner !== false && (
                    <button onClick={() => removeTag(tag)} className="text-muted hover:text-danger">
                      ✕
                    </button>
                  )}
                </span>
              ))}
              {item.is_owner !== false && (
                <input
                  value={tagInput}
                  onChange={(e) => setTagInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addTag();
                    }
                  }}
                  placeholder="Add tag…"
                  className="w-24 rounded-md border border-border bg-background px-2.5 py-1 text-xs text-foreground outline-none focus:border-accent"
                />
              )}
            </div>
          </div>

          <a
            href={item.source_url}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-block break-all text-sm text-accent underline decoration-dotted underline-offset-2 hover:decoration-solid"
          >
            View original on {item.platform} →
          </a>

          <div className="flex gap-2 pt-2">
            <button
              onClick={remove}
              disabled={busy}
              className="rounded-md border border-danger/40 px-4 py-1.5 text-xs text-danger hover:bg-danger/10"
            >
              {item.is_owner === false ? "Remove" : "Delete"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
