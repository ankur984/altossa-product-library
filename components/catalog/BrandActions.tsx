"use client";

import { useState } from "react";
import { deleteBrand, updateBrand } from "@/lib/client/api";
import { useChat } from "@/components/chat/ChatContext";
import { useProject } from "@/components/project/ProjectContext";
import type { Brand } from "@/lib/types";

const button = "rounded-md border border-border px-2.5 py-1 text-xs text-muted hover:text-foreground disabled:opacity-50";
const input = "w-full rounded-lg border border-border bg-background px-3 py-1.5 text-sm text-foreground outline-none focus:border-accent";

export function BrandActions({
  brand,
  owned,
  productCount,
  onDeleted,
}: {
  brand: Brand;
  owned: boolean;
  productCount: number;
  onDeleted?: () => void;
}) {
  const { projectId } = useProject();
  const { bumpCatalog } = useChat();
  const [mode, setMode] = useState<"idle" | "edit" | "delete">("idle");
  const [form, setForm] = useState({ name: brand.name, websiteUrl: brand.website_url ?? "", description: brand.description ?? "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (action: () => Promise<unknown>, after?: () => void) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setMode("idle");
      bumpCatalog();
      after?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-2">
      {mode === "idle" && (
        <div className="flex flex-wrap gap-1.5">
          {owned && (
            <button type="button" className={button} onClick={() => setMode("edit")}>Edit</button>
          )}
          <button type="button" className={button} onClick={() => setMode("delete")}>{owned ? "Delete" : "Remove"}</button>
        </div>
      )}
      {mode === "edit" && (
        <form
          className="max-w-xl space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => updateBrand(projectId, brand.id, { name: form.name.trim(), websiteUrl: form.websiteUrl.trim() || null, description: form.description.trim() || null }));
          }}
        >
          <input className={input} aria-label="Brand name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          <input className={input} aria-label="Website" placeholder="Website" value={form.websiteUrl} onChange={(e) => setForm({ ...form, websiteUrl: e.target.value })} />
          <textarea className={input} aria-label="Description" placeholder="Description" rows={3} value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          <div className="flex gap-1.5">
            <button type="submit" disabled={busy || !form.name.trim()} className="rounded-md bg-accent px-3 py-1 text-xs font-medium text-accent-foreground disabled:opacity-50">Save</button>
            <button type="button" className={button} onClick={() => setMode("idle")}>Cancel</button>
          </div>
        </form>
      )}
      {mode === "delete" && (
        <div className="space-y-1.5">
          <p className="text-xs text-foreground">
            {owned
              ? `Delete "${brand.name}"? ${productCount ? `Its ${productCount} product(s) stay, without a brand. ` : ""}Its Library entries are removed too. This can't be undone.`
              : `Remove "${brand.name}" from this project? The original stays in its own project.`}
          </p>
          <div className="flex gap-1.5">
            <button type="button" disabled={busy} className="rounded-md border border-danger/40 px-3 py-1 text-xs text-danger" onClick={() => run(() => deleteBrand(projectId, brand.id), onDeleted)}>
              {owned ? "Yes, delete" : "Yes, remove"}
            </button>
            <button type="button" className={button} onClick={() => setMode("idle")}>Cancel</button>
          </div>
        </div>
      )}
      {error && <p role="alert" className="text-xs text-danger">{error}</p>}
    </div>
  );
}
