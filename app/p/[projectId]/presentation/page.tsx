"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { steadyFetch } from "@/lib/client/steadyFetch";
import { useProject } from "@/components/project/ProjectContext";
import { useProjectPresentation } from "@/components/project/ProjectPresentationContext";
import { SmartImage } from "@/components/common/SmartImage";

interface PresentationItem {
  id: string;
  item_type: "product" | "catalogue_product" | "inspiration";
  name: string;
  brand_name: string | null;
  category_name: string | null;
  source_url: string | null;
  image_url: string | null;
  details: Record<string, unknown>;
  notes: string | null;
  section_order: number;
  sort_order: number;
}

interface PresentationGroup {
  key: string;
  title: string;
  category: string;
  sectionOrder: number;
  items: PresentationItem[];
}

function groupItems(items: PresentationItem[]): PresentationGroup[] {
  const groups = new Map<string, PresentationGroup>();
  for (const item of items) {
    const title = item.brand_name?.trim() || "Unbranded";
    const category = item.category_name?.trim() || "Uncategorised";
    const key = `${title.toLocaleLowerCase()}::${category.toLocaleLowerCase()}`;
    const group = groups.get(key) ?? {
      key,
      title,
      category,
      sectionOrder: item.section_order,
      items: [],
    };
    group.sectionOrder = Math.min(group.sectionOrder, item.section_order);
    group.items.push(item);
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => ({ ...group, items: group.items.sort((a, b) => a.sort_order - b.sort_order) }))
    .sort((a, b) => a.sectionOrder - b.sectionOrder || a.title.localeCompare(b.title) || a.category.localeCompare(b.category));
}

export default function PresentationPage() {
  const { projectId } = useProject();
  const { selectedItems } = useProjectPresentation();
  const [items, setItems] = useState<PresentationItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [savingNoteIds, setSavingNoteIds] = useState<Set<string>>(new Set());
  const [savedNotes, setSavedNotes] = useState<Record<string, string>>({});
  const [confirmClearAll, setConfirmClearAll] = useState(false);
  const [clearingAll, setClearingAll] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const apiUrl = `/api/projects/${projectId}/presentation`;

  const setLoadedItems = useCallback((loadedItems: PresentationItem[]) => {
    setItems(loadedItems);
    setSavedNotes(Object.fromEntries(loadedItems.map((item) => [item.id, item.notes ?? ""])));
  }, []);

  const loadItems = useCallback(async (signal?: AbortSignal) => {
    const response = await fetch(apiUrl, { signal });
    const data = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(data?.items)) {
      throw new Error(typeof data?.error === "string" ? data.error : "Could not load this presentation.");
    }
    return data.items as PresentationItem[];
  }, [apiUrl]);

  useEffect(() => {
    const controller = new AbortController();
    loadItems(controller.signal)
      .then((loadedItems) => {
        if (controller.signal.aborted) return;
        setError("");
        setLoadedItems(loadedItems);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : "Could not load this presentation.");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [loadItems, setLoadedItems]);

  const groups = useMemo(() => groupItems(items), [items]);

  const pendingOrder = useRef<PresentationItem[] | null>(null);
  const orderInFlight = useRef(false);

  // The list moves at once; saving follows, and only the latest order is sent.
  const saveOrder = async (nextItems: PresentationItem[], successMessage: string) => {
    setItems(nextItems);
    setError("");
    setNotice("");
    pendingOrder.current = nextItems;
    if (orderInFlight.current) return;
    orderInFlight.current = true;
    setSaving(true);
    try {
      while (pendingOrder.current) {
        const order: PresentationItem[] = pendingOrder.current;
        pendingOrder.current = null;
        const response = await steadyFetch(apiUrl, {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items: order.map((item) => ({ id: item.id, section_order: item.section_order, sort_order: item.sort_order })),
          }),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not save presentation order.");
      }
      setNotice(successMessage);
    } catch (cause) {
      pendingOrder.current = null;
      setError(cause instanceof Error ? cause.message : "Could not save presentation order.");
      await loadItems().then(setItems).catch(() => {});
    } finally {
      orderInFlight.current = false;
      setSaving(false);
    }
  };

  const moveItem = (group: PresentationGroup, index: number, direction: -1 | 1) => {
    const target = index + direction;
    if (target < 0 || target >= group.items.length) return;
    const reordered = [...group.items];
    [reordered[index], reordered[target]] = [reordered[target], reordered[index]];
    const updatedGroup = reordered.map((item, sort_order) => ({ ...item, sort_order }));
    const next = items.map((item) => updatedGroup.find((entry) => entry.id === item.id) ?? item);
    void saveOrder(next, "Product order saved.");
  };

  const moveGroup = (groupIndex: number, direction: -1 | 1) => {
    const target = groupIndex + direction;
    if (target < 0 || target >= groups.length) return;
    const reordered = [...groups];
    [reordered[groupIndex], reordered[target]] = [reordered[target], reordered[groupIndex]];
    const orderByKey = new Map(reordered.map((group, section_order) => [group.key, section_order]));
    const next = items.map((item) => {
      const key = `${(item.brand_name?.trim() || "Unbranded").toLocaleLowerCase()}::${(item.category_name?.trim() || "Uncategorised").toLocaleLowerCase()}`;
      const section_order = orderByKey.get(key) ?? item.section_order;
      return { ...item, section_order };
    });
    void saveOrder(next, "Presentation section order saved.");
  };

  const removeItem = async (itemId: string) => {
    setError("");
    setNotice("");
    try {
      const response = await fetch(apiUrl, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not remove this item.");
      setItems((previous) => previous.filter((item) => item.id !== itemId));
      setSavedNotes((previous) => {
        const next = { ...previous };
        delete next[itemId];
        return next;
      });
      setNotice("Item removed from the presentation.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not remove this item.");
    }
  };

  const saveNote = async (itemId: string) => {
    const item = items.find((entry) => entry.id === itemId);
    if (!item || savingNoteIds.has(itemId)) return;
    const notes = (item.notes ?? "").trim();
    setSavingNoteIds((previous) => new Set(previous).add(itemId));
    setError("");
    setNotice("");
    try {
      const response = await fetch(apiUrl, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ itemId, notes }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not save this note.");
      setItems((previous) => previous.map((entry) => entry.id === itemId ? { ...entry, notes } : entry));
      setSavedNotes((previous) => ({ ...previous, [itemId]: notes }));
      setNotice("Product note saved.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save this note.");
    } finally {
      setSavingNoteIds((previous) => {
        const next = new Set(previous);
        next.delete(itemId);
        return next;
      });
    }
  };

  const clearAllItems = async () => {
    if (items.length === 0 || clearingAll) return;
    const previousItems = items;
    const previousSavedNotes = savedNotes;
    setItems([]);
    setSavedNotes({});
    setConfirmClearAll(false);
    setClearingAll(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(apiUrl, {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clearAll: true }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not clear this presentation.");
      setNotice("All items removed from this presentation.");
    } catch (cause) {
      setItems(previousItems);
      setSavedNotes(previousSavedNotes);
      setError(cause instanceof Error ? cause.message : "Could not clear this presentation.");
    } finally {
      setClearingAll(false);
    }
  };

  const downloadPresentation = async () => {
    if (items.length === 0 || downloading) return;
    setDownloading(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(`${apiUrl}/download`, { method: "POST" });
      if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(typeof data?.error === "string" ? data.error : "Could not generate the presentation.");
      }
      const href = URL.createObjectURL(await response.blob());
      const link = document.createElement("a");
      link.href = href;
      link.download = `altossa-presentation-${new Date().toISOString().slice(0, 10)}.pptx`;
      link.click();
      URL.revokeObjectURL(href);
      const missing = Number(response.headers.get("X-Missing-Images") ?? "0");
      setNotice(missing > 0
        ? `Presentation downloaded; ${missing} item${missing === 1 ? " has" : "s have"} no accessible image.`
        : "Presentation downloaded.");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not generate the presentation.");
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="mx-auto max-w-6xl px-6 py-6">
      <header className="mb-6 flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="font-semibold text-2xl text-foreground">PPT / Presentation</h1>
          <p className="mt-1 text-sm text-muted">
            {items.length} saved item{items.length === 1 ? "" : "s"} · {groups.length} section{groups.length === 1 ? "" : "s"}
            {selectedItems.length > 0 && ` · ${selectedItems.length} waiting to add`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {items.length > 0 && (
            <button
              type="button"
              onClick={() => setConfirmClearAll(true)}
              disabled={clearingAll || downloading || saving || savingNoteIds.size > 0}
              className="rounded-md border border-danger/40 px-4 py-2 text-sm font-medium text-danger hover:bg-danger/5 disabled:opacity-50"
            >
              Clear all
            </button>
          )}
          <button
            type="button"
            onClick={downloadPresentation}
            disabled={items.length === 0 || downloading || saving || clearingAll}
            className="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-foreground hover:bg-accent-hover disabled:opacity-50"
          >
            {downloading ? "Generating…" : "Download PPT"}
          </button>
        </div>
      </header>

      {error && <p className="mb-4 rounded-lg border border-danger/30 bg-danger/5 px-3 py-2 text-sm text-danger" role="alert">{error}</p>}
      {notice && <p className="mb-4 text-sm text-muted" role="status">{notice}</p>}
      {saving && <p className="mb-4 text-xs text-muted" aria-live="polite">Saving presentation order…</p>}

      {loading ? (
        <div className="py-16 text-center text-sm text-muted">Loading presentation…</div>
      ) : items.length === 0 ? (
        <div className="rounded-lg border border-dashed border-border px-6 py-16 text-center">
          <p className="font-semibold text-lg text-foreground">Your presentation is empty</p>
          <p className="mt-2 text-sm text-muted">Select products or references in Catalogue, Brands, Inspiration, Manufacturers, or Brand Import, then add them to PPT.</p>
        </div>
      ) : (
        <div className="space-y-8">
          {groups.map((group, groupIndex) => (
            <section key={group.key} className="overflow-hidden rounded-lg border border-border bg-surface">
              <header className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-3">
                <div className="mr-auto min-w-0">
                  <p className="text-xs text-muted">{group.category}</p>
                  <h2 className="truncate font-semibold text-lg text-foreground">{group.title}</h2>
                </div>
                <span className="text-xs text-muted">{group.items.length} item{group.items.length === 1 ? "" : "s"}</span>
                <button type="button" onClick={() => moveGroup(groupIndex, -1)} disabled={groupIndex === 0} aria-label={`Move ${group.title} section up`} className="rounded-md border border-border px-2.5 py-1 text-xs text-muted disabled:opacity-40">↑</button>
                <button type="button" onClick={() => moveGroup(groupIndex, 1)} disabled={groupIndex === groups.length - 1} aria-label={`Move ${group.title} section down`} className="rounded-md border border-border px-2.5 py-1 text-xs text-muted disabled:opacity-40">↓</button>
              </header>
              <div className="grid gap-3 p-4 sm:grid-cols-2">
                {group.items.map((item, index) => (
                  <article key={item.id} className="flex min-w-0 gap-4 rounded-lg border border-border/70 bg-background p-3">
                    <div className="relative h-32 w-32 shrink-0 overflow-hidden rounded-lg bg-surface sm:h-40 sm:w-40">
                      <SmartImage src={item.image_url} alt={item.name} className="object-contain p-2" fallback={<div className="flex h-full w-full items-center justify-center text-xs text-muted">Image unavailable</div>} />
                    </div>
                    <div className="flex min-w-0 flex-1 flex-col">
                      <p className="line-clamp-2 font-semibold text-base text-foreground">{item.name}</p>
                      <p className="mt-1 text-xs text-muted">{item.brand_name ?? "Brand not identified"} · {item.category_name ?? "Uncategorised"}</p>
                      {item.source_url && (
                        <a href={item.source_url} target="_blank" rel="noopener noreferrer" className="mt-2 truncate text-xs text-accent underline underline-offset-2">
                          Original product link ↗
                        </a>
                      )}
                      <label htmlFor={`presentation-note-${item.id}`} className="mt-3 text-xs font-medium text-muted">
                        Product note
                      </label>
                      <textarea
                        id={`presentation-note-${item.id}`}
                        value={item.notes ?? ""}
                        maxLength={500}
                        rows={2}
                        aria-label={`Note for ${item.name}`}
                        placeholder="Add an optional note for this product…"
                        onChange={(event) => {
                          const notes = event.target.value;
                          setItems((previous) => previous.map((entry) => entry.id === item.id ? { ...entry, notes } : entry));
                        }}
                        disabled={clearingAll || savingNoteIds.has(item.id)}
                        className="mt-1 min-h-0 w-full resize-y rounded-lg border border-border bg-surface px-2.5 py-2 text-xs text-foreground placeholder:text-muted focus:border-accent focus:outline-none disabled:opacity-60"
                      />
                      <div className="mt-auto flex items-center gap-2 pt-3">
                        <button
                          type="button"
                          onClick={() => void saveNote(item.id)}
                          disabled={clearingAll || savingNoteIds.has(item.id) || (item.notes ?? "") === (savedNotes[item.id] ?? "")}
                          className="rounded-md border border-border px-3 py-1 text-xs text-foreground hover:bg-surface disabled:opacity-40"
                        >
                          {savingNoteIds.has(item.id) ? "Saving note…" : "Save note"}
                        </button>
                        <button type="button" onClick={() => moveItem(group, index, -1)} disabled={index === 0} aria-label={`Move ${item.name} up`} className="rounded-md border border-border px-2.5 py-1 text-xs text-muted disabled:opacity-40">↑</button>
                        <button type="button" onClick={() => moveItem(group, index, 1)} disabled={index === group.items.length - 1} aria-label={`Move ${item.name} down`} className="rounded-md border border-border px-2.5 py-1 text-xs text-muted disabled:opacity-40">↓</button>
                        <button type="button" onClick={() => void removeItem(item.id)} disabled={saving || savingNoteIds.has(item.id) || clearingAll} className="ml-auto rounded-md border border-danger/30 px-3 py-1 text-xs text-danger hover:bg-danger/5 disabled:opacity-40">Remove</button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}

      {confirmClearAll && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/40 p-4">
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="clear-presentation-title"
            className="w-full max-w-md rounded-lg border border-border bg-surface p-5 shadow-lg"
          >
            <h2 id="clear-presentation-title" className="font-semibold text-lg text-foreground">Clear presentation</h2>
            <p className="mt-2 text-sm text-muted">Remove all products from this presentation?</p>
            <div className="mt-5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmClearAll(false)}
                className="rounded-md border border-border px-4 py-2 text-sm text-foreground hover:bg-background"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => void clearAllItems()}
                disabled={clearingAll}
                className="rounded-md bg-danger px-4 py-2 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"
              >
                Clear all
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
