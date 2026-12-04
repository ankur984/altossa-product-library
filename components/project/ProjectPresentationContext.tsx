"use client";

import { steadyFetch } from "@/lib/client/steadyFetch";
import { createContext, useCallback, useContext, useMemo, useState } from "react";

export type PresentationItemType = "product" | "catalogue_product" | "inspiration";

export interface PresentationSelectionRef {
  type: PresentationItemType;
  id: string;
}

interface ProjectPresentationContextValue {
  selectedItems: PresentationSelectionRef[];
  isSelected: (type: PresentationItemType, id: string) => boolean;
  toggleSelection: (item: PresentationSelectionRef) => void;
  addSelections: (items: PresentationSelectionRef[]) => void;
  removeSelections: (type: PresentationItemType, ids: Iterable<string>) => void;
  clearSelection: () => void;
  selectionModeActive: boolean;
  setSelectionModeActive: (active: boolean) => void;
  addSelectedToPresentation: () => Promise<{ added: number; duplicates: number }>;
  addingToPresentation: boolean;
  selectionMessage: string | null;
  setSelectionMessage: (message: string | null) => void;
}

const ProjectPresentationContext = createContext<ProjectPresentationContextValue | null>(null);

function selectionKey(item: PresentationSelectionRef): string {
  return `${item.type}:${item.id}`;
}

export function ProjectPresentationProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: React.ReactNode;
}) {
  const [selectedByKey, setSelectedByKey] = useState<Map<string, PresentationSelectionRef>>(new Map());
  const [addingToPresentation, setAddingToPresentation] = useState(false);
  const [selectionMessage, setSelectionMessage] = useState<string | null>(null);
  const [selectionModeActive, setSelectionModeActive] = useState(false);
  const selectedItems = useMemo(() => [...selectedByKey.values()], [selectedByKey]);

  const isSelected = useCallback(
    (type: PresentationItemType, id: string) => selectedByKey.has(selectionKey({ type, id })),
    [selectedByKey],
  );
  const toggleSelection = useCallback((item: PresentationSelectionRef) => {
    const key = selectionKey(item);
    setSelectedByKey((previous) => {
      const next = new Map(previous);
      if (next.has(key)) next.delete(key);
      else next.set(key, item);
      return next;
    });
    setSelectionMessage(null);
  }, []);
  const addSelections = useCallback((items: PresentationSelectionRef[]) => {
    setSelectedByKey((previous) => {
      const next = new Map(previous);
      for (const item of items) next.set(selectionKey(item), item);
      return next;
    });
    setSelectionMessage(null);
  }, []);
  const removeSelections = useCallback((type: PresentationItemType, ids: Iterable<string>) => {
    const keys = new Set([...ids].map((id) => selectionKey({ type, id })));
    setSelectedByKey((previous) => {
      const next = new Map(previous);
      for (const key of keys) next.delete(key);
      return next;
    });
  }, []);
  const clearSelection = useCallback(() => {
    setSelectedByKey(new Map());
    setSelectionMessage(null);
  }, []);
  const addSelectedToPresentation = useCallback(async () => {
    if (selectedItems.length === 0 || addingToPresentation) return { added: 0, duplicates: 0 };
    const itemsToAdd = [...selectedItems];
    setAddingToPresentation(true);
    setSelectionMessage(null);
    try {
      let added = 0;
      let duplicates = 0;
      for (let offset = 0; offset < itemsToAdd.length; offset += 100) {
        const response = await steadyFetch(`/api/projects/${projectId}/presentation`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: itemsToAdd.slice(offset, offset + 100) }),
        });
        const data = await response.json().catch(() => null);
        if (!response.ok) throw new Error(typeof data?.error === "string" ? data.error : "Could not add items to the presentation.");
        added += Number(data.added) || 0;
        duplicates += Number(data.duplicates) || 0;
      }
      setSelectedByKey((previous) => {
        const next = new Map(previous);
        for (const item of itemsToAdd) next.delete(selectionKey(item));
        return next;
      });
      setSelectionMessage(`Added ${added} item${added === 1 ? "" : "s"} to the presentation${duplicates ? `; ${duplicates} duplicate${duplicates === 1 ? "" : "s"} skipped` : ""}.`);
      return { added, duplicates };
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not add items to the presentation.";
      setSelectionMessage(message);
      return { added: 0, duplicates: 0 };
    } finally {
      setAddingToPresentation(false);
    }
  }, [addingToPresentation, projectId, selectedItems]);

  const value = useMemo(() => ({
    selectedItems,
    isSelected,
    toggleSelection,
    addSelections,
    removeSelections,
    clearSelection,
    selectionModeActive,
    setSelectionModeActive,
    addSelectedToPresentation,
    addingToPresentation,
    selectionMessage,
    setSelectionMessage,
  }), [
    selectedItems,
    isSelected,
    toggleSelection,
    addSelections,
    removeSelections,
    clearSelection,
    selectionModeActive,
    setSelectionModeActive,
    addSelectedToPresentation,
    addingToPresentation,
    selectionMessage,
    setSelectionMessage,
  ]);

  return <ProjectPresentationContext.Provider value={value}>{children}</ProjectPresentationContext.Provider>;
}

export function useProjectPresentation() {
  const context = useContext(ProjectPresentationContext);
  if (!context) throw new Error("useProjectPresentation must be used within ProjectPresentationProvider");
  return context;
}
