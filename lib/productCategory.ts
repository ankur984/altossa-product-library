import * as cheerio from "cheerio";
import type { PageSignals } from "@/lib/pageSignals";
import { canonicalProductCategoryLabel } from "./categoryLabel.ts";
import { normalizedSegs } from "./bulk/urlClassification.ts";
import { CATEGORY_SLUGS } from "./productCategoryOptions.ts";
import type { CategorySlug } from "./productCategoryOptions.ts";
export { CATEGORY_SLUGS } from "./productCategoryOptions.ts";
export type { CategorySlug } from "./productCategoryOptions.ts";

export interface ProductCategoryHint {
  slug: string;
  name: string;
}

export type ProductCategoryHintsByProduct = Record<string, ProductCategoryHint[]>;

const CATEGORY_KEYWORDS: [CategorySlug, string[]][] = [
  ["sofas", ["sofa", "settee", "couch", "sectional", "divano", "divani", "canape", "canapes", "canapé", "canapés", "sofá", "sofás"]],
  ["armchairs", ["armchair", "accent chair", "easy chair", "poltrona", "poltrone", "poltroncina", "poltroncine"]],
  ["lounge-chairs", ["lounge chair", "recliner", "chaise longue", "chaise-longue", "sun lounger"]],
  ["dining-chairs", ["dining chair", "chair", "sedia", "sedie", "stuhl", "stühle", "silla", "sillas"]],
  ["desks", ["desk", "writing desk", "secretary desk", "workstation", "scrittoio", "scrittoi", "scrivania"]],
  ["consoles", ["console", "consolle", "entryway table", "hallway table", "entry table"]],
  ["dining-tables", ["dining table", "dinner table", "tavolo da pranzo", "tavoli da pranzo"]],
  ["coffee-tables", ["coffee table", "cocktail table", "low table", "tavolino", "tavolini"]],
  ["side-tables", ["side table", "end table", "nightstand", "bedside table", "comodino", "comodini", "accent table"]],
  ["tables", ["table", "tavolo", "tavoli"]],
  ["beds", ["bed", "daybed", "day bed", "headboard", "letto", "letti", "testiera"]],
  ["lighting", ["lamp", "light", "lighting", "chandelier", "sconce", "pendant", "lampada", "lampade", "illuminazione"]],
  ["rugs", ["rug", "carpet", "tappeto", "tappeti"]],
  ["storage", ["cabinet", "shelf", "shelving", "storage", "sideboard", "credenza", "bookcase", "madia", "madie", "armadio", "armadi", "wardrobe", "wardrobes", "libreria", "librerie", "boiserie", "casegoods", "contenitore", "contenitori"]],
  ["outdoor", ["outdoor", "patio", "garden", "esterno", "esterni"]],
  ["accessories", ["vase", "accessory", "accessories", "accessori", "complemento", "complementi", "decor", "mirror", "specchio", "specchi", "tray", "pouf", "poufs", "ottoman", "ottomans", "bedding", "bed set", "bed sets"]],
];

const CATEGORY_NAMES: Record<CategorySlug, string> = {
  sofas: "Sofas",
  armchairs: "Armchairs",
  "lounge-chairs": "Lounge Chairs",
  "dining-chairs": "Dining Chairs",
  desks: "Desks",
  tables: "Tables",
  "dining-tables": "Dining Tables",
  consoles: "Consoles",
  "coffee-tables": "Coffee Tables",
  "side-tables": "Side Tables",
  beds: "Beds",
  lighting: "Lighting",
  accessories: "Accessories",
  rugs: "Rugs",
  storage: "Storage",
  outdoor: "Outdoor",
  other: "Other",
};

const COLLECTION_CATEGORY_ALIASES: { slug: string; name: string; keywords: string[] }[] = [
  { slug: "cushions", name: "Cushions", keywords: ["cushion", "cushions"] },
  { slug: "stools", name: "Stools", keywords: ["stool", "stools"] },
  { slug: "walk-in-closets", name: "Walk-In Closets", keywords: ["walk-in closet", "walk in closet", "cabina armadio"] },
  { slug: "sideboards", name: "Sideboards", keywords: ["sideboard", "madia", "madie", "credenza", "credenze"] },
  { slug: "ottomans", name: "Ottomans", keywords: ["ottoman", "pouf"] },
  { slug: "benches", name: "Benches", keywords: ["bench", "panca", "panche"] },
  { slug: "wardrobes", name: "Wardrobes", keywords: ["wardrobe", "closet", "armadio", "armadi"] },
  { slug: "bookcases", name: "Bookcases", keywords: ["bookcase", "bookshelf", "libreria", "librerie"] },
  { slug: "wall-panels", name: "Wall Panels", keywords: ["wall panel", "boiserie"] },
  { slug: "nightstands", name: "Nightstands", keywords: ["nightstand", "bedside table", "comodino", "comodini", "gruppo notte", "gruppi notte"] },
  { slug: "bed-sets", name: "Bed Sets", keywords: ["bed set", "bed sets", "completi letto"] },
];

const KNOWN_CATEGORY_SLUGS = new Set<string>([
  ...CATEGORY_SLUGS,
  ...COLLECTION_CATEGORY_ALIASES.map(({ slug }) => slug),
]);

const FALLBACK_CATEGORY_PARENTS: Partial<Record<CategorySlug, CategorySlug>> = {
  consoles: "tables",
  rugs: "accessories",
};

const CATEGORY_KEYWORD_ENTRIES = CATEGORY_KEYWORDS
  .flatMap(([slug, keywords]) => keywords.map((keyword) => ({ slug, keyword })))
  .sort((a, b) => b.keyword.length - a.keyword.length);
const GENERIC_COLLECTION_LINK_LABELS = new Set([
  "all",
  "all products",
  "catalog",
  "catalogue",
  "catalogs",
  "catalogues",
  "categories",
  "category",
  "collection",
  "collections",
  "configurator",
  "discover",
  "home",
  "menu",
  "new",
  "new arrivals",
  "news",
  "novelties",
  "novità",
  "novidades",
  "novedades",
  "nouveautés",
  "products",
  "sale",
  "search",
  "shop",
  "store",
]);
const COMPARATIVE_CATEGORY_PATTERN = new RegExp(
  `\\b(?:like|unlike|similar\\s+to|compared\\s+(?:to|with)|reminiscent\\s+of|inspired\\s+by)\\s+(?:(?:the|a|an)\\s+)?(${CATEGORY_KEYWORD_ENTRIES.map(({ keyword }) => keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?=$|[^a-z0-9])`,
  "gi",
);

/** "Table lamp" and "floor light" are lighting: the first word only says where it stands. */
const LAMP_MODIFIERS = /\b(?:table|floor|desk|wall|ceiling|bedside)[\s-]+(?=(?:lamps?|lights?|lighting)\b)/gi;
const LAMP_SUFFIXES = /\b(lampada|lampade|lampe|lampes|l\u00e1mpara)\s+(?:da|de|di)\s+(?:tavolo|terra|table|mesa|bureau|pie)\b/gi;

function stripComparativeCategoryMentions(text: string): {
  text: string;
  referencedCategories: Set<CategorySlug>;
} {
  const referencedCategories = new Set<CategorySlug>();
  const cleanedText = text.replace(LAMP_MODIFIERS, "").replace(LAMP_SUFFIXES, "$1").replace(COMPARATIVE_CATEGORY_PATTERN, (_match, keyword: string) => {
    const category = CATEGORY_KEYWORD_ENTRIES.find((entry) => entry.keyword === keyword.toLowerCase())?.slug;
    if (category) referencedCategories.add(category);
    return " ";
  });
  return { text: cleanedText, referencedCategories };
}

const PRODUCT_PATH_MARKERS = new Set([
  "product",
  "products",
  "prodotto",
  "prodotti",
  "produit",
  "produits",
  "producto",
  "productos",
  "produkt",
  "produkte",
]);

const TABLE_WORDS = new Set(["table", "tables", "tavolo", "tavoli", "tisch", "tische", "mesa", "mesas"]);
const CHAIR_WORDS = new Set([
  "chair", "chairs", "sedia", "sedie", "stuhl", "stuhle", "stühle", "chaise", "chaises", "silla", "sillas",
]);
const LANGUAGE_SUFFIXES = new Set(["de", "en", "es", "fr", "it", "nl", "pt"]);

function isMixedTableChairProductUrl(url: string): boolean {
  try {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    const productPathIndex = segments.findIndex((segment) =>
      PRODUCT_PATH_MARKERS.has(segment.toLowerCase()),
    );
    if (productPathIndex < 0) return false;
    const categoryPath = segments[productPathIndex + 1];
    if (!categoryPath) return false;
    const words = categoryPath.toLowerCase().split(/[-_]+/).filter(Boolean);
    return words.some((word) => TABLE_WORDS.has(word)) && words.some((word) => CHAIR_WORDS.has(word));
  } catch {
    return false;
  }
}

export function guessCategorySlug(text: string | null | undefined): CategorySlug {
  if (!text) return "other";
  const lower = stripComparativeCategoryMentions(text.toLowerCase()).text;
  for (const [slug, keywords] of CATEGORY_KEYWORDS) {
    if (keywords.some((keyword) => lower.includes(keyword))) return slug;
  }
  return "other";
}

export function isBroadProductCategoryLabel(value: string | null | undefined): boolean {
  const normalized = normalizeCategoryText(value);
  if (!normalized) return false;

  const broadLabels = new Set([
    "furniture",
    "living",
    "seating",
    "tables",
    "tavoli",
    "complements",
    "outdoor",
    "assentos",
    "asientos",
    "assises",
    "arredo",
    "arredi",
    "mobili",
    "muebles",
    "moveis",
    "meubles",
    "mobilier",
    "mobiliario",
    "moebel",
    "sitzmobel",
    "sedute",
    "tische",
    "wohnzimmer",
    "sofas armchairs",
    "beds nightstands",
    "sideboards tv units",
    "sideboards tv stands",
    "beds and nightstands",
    "sideboards and tv units",
    "fixed",
    "extendible",
    "extendable",
    "kitchen sizes",
    "bistrot",
    "with armrests",
  ]);
  if (broadLabels.has(normalized)) return true;

  const matchedSlugs = new Set(
    CATEGORY_KEYWORDS.flatMap(([slug, keywords]) =>
      keywords.some((keyword) => {
        const phrase = normalizeCategoryText(keyword).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?:^|\\s)${phrase}(?:s)?(?:$|\\s)`).test(normalized);
      }) ? [slug] : [],
    ),
  );
  return matchedSlugs.size > 1;
}

export function isGenericCollectionNavigationLabel(value: string | null | undefined): boolean {
  return GENERIC_COLLECTION_LINK_LABELS.has(normalizeCategoryText(value));
}

export function categoryHintsFromEvidence(value: string | null | undefined): ProductCategoryHint[] {
  const normalized = stripComparativeCategoryMentions(normalizeCategoryText(value)).text;
  if (!normalized) return [];

  const slugs = new Set<CategorySlug>();
  for (const [slug, keywords] of CATEGORY_KEYWORDS) {
    if (keywords.some((keyword) => {
      const phrase = normalizeCategoryText(keyword).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      return new RegExp(`(?:^|\\s)${phrase}(?:s)?(?:$|\\s)`).test(normalized);
    })) {
      slugs.add(slug);
    }
  }
  return [...slugs].map((slug) => categoryHintFromSlug(slug)).filter(
    (hint): hint is ProductCategoryHint => Boolean(hint),
  );
}

export function categoryEvidenceMatches(
  category: string | null | undefined,
  evidence: string | null | undefined,
  sourceText: string | null | undefined,
): boolean {
  const hint = categoryHintFromLabel(category);
  const quote = normalizeCategoryText(evidence);
  const pageText = normalizeCategoryText(sourceText);
  if (
    !hint ||
    !quote ||
    quote.length < 6 ||
    isBroadProductCategoryLabel(evidence) ||
    !pageText.includes(quote)
  ) return false;
  return guessCategorySlug(evidence) === hint.slug;
}

function slugifyCategoryLabel(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

function titleCaseCategoryLabel(value: string): string {
  return value
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function categoryHintFromSlug(value: string): ProductCategoryHint | null {
  const slug = slugifyCategoryLabel(value);
  if (!slug) return null;
  const category = CATEGORY_SLUGS.find((candidate) => candidate === slug);
  return {
    slug,
    name: category ? CATEGORY_NAMES[category] : titleCaseCategoryLabel(slug.replace(/-/g, " ")),
  };
}

function categoryHintFromLabel(value: string | null | undefined): ProductCategoryHint | null {
  const label = canonicalProductCategoryLabel(value);
  if (!label) return null;

  const normalized = label.toLowerCase();
  const exactAlias = COLLECTION_CATEGORY_ALIASES.find(({ keywords }) =>
    keywords.some((keyword) => normalized === keyword.toLowerCase()),
  );
  if (exactAlias) return { slug: exactAlias.slug, name: exactAlias.name };

  const exactSlug = slugifyCategoryLabel(label);
  if (KNOWN_CATEGORY_SLUGS.has(exactSlug)) {
    const alias = COLLECTION_CATEGORY_ALIASES.find((category) => category.slug === exactSlug);
    return alias
      ? { slug: alias.slug, name: alias.name }
      : categoryHintFromSlug(exactSlug);
  }
  const exactKeyword = CATEGORY_KEYWORD_ENTRIES.find(({ keyword, slug }) =>
    normalized === keyword.toLowerCase() && slug !== "accessories" && slug !== "storage",
  );
  if (exactKeyword) return categoryHintFromSlug(exactKeyword.slug);

  const slug = exactSlug;
  // "Prodotti", "Produits" and similar are route words, not categories.
  if (!slug || PRODUCT_PATH_MARKERS.has(slug) || /^(?:all|products?|catalog(?:ue)?|collections?|categories?|news|home)$/.test(slug)) return null;
  return { slug, name: titleCaseCategoryLabel(label) };
}

export function categoryHintFromExplicitLabel(
  value: string | null | undefined,
  parentCategorySlug?: string,
): ProductCategoryHint | null {
  const hint = categoryHintFromLabel(value);
  if (!hint || !value) return null;

  const normalized = normalizeCategoryText(value);
  const explicitSlug = slugifyCategoryLabel(value);
  if (KNOWN_CATEGORY_SLUGS.has(explicitSlug) || KNOWN_CATEGORY_SLUGS.has(hint.slug)) return hint;

  const exactKeyword = CATEGORY_KEYWORD_ENTRIES.find(({ keyword }) => {
    const phrase = normalizeCategoryText(keyword);
    return normalized === phrase || normalized === `${phrase}s`;
  });
  if (exactKeyword) return categoryHintFromSlug(exactKeyword.slug);

  const evidenceHints = categoryHintsFromEvidence(value);
  const recognized = evidenceHints.length === 1 ||
    Boolean(parentCategorySlug && evidenceHints.some((evidence) => evidence.slug === parentCategorySlug));
  return recognized ? hint : null;
}

function lastBreadcrumbName(jsonLd: unknown[]): string | null {
  const labels: string[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    const node = value as Record<string, unknown>;
    const type = node["@type"];
    if (type === "BreadcrumbList" || (Array.isArray(type) && type.includes("BreadcrumbList"))) {
      const items = Array.isArray(node.itemListElement) ? node.itemListElement : [];
      const last = items[items.length - 1];
      if (last && typeof last === "object") {
        const item = last as Record<string, unknown>;
        const nestedItem = item.item && typeof item.item === "object"
          ? item.item as Record<string, unknown>
          : null;
        const name = typeof item.name === "string"
          ? item.name
          : typeof nestedItem?.name === "string" ? nestedItem.name : null;
        if (name) labels.push(name);
      }
    }
    Object.values(node).forEach(visit);
  };
  jsonLd.forEach(visit);
  return labels.at(-1) ?? null;
}

function productCategoryLabels(jsonLd: unknown[]): string[] {
  const labels: string[] = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as Record<string, unknown>;
    const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
    if (types.some((type) => typeof type === "string" && /product/i.test(type))) {
      const category = node.category;
      const values = Array.isArray(category) ? category : [category];
      for (const item of values) {
        const name = typeof item === "string"
          ? item.trim()
          : item && typeof item === "object" && typeof (item as Record<string, unknown>).name === "string"
            ? ((item as Record<string, unknown>).name as string).trim()
            : "";
        if (name) labels.push(name);
      }
    }
    for (const child of Object.values(node)) visit(child);
  };
  jsonLd.forEach(visit);
  return [...new Set(labels)];
}

function productBreadcrumbCategories(jsonLd: unknown[], productName: string | null | undefined): string[] {
  const labels: string[] = [];
  const visit = (value: unknown) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    const node = value as Record<string, unknown>;
    const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
    if (types.some((type) => typeof type === "string" && /breadcrumblist/i.test(type))) {
      const items = Array.isArray(node.itemListElement) ? node.itemListElement : [];
      const crumbs = items
        .slice()
        .sort((left, right) =>
          Number((left as Record<string, unknown>)?.position ?? 0) -
          Number((right as Record<string, unknown>)?.position ?? 0),
        )
        .map((item) => {
          if (!item || typeof item !== "object") return "";
          const entry = item as Record<string, unknown>;
          const nested = entry.item && typeof entry.item === "object"
            ? entry.item as Record<string, unknown>
            : null;
          return typeof entry.name === "string"
            ? entry.name.trim()
            : typeof nested?.name === "string" ? nested.name.trim() : "";
        })
        .filter(Boolean);
      for (const crumb of crumbs.slice(0, -1).reverse()) {
        if (normalizeCategoryText(crumb) !== normalizeCategoryText(productName) &&
          !/^(?:home|homepage|products?|catalog(?:ue)?|collections?)$/i.test(crumb)) {
          labels.push(crumb);
        }
      }
    }
    for (const child of Object.values(node)) visit(child);
  };
  jsonLd.forEach(visit);
  return [...new Set(labels)];
}

function normalizeCategoryText(value: string | null | undefined): string {
  return (value ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export function categoryFromProductPage(
  signals: Pick<PageSignals, "finalUrl" | "html" | "title" | "jsonLd">,
  productName?: string | null,
): ProductCategoryHint | null {
  const routeSegments = normalizedSegs(signals.finalUrl);
  const productRouteIndex = routeSegments.findIndex((segment) => PRODUCT_PATH_MARKERS.has(segment));
  const routeHint = productRouteIndex >= 0 && routeSegments.length > productRouteIndex + 2
    ? categoryHintFromProductPath(signals.finalUrl, true)
    : null;
  if (routeHint) return routeHint;

  const structuredHint = productCategoryLabels(signals.jsonLd)
    .map(categoryHintFromLabel)
    .find((hint): hint is ProductCategoryHint => Boolean(hint));
  if (structuredHint) return structuredHint;

  const breadcrumbHint = productBreadcrumbCategories(signals.jsonLd, productName)
    .map(categoryHintFromLabel)
    .find((hint): hint is ProductCategoryHint => Boolean(hint));
  if (breadcrumbHint) return breadcrumbHint;

  const $ = cheerio.load(signals.html);
  const metadataLabel = $(
    'meta[property="product:category"], meta[name="category"], meta[property="article:section"], [itemprop="category"]',
  ).first().attr("content") ?? $(
    'meta[property="product:category"], meta[name="category"], meta[property="article:section"], [itemprop="category"]',
  ).first().text();
  const metadataHint = categoryHintFromLabel(metadataLabel);
  if (metadataHint) return metadataHint;

  if (!signals.title) return null;
  const productKey = normalizeCategoryText(productName);
  const hostKey = (() => {
    try { return new URL(signals.finalUrl).hostname.replace(/^www\./, "").split(".")[0].replace(/[^a-z0-9]/gi, "").toLowerCase(); }
    catch { return ""; }
  })();
  const segments = signals.title.split(/\s*(?:\||–|—)\s*|\s+-\s+/).map((part) => part.trim()).filter(Boolean);
  if (
    productKey &&
    segments.length === 3 &&
    normalizeCategoryText(segments[0]) === productKey &&
    hostKey &&
    normalizeCategoryText(segments[2]).replace(/\s+/g, "") === hostKey
  ) {
    const sourceTitleCategory = categoryHintFromLabel(segments[1]);
    if (sourceTitleCategory) return sourceTitleCategory;
  }
  for (const segment of segments) {
    const normalized = normalizeCategoryText(segment);
    const compact = normalized.replace(/\s+/g, "");
    if (!normalized || normalized === productKey || (hostKey && compact === hostKey)) continue;
    const hint = categoryHintFromLabel(segment);
    if (hint && (KNOWN_CATEGORY_SLUGS.has(hint.slug) || guessCategorySlug(segment) !== "other")) {
      return hint;
    }
  }
  return null;
}

function categoryHintFromProductPath(url: string, allowUnrecognizedCategory: boolean): ProductCategoryHint | null {
  try {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    const productPathIndex = segments.findIndex((segment) =>
      PRODUCT_PATH_MARKERS.has(segment.toLowerCase()),
    );
    const categoryPath = segments[productPathIndex + 1];
    if (productPathIndex < 0 || !categoryPath) return null;
    const decoded = decodeURIComponent(categoryPath).replace(/[-_]+/g, " ");
    const words = decoded.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.some((word) => word === "and" || word === "or")) return null;

    if (allowUnrecognizedCategory) return categoryHintFromLabel(decoded);

    const alias = COLLECTION_CATEGORY_ALIASES.find(({ keywords }) =>
      keywords.some((keyword) => decoded.toLowerCase().includes(keyword)),
    );
    if (alias) return { slug: alias.slug, name: alias.name };
    const inferredCategory = guessCategorySlug(decoded);
    return inferredCategory === "other" ? null : categoryHintFromSlug(inferredCategory);
  } catch {
    return null;
  }
}

export function categoryFromCollectionPage(
  signals: Pick<PageSignals, "finalUrl" | "html" | "title" | "metaDescription" | "jsonLd">,
  linkedLabel?: string | null,
): ProductCategoryHint | null {
  const $ = cheerio.load(signals.html);

  let routeLabel: string | null = null;
  try {
    const segments = new URL(signals.finalUrl).pathname.split("/").filter(Boolean);
    routeLabel = decodeURIComponent(segments.at(-1) ?? "").replace(/[-_]+/g, " ");
  } catch {
    routeLabel = null;
  }

  const normalizedLinkedLabel = normalizeCategoryText(linkedLabel);
  const linkedIsCategory = Boolean(
    linkedLabel?.trim() &&
      normalizedLinkedLabel.length <= 60 &&
      !GENERIC_COLLECTION_LINK_LABELS.has(normalizedLinkedLabel) &&
      categoryHintFromLabel(linkedLabel),
  );
  const titleLabel = signals.title?.split(/[|\-–\u2014]/)[0]?.trim() ?? null;
  const candidates = [
    linkedIsCategory ? linkedLabel : null,
    lastBreadcrumbName(signals.jsonLd),
    $("h1").first().text().replace(/\s+/g, " ").trim() || null,
    titleLabel,
    routeLabel,
  ];
  for (const candidate of candidates) {
    const hint = categoryHintFromLabel(candidate);
    if (hint) return hint;
  }
  return null;
}

export function parseProductCategoryHints(value: unknown): ProductCategoryHintsByProduct {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const result: ProductCategoryHintsByProduct = {};
  for (const [url, rawHints] of Object.entries(value as Record<string, unknown>)) {
    const items = Array.isArray(rawHints) ? rawHints : [rawHints];
    const hints: ProductCategoryHint[] = [];
    for (const item of items) {
      let hint: ProductCategoryHint | null = null;
      if (typeof item === "string") {
        hint = categoryHintFromLabel(item);
      } else if (item && typeof item === "object") {
        const record = item as Record<string, unknown>;
        const slug = typeof record.slug === "string" ? slugifyCategoryLabel(record.slug) : "";
        const name = typeof record.name === "string" ? record.name.trim() : "";
        if (slug && name) hint = categoryHintFromLabel(name);
      }
      const candidateHint = hint;
      if (candidateHint && !hints.some((existing) => existing.slug === candidateHint.slug)) {
        hints.push(candidateHint);
      }
    }
    if (hints.length > 0) result[url] = hints;
  }
  return result;
}

export function mergeProductCategoryHints(
  ...maps: ProductCategoryHintsByProduct[]
): ProductCategoryHintsByProduct {
  const merged: ProductCategoryHintsByProduct = {};
  for (const map of maps) {
    for (const [url, hints] of Object.entries(map)) {
      const current = merged[url] ?? [];
      for (const hint of hints) {
        if (!current.some((existing) => existing.slug === hint.slug)) current.push(hint);
      }
      if (current.length > 0) merged[url] = current;
    }
  }
  return merged;
}

export function resolveProductCategoryHint(
  url: string,
  extractedCategory: string | null | undefined,
  collectionHints: ProductCategoryHint[] = [],
  productName?: string | null,
  extractedCategoryIsSourceGrounded = false,
  extractedCategoryIsProductType = false,
): ProductCategoryHint | null {
  let explicitRouteCategory: ProductCategoryHint | null = null;
  try {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    const productPathIndex = segments.findIndex((segment) =>
      PRODUCT_PATH_MARKERS.has(segment.toLowerCase()),
    );
    if (productPathIndex >= 0 && segments.length > productPathIndex + 2) {
      explicitRouteCategory = categoryHintFromProductPath(url, true);
    }
  } catch {
    explicitRouteCategory = null;
  }
  if (explicitRouteCategory) return explicitRouteCategory;

  const uniqueCollectionHints = parseProductCategoryHints({ product: collectionHints }).product ?? [];
  const inferredProductCategory = categoryHintFromProductPath(url, false);
  const extractedHint = categoryHintFromLabel(extractedCategory);
  if (extractedCategoryIsSourceGrounded && extractedHint) return extractedHint;
  const trustedExtractedHint = extractedHint && KNOWN_CATEGORY_SLUGS.has(extractedHint.slug)
    ? extractedHint
    : null;
  if (extractedCategoryIsProductType && trustedExtractedHint) return trustedExtractedHint;
  if (uniqueCollectionHints.length === 1) return uniqueCollectionHints[0];
  if (uniqueCollectionHints.length > 1) {
    const matchingContext = uniqueCollectionHints.find((hint) => hint.slug === trustedExtractedHint?.slug);
    if (matchingContext) return matchingContext;
    const matchingProductRoute = uniqueCollectionHints.find((hint) => hint.slug === inferredProductCategory?.slug);
    if (matchingProductRoute) return matchingProductRoute;
    return null;
  }
  const normalizeFallbackCategory = (hint: ProductCategoryHint | null) => {
    if (!hint) return null;
    const parentSlug = FALLBACK_CATEGORY_PARENTS[hint.slug as CategorySlug];
    return parentSlug ? categoryHintFromSlug(parentSlug) : hint;
  };
  if (inferredProductCategory) return normalizeFallbackCategory(inferredProductCategory);
  const productNameCategory = guessCategorySlug(productName ?? "");
  if (productNameCategory !== "other") {
    return normalizeFallbackCategory(categoryHintFromSlug(productNameCategory));
  }
  return normalizeFallbackCategory(trustedExtractedHint);
}

/**
 * The category a product is stored under. Site labels arrive in several languages
 * and spellings ("sofas", "Accessori", a collection name); one list is kept.
 */
export function savedCategory(
  hint: ProductCategoryHint | null,
  productName: string | null | undefined,
  url?: string | null,
): ProductCategoryHint | null {
  const known = (value: string | null | undefined): ProductCategoryHint | null => {
    const slug = slugifyCategoryLabel(value ?? "");
    if (slug === "other" || !KNOWN_CATEGORY_SLUGS.has(slug)) return null;
    const alias = COLLECTION_CATEGORY_ALIASES.find((category) => category.slug === slug);
    return alias ? { slug: alias.slug, name: alias.name } : categoryHintFromSlug(slug);
  };
  // "Coffee Table Floor Lamp": the lamp is the product, the table is part of it.
  if (/\b(?:floor|table|desk|wall|ceiling|pendant|bedside)[\s-]+lamps?\b/i.test(productName ?? "")) {
    return categoryHintFromSlug("lighting");
  }
  const direct = known(hint?.slug) ?? known(hint?.name);
  if (direct) return direct;
  let page = "";
  try { page = decodeURIComponent(new URL(url ?? "").pathname.split("/").filter(Boolean).at(-1) ?? ""); } catch {}
  for (const text of [hint?.name, productName, page]) {
    const found = categoryHintsFromEvidence(text)[0];
    if (found && found.slug !== "other") return known(found.slug) ?? found;
  }
  return hint ? { slug: "other", name: "Other" } : null;
}

export function categoryFromProductUrl(url: string | null | undefined): CategorySlug | null {
  if (!url) return null;

  try {
    const segments = new URL(url).pathname.split("/").filter(Boolean);
    const productPathIndex = segments.findIndex((segment) =>
      PRODUCT_PATH_MARKERS.has(segment.toLowerCase()),
    );
    if (productPathIndex < 0) return null;

    const categoryPath = segments[productPathIndex + 1];
    if (!categoryPath) return null;

    const words = categoryPath.toLowerCase().split(/[-_]+/).filter(Boolean);
    if (words.includes("outdoor")) return "outdoor";
    if (words.some((word) => word === "and" || word === "or")) return null;
    while (words.length > 1 && LANGUAGE_SUFFIXES.has(words[words.length - 1])) words.pop();

    const category = guessCategorySlug(words.join(" "));
    return category === "other" ? null : category;
  } catch {
    return null;
  }
}

export function refineCategoryHint(
  primaryHint: CategorySlug,
  name: string,
  parts: (string | null | undefined)[],
): CategorySlug {
  const context = [name, ...parts.filter(Boolean)]
    .join(" ")
    .replace(/https?:\/\/[^\s"'<>]+/gi, " ");
  const { text: contextWithoutComparisons, referencedCategories } =
    stripComparativeCategoryMentions(context);
  const mixedTableChairRoute = parts.some((part) => {
    const url = part?.match(/https?:\/\/[^\s"'<>]+/i)?.[0];
    return url ? isMixedTableChairProductUrl(url) : false;
  });
  if (primaryHint !== "other") {
    if (referencedCategories.has(primaryHint)) {
      const contextualCategory = guessCategorySlug(contextWithoutComparisons);
      if (contextualCategory !== "other" && contextualCategory !== primaryHint) {
        return contextualCategory;
      }
    }
    if (primaryHint === "armchairs" && mixedTableChairRoute) return "other";
    return primaryHint;
  }

  const fromName = guessCategorySlug(name);
  if (fromName !== "other") return fromName;

  for (const part of parts) {
    const url = part?.match(/https?:\/\/[^\s"'<>]+/i)?.[0];
    if (!url) continue;
    const fromUrl = categoryFromProductUrl(url);
    if (fromUrl) return fromUrl;
  }

  const contextualCategory = guessCategorySlug(contextWithoutComparisons);
  return mixedTableChairRoute && contextualCategory === "armchairs" ? "other" : contextualCategory;
}
