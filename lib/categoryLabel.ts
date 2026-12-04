const CATEGORY_DISPLAY_NAMES: Record<string, string> = {
  "walk in closets": "Walk-In Closets",
};

const NON_CATEGORY_LABEL = /^(?:(?:all|view all|all products|products?|catalog(?:ue)?s?|collections?|categories?|new arrivals|novelties|novit[aà](?:\s+(?:it|en|es|fr|de))?|news|novedades|nouveaut[eé]s)(?:[\s_-]*(?:19|20)?\d{2})?|3d configurator|configurator|designers?|home|discover|explore|shop(?: now)?|learn more|read more|see all|view more|browse all|select(?: ?your)? ?language|choose(?: ?your)? ?language|other)$/i;

export function canonicalProductCategoryLabel(value: string | null | undefined): string | null {
  const label = value?.replace(/\s+/g, " ").trim();
  if (!label || label.length > 100 || NON_CATEGORY_LABEL.test(label)) return null;
  const normalized = label.replace(/[-_]+/g, " ").toLocaleLowerCase();
  const preferred = CATEGORY_DISPLAY_NAMES[normalized];
  if (preferred) return preferred;
  return normalized.replace(/\b[a-z]/g, (letter) => letter.toLocaleUpperCase());
}
