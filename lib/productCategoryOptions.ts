export const CATEGORY_SLUGS = [
  "sofas",
  "armchairs",
  "lounge-chairs",
  "dining-chairs",
  "desks",
  "tables",
  "dining-tables",
  "consoles",
  "coffee-tables",
  "side-tables",
  "beds",
  "lighting",
  "accessories",
  "rugs",
  "storage",
  "outdoor",
  "other",
] as const;

export type CategorySlug = (typeof CATEGORY_SLUGS)[number];
