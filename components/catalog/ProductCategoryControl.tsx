"use client";

import { useState } from "react";
import { changeProductCategory } from "@/lib/client/api";
import { useChat } from "@/components/chat/ChatContext";
import { useProject } from "@/components/project/ProjectContext";
import { CategorySelect } from "@/components/catalog/CategorySelect";

/** Applies the picked category to the given products straight away. */
export function ProductCategoryControl({
  productIds,
  current = "",
  placeholder,
}: {
  productIds: string[];
  current?: string;
  placeholder?: string;
}) {
  const { projectId } = useProject();
  const { bumpCatalog } = useChat();
  const [value, setValue] = useState(current);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string | null>(null);

  const apply = async (slug: string) => {
    setBusy(true);
    setStatus(null);
    try {
      const { updated, skipped } = await changeProductCategory(projectId, productIds, slug);
      setValue(current ? slug : "");
      setStatus(skipped ? `${updated} changed, ${skipped} belong to another project.` : `${updated} changed.`);
      bumpCatalog();
    } catch (error) {
      setStatus((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="flex flex-wrap items-center gap-2">
      <CategorySelect value={value} onChange={apply} disabled={busy || productIds.length === 0} placeholder={placeholder} />
      {status && <span role="status" className="text-xs text-muted">{status}</span>}
    </span>
  );
}
