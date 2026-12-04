"use client";

import { useEffect, useState } from "react";
import { fetchCategories } from "@/lib/client/api";
import { CATEGORY_SLUGS } from "@/lib/productCategoryOptions";
import { useProject } from "@/components/project/ProjectContext";

const label = (slug: string) => slug.replace(/-/g, " ").replace(/\b[a-z]/g, (letter) => letter.toUpperCase());

/** Built-in categories plus any the project's imports have added. */
export function CategorySelect({
  value,
  onChange,
  disabled,
  placeholder = "Choose category",
}: {
  value: string;
  onChange: (slug: string) => void;
  disabled?: boolean;
  placeholder?: string;
}) {
  const { projectId } = useProject();
  const [extra, setExtra] = useState<{ slug: string; name: string }[]>([]);

  useEffect(() => {
    fetchCategories(projectId).then((r) => setExtra(r.categories)).catch(() => {});
  }, [projectId]);

  const options = new Map<string, string>(CATEGORY_SLUGS.map((slug) => [slug, label(slug)]));
  for (const category of extra) options.set(category.slug, category.name);

  return (
    <select
      aria-label="Category"
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      className="max-w-full rounded-lg border border-border bg-surface px-2 py-1.5 text-xs text-foreground outline-none focus:border-accent disabled:opacity-50"
    >
      <option value="" disabled>{placeholder}</option>
      {[...options].map(([slug, name]) => (
        <option key={slug} value={slug}>{name}</option>
      ))}
    </select>
  );
}
