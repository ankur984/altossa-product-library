export type BatchIntakeSourceType =
  | "manufacturer_brand"
  | "designer"
  | "artist_artisan"
  | "workshop"
  | "association"
  | "directory"
  | "gallery_curator"
  | "marketplace"
  | "individual_product_work"
  | "category_collection"
  | "unknown";

export type BatchIntakePipeline =
  | "brand_import"
  | "designer_profile"
  | "artisan_profile"
  | "directory_discovery"
  | "gallery_discovery"
  | "marketplace_discovery"
  | "product_import"
  | "collection_import"
  | "review";

export interface BatchIntakeSourceEvidence {
  url?: unknown;
  finalUrl?: unknown;
  title?: unknown;
  metaDescription?: unknown;
  text?: unknown;
  textSnippet?: unknown;
  mainText?: unknown;
  mainTextSnippet?: unknown;
  jsonLdTypes?: unknown;
  jsonLd?: unknown[];
  links?: unknown[];
  internalLinks?: unknown[];
  internalLinkLabels?: unknown[];
  internalLinkCount?: unknown;
}

export interface BatchIntakeSourceClassification {
  type: BatchIntakeSourceType;
  confidence: number;
  evidence: string[];
  needsReview: boolean;
  selectedPipeline: BatchIntakePipeline;
}

type Score = { type: BatchIntakeSourceType; score: number; evidence: string[] };

const clamp01 = (value: number) => Math.max(0, Math.min(1, value));
const cleanString = (value: unknown): string =>
  typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";

function normalizeText(...values: unknown[]): string {
  return values.map(cleanString).filter(Boolean).join(" ").toLocaleLowerCase("en-US");
}

function countMatches(text: string, patterns: RegExp[]): number {
  return patterns.reduce((count, pattern) => count + (pattern.test(text) ? 1 : 0), 0);
}

function getTypes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase());
}

function linkLabels(evidence: BatchIntakeSourceEvidence): string[] {
  const labels: string[] = [];
  const lists = [evidence.links, evidence.internalLinks];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const link of list) {
      if (!link || typeof link !== "object") continue;
      const record = link as Record<string, unknown>;
      for (const key of ["text", "label", "title"]) {
        const label = cleanString(record[key]);
        if (label) labels.push(label);
      }
    }
  }
  if (Array.isArray(evidence.internalLinkLabels)) {
    for (const label of evidence.internalLinkLabels) {
      const cleaned = cleanString(label);
      if (cleaned) labels.push(cleaned);
    }
  }
  return labels;
}

function linkHrefs(evidence: BatchIntakeSourceEvidence): string[] {
  const hrefs: string[] = [];
  for (const list of [evidence.links, evidence.internalLinks]) {
    if (!Array.isArray(list)) continue;
    for (const link of list) {
      if (!link || typeof link !== "object") continue;
      const href = cleanString((link as Record<string, unknown>).href);
      if (href) hrefs.push(href);
    }
  }
  return hrefs;
}

function safeInternalLinkCount(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.floor(value)
    : 0;
}

function hrefPath(href: string, baseUrl: string): string | null {
  try {
    const target = new URL(href, baseUrl || undefined);
    if (baseUrl && target.hostname.toLowerCase() !== new URL(baseUrl).hostname.toLowerCase()) return null;
    return target.pathname;
  } catch {
    return null;
  }
}

function pipelineFor(type: BatchIntakeSourceType): BatchIntakePipeline {
  switch (type) {
    case "manufacturer_brand": return "brand_import";
    case "designer": return "designer_profile";
    case "artist_artisan":
    case "workshop": return "artisan_profile";
    case "association":
    case "directory": return "directory_discovery";
    case "gallery_curator": return "gallery_discovery";
    case "marketplace": return "marketplace_discovery";
    case "individual_product_work": return "product_import";
    case "category_collection": return "collection_import";
    default: return "review";
  }
}

/**
 * Classifies generic PageSignals-like evidence without relying on domains or
 * named sites. The result is deterministic and suitable for manual-review gates.
 */
export function classifyBatchIntakeSource(
  input: BatchIntakeSourceEvidence | string | null | undefined,
  signals?: BatchIntakeSourceEvidence | null,
): BatchIntakeSourceClassification {
  let evidence: BatchIntakeSourceEvidence;
  if (typeof input === "string") evidence = { ...(signals ?? {}), url: input };
  else evidence = input && typeof input === "object" ? input : {};

  const url = cleanString(evidence.url || evidence.finalUrl);
  let path = "";
  try { path = new URL(url).pathname.toLowerCase(); } catch { path = url.toLowerCase(); }
  const explicitDirectoryPath =
    /\/(?:repertoire[^/]*|annuaire[^/]*|directory[^/]*|members?|mitglieder|network|artists?|artisans?|ateliers?)(?:\/|$)/i.test(path);

  const text = normalizeText(
    evidence.title,
    evidence.metaDescription,
    evidence.text,
    evidence.textSnippet,
    evidence.mainText,
    evidence.mainTextSnippet,
  );
  const labels = linkLabels(evidence);
  const labelsText = labels.join(" ").toLocaleLowerCase("en-US");
  const hrefs = linkHrefs(evidence);
  const types = getTypes(evidence.jsonLdTypes);

  const scores: Score[] = [
    { type: "manufacturer_brand", score: 0, evidence: [] },
    { type: "designer", score: 0, evidence: [] },
    { type: "artist_artisan", score: 0, evidence: [] },
    { type: "workshop", score: 0, evidence: [] },
    { type: "association", score: 0, evidence: [] },
    { type: "directory", score: 0, evidence: [] },
    { type: "gallery_curator", score: 0, evidence: [] },
    { type: "marketplace", score: 0, evidence: [] },
    { type: "individual_product_work", score: 0, evidence: [] },
    { type: "category_collection", score: 0, evidence: [] },
  ];
  const score = (type: BatchIntakeSourceType, points: number, reason: string) => {
    const found = scores.find((item) => item.type === type)!;
    found.score += points;
    if (found.evidence.length < 4) found.evidence.push(reason);
  };

  if (types.includes("product") || types.includes("individualproduct")) {
    score("individual_product_work", 0.42, "JSON-LD type: Product");
  }
  if (types.some((item) => ["visualartwork", "artwork"].includes(item))) {
    score("individual_product_work", 0.42, "JSON-LD type: artwork");
  }
  if (types.some((item) => ["collectionpage", "itemlist", "offer catalog", "offercatalog", "productcollection", "collection"].includes(item))) {
    score("category_collection", 0.38, "JSON-LD collection/listing type");
  }
  if (types.includes("person")) score("designer", 0.24, "JSON-LD type: Person");
  if (types.includes("organization")) score("manufacturer_brand", 0.18, "JSON-LD type: Organization");
  if (types.some((item) => ["brand", "organization", "store"].includes(item))) {
    score("manufacturer_brand", 0.18, "JSON-LD organization/brand type");
  }
  if (types.some((item) => ["gallery", "visualartsorganization", "museum"].includes(item))) {
    score("gallery_curator", 0.34, "JSON-LD gallery/arts organization type");
  }
  if (types.includes("profilepage")) score("designer", 0.16, "JSON-LD profile page");

  const combined = `${text} ${labelsText}`;

  const individualPatterns = [
    /\b(add to (cart|bag)|buy now|in stock|price|product details|sku)\b/i,
    /\b(ajouter au panier|acheter|en stock|prix|fiche produit|référence)\b/i,
    /\b(in den warenkorb|kaufen|auf lager|preis|produktdetails|artikelnummer)\b/i,
  ];
  if (countMatches(combined, individualPatterns) >= 1) {
    score("individual_product_work", 0.26, "commerce/product-detail language");
  }

  const collectionPatterns = [
    /\b(collection|collections|category|categories|catalogue|catalog|browse all)\b/i,
    /\b(collezione|collezioni|categoria|categorie|mobilier|meubles|gamme)\b/i,
    /\b(kollektion|kollektionen|kategorie|kategorien|kollektionser|möbel|moebel)\b/i,
  ];
  if (countMatches(combined, collectionPatterns) >= 1) {
    score("category_collection", 0.24, "collection/category/catalog language");
  }

  const productPath = /\/(?:products?|pieces?|items?|works?|artworks?|oeuvres?|obras?|kunstwerke?|pro(dotto|dotti|duit|duits|dukt|dukte)|productos?)\/[^/]+/i.test(path);
  if (productPath) score("individual_product_work", 0.15, "product-shaped URL path");
  if (/\/(?:works?|artworks?|oeuvres?|obras?|kunstwerke?)\/[^/]+/i.test(path)) {
    score("individual_product_work", 2, "individual artwork/work URL path");
  }
  const collectionPath = /\/(?:collections?|categories|category|catalogue|catalog|kollektionen|kollektion|categorie|gamme)\//i.test(path);
  if (collectionPath) score("category_collection", 0.18, "collection/category URL path");

  const brandPatterns = [
    /\b(manufacturer|manufacturer of|brand|brands|maker|marque|fabriqué par|fabricant)\b/i,
    /\b(produzent|hersteller|marke|marken|firma|manufaktur)\b/i,
  ];
  if (countMatches(combined, brandPatterns) >= 1) {
    score("manufacturer_brand", 0.52, "manufacturer/brand language");
  }

  const designerPatterns = [
    /\b(designer|designed by|design by|product designer|industrial designer)\b/i,
    /\b(concepteur|créateur|créatrice|dessiné par|conçue? par)\b/i,
    /\b(designerin|gestaltet von|designed von|entworfen von|industriedesigner)\b/i,
  ];
  if (countMatches(combined, designerPatterns) >= 1) {
    score("designer", 0.52, "designer/authorship language");
  }

  const artistPatterns = [
    /\b(artist|painter|sculptor|ceramist|artisan|craftsperson|savoir-faire)\b/i,
    /\b(artiste|artisanal|artisana[lt]?e?|artigiano|artigiana|céramiste|potier)\b/i,
    /\b(künstler|kuenstler|bildhauer|maler|keramiker|kunsthandwerk|handwerker)\b/i,
  ];
  if (countMatches(combined, artistPatterns) >= 1) {
    score("artist_artisan", 0.52, "artist/artisan/craft language");
  }

  const workshopPatterns = [
    /\b(workshop|workshops|studio|ateliers?|craft workshop)\b/i,
    /\b(laboratoire|boutique atelier|atelier|werkstatt|werkstätten|werkstaetten)\b/i,
  ];
  if (countMatches(combined, workshopPatterns) >= 1) {
    score("workshop", 0.52, "workshop/atelier language");
  }

  const associationPatterns = [
    /\b(association|trade association|professional association|guild|federation|consortium)\b/i,
    /\b(association|fédération|federation|syndicat|groupement|guilde)\b/i,
    /\b((?:bundes|berufs|fach)?verband|vereinigung|innung|gilde|genossenschaft|zvr)\b/i,
  ];
  if (countMatches(combined, associationPatterns) >= 1) {
    score("association", 0.52, "association/guild/federation language");
  }
  if (/\b(represent(?:s|ing)?|defend(?:s|ing)?|promote(?:s|ing)?|mission|members? of)\b/i.test(combined)
      && /\b(craftspeople|artisans?|ateliers?|tradespeople|métiers d['’]?art)\b/i.test(combined)
      && /\b(association|professional|network|guild|federation|verband|syndicat)\b/i.test(combined)) {
    score("association", 0.34, "professional mission to represent or defend craftspeople");
  }
  if (/\b(national|professional|trade|member|federal|federation|federated)\b/i.test(combined)
      && /\b(association|association of|guild|federation|verband|syndicat|network)\b/i.test(combined)) {
    score("association", 0.24, "explicit professional/member organization text");
  }
  if (/\b(movement|network|association|verband|association des métiers)\b/i.test(combined)
      && /\b(ateliers?|artisans?|craftspeople|kunsthandwerk)\b/i.test(combined)) {
    score("association", 0.18, "craft sector organization/network");
  }
  if (/\b(professional association|trade association|member organization|member association)\b/i.test(combined)
      && /\b(ateliers?|artisans?|craftspeople|workshops?|trades?)\b/i.test(combined)) {
    score("association", 0.14, "professional craft membership organization");
  }
  if (/\b(association|federation|verband|syndicat)\b/i.test(combined)
      && /\b(member directory|members list|membres|mitglieder)\b/i.test(combined)
      && /\b(ateliers?|artisans?|craftspeople|kunsthandwerk|trades?)\b/i.test(combined)) {
    score("association", 0.22, "member organization with craft-member directory");
  }
  if (/\b(association|fédération|federation|syndicat|(?:bundes|berufs|fach)?verband)\b/i.test(combined)
      && /\b(professionnels?|professional|craftspeople|artisans?|métiers d['’]?art|kunsthandwerk|handwerk)\b/i.test(combined)) {
    score("association", 0.34, "craft-sector professional organization");
  }
  if (/\b(associations?|fédération|federation|syndicat|(?:bundes|berufs|fach)?verband)\b/i.test(combined)
      && /\b(adhérent(?:e|es|s)?|members?|membres|mitglieder)\b/i.test(combined)
      && /\b(ateliers?|artisans?|métiers d['’]?art|kunsthandwerk|handwerk)\b/i.test(combined)
      && !explicitDirectoryPath) {
    score("association", 0.75, "professional craft organization with affiliated members");
  }

  const directoryPatterns = [
    /\b(directory|member directory|members list|find (an? )?(artist|artisan|maker)|people|network)\b/i,
    /\b(annuaire|répertoire|liste des membres|membres|réseau|repertoire des ateliers|repertoire)\b/i,
    /\b(verzeichnis|mitgliederverzeichnis|mitgliederliste|mitgliedsunternehmen|netzwerk)\b/i,
  ];
  if (countMatches(combined, directoryPatterns) >= 1) {
    score("directory", 0.52, "directory/member-list language");
  }
  if (/\b(guide|guides|profiles?|artisans?|members?|network)\b/i.test(combined)
      && /\b(discover|browse|find|directory|répertoire|verzeichnis)\b/i.test(combined)) {
    score("directory", 0.18, "guide/profile discovery language");
  }
  if (/\b(artisan|artisans|craftsperson|craftspeople)\b/i.test(labelsText)
      && /(?:profile|guide|directory|discover)/i.test(labelsText)) {
    score("directory", 0.28, "artisan/guide profile links");
  }
  if (/\b(global|international)\b/i.test(combined)
      && /\b(movement|network)\b/i.test(combined)
      && /\b(guide|directory|profiles?|artisans?|craft)\b/i.test(combined)) {
    score("directory", 0.28, "global craft movement profile-guide index");
  }
  if (/\b(profile cards?|artisan profiles?|artist profiles?|member profiles?|pagination)\b/i.test(combined)
      && /\b(artisans?|artists?|members?|craftspeople)\b/i.test(combined)) {
    score("directory", 0.34, "paginated people/profile listing");
  }
  if (safeInternalLinkCount(evidence.internalLinkCount) >= 100
      && /\b(artisans?|artists?|makers?|members?|craftspeople|ateliers?)\b/i.test(combined)) {
    score("directory", 0.30, "large people/artisan listing");
  }
  if (/\b(répertoire|repertoire|annuaire)\b/i.test(combined)
      && /\b(ateliers?|artisans?|makers?|artistes?|artists?)\b/i.test(combined)) {
    score("directory", 0.38, "explicit French/German people directory");
  }
  if (/\b(members?|mitglieder|membres)\b/i.test(labelsText) && labels.length >= 5) {
    score("directory", 0.12, "internal links indicate a member listing");
  }

  const galleryPatterns = [
    /\b(gallery|art gallery|exhibition|exhibitions|curator|curated|unique works?|limited (?:editions?|series)|commissioned works?|presentation)\b/i,
    /\b(galerie|galerie d['’]?art|exposition|commissaire|sélectionnée)\b/i,
    /\b(kunstgalerie|ausstellung|ausstellungen|kurator|kuratiert)\b/i,
  ];
  if (countMatches(combined, galleryPatterns) >= 1) {
    score("gallery_curator", 0.52, "gallery/exhibition/curator language");
  }
  if (/\b(pièces?\s+uniques?|séries?\s+limitées?|œuvres?\s+sur\s+commande|créations?\s+d['’]exception)\b/i.test(combined)) {
    score("gallery_curator", 0.75, "curated presentation of unique, limited, or commissioned works");
  }
  if (/\b(unique works?|limited (?:edition|series)|commissioned works?|curated gallery)\b/i.test(combined)) {
    score("gallery_curator", 0.32, "curated unique/limited/commissioned art and craft");
  }
  if (/\b(curated|curates|gallery|galerie)\b/i.test(combined)
      && /\b(unique|limited|commissioned|bespoke|artisans?|artists?|designers?|works?)\b/i.test(combined)) {
    score("gallery_curator", 0.24, "curated artist/designer works");
  }
  const hrefPaths = hrefs.map((href) => hrefPath(href, url));
  const hasWorkIndex = hrefPaths.some((hrefPathname) =>
    hrefPathname !== null && /\/(?:artworks?|works?|oeuvres?|pieces?|creations?)\/?$/i.test(hrefPathname),
  );
  const hasCreatorIndex = hrefPaths.some((hrefPathname) =>
    hrefPathname !== null && /\/(?:artists?|artistes?|artisans?|designers?|creators?)\/?$/i.test(hrefPathname),
  );
  if (hasWorkIndex && hasCreatorIndex) {
    score("gallery_curator", 0.8, "internal navigation links to both creator and artwork indexes");
  }

  const marketplacePatterns = [
    /\b(marketplace|market place|online store|retailer|buy and sell|sellers?|shop all)\b/i,
    /\b(place de marché|marché en ligne|boutique en ligne|vendeurs?|acheter vendre)\b/i,
    /\b(marktplatz|online-markt|händler|haendler|verkaufen|alle produkte)\b/i,
  ];
  if (countMatches(combined, marketplacePatterns) >= 1) {
    score("marketplace", 0.52, "marketplace/retailer language");
  }

  if (/\/(?:artists?|artisans?|creators?|designers?|makers?|artists?|artistes?|kuenstler|ku[ü]nstler)\//i.test(path)) {
    score("artist_artisan", 0.12, "people/artist URL path");
  }
  if (/\/(?:directory|annuaire|members?|mitglieder|repertoire|network)\//i.test(path)) {
    score("directory", 0.20, "directory/member URL path");
  }
  if (/\/(?:repertoire[^/]*|annuaire[^/]*|directory[^/]*)\//i.test(path)
      || /\/(?:repertoire[^/]*|annuaire[^/]*)\/?$/i.test(path)) {
    score("directory", 0.38, "explicit directory/repertoire URL path");
  }
  if (/\/(?:gallery|galleries|galerie|exhibition|ausstellung)\//i.test(path)) {
    score("gallery_curator", 0.20, "gallery/exhibition URL path");
  }
  if (/\/(?:marketplace|shop|store|market|boutique)\//i.test(path)) {
    score("marketplace", 0.20, "marketplace/store URL path");
  }
  const pathSegments = path.split("/").filter(Boolean);
  const profileRouteIndex = pathSegments.findIndex((segment) =>
    /^(?:designers?|artists?|artistes?|artisans?|artisanes?|makers?|creators?|ateliers?|workshops?)$/i.test(segment) ||
    /^repertoire[-_]des[-_]ateliers$/i.test(segment),
  );
  if (profileRouteIndex >= 0 && pathSegments.length - profileRouteIndex === 2) {
    const profileRoute = pathSegments[profileRouteIndex];
    if (/^designers?$/i.test(profileRoute)) {
      score("designer", 1.20, "individual designer profile URL path");
    } else if (/^ateliers?$|^workshops?$|^repertoire[-_]des[-_]ateliers$/i.test(profileRoute)) {
      score("workshop", 1.20, "individual workshop profile URL path");
    } else {
      score("artist_artisan", 1.20, "individual artist/artisan profile URL path");
    }
  }

  const count = safeInternalLinkCount(evidence.internalLinkCount);
  if (count >= 20) score("directory", 0.10, "large internal-link count");

  scores.sort((a, b) => b.score - a.score);
  const top = scores[0];
  const runnerUp = scores[1];
  let confidence = top.score > 0 ? clamp01(top.score) : 0;

  if (!text && labels.length === 0 && types.length === 0 && !path) confidence = 0;
  const ambiguity = runnerUp && top.score > 0
    ? top.score - runnerUp.score
    : top.score;
  const needsReview = top.score < 0.50 || ambiguity < 0.10 || top.type === "unknown";

  if (needsReview) {
    return {
      type: "unknown",
      confidence: clamp01(confidence * 0.75),
      evidence: top.score > 0 ? top.evidence : ["insufficient or ambiguous PageSignals evidence"],
      needsReview: true,
      selectedPipeline: "review",
    };
  }

  return {
    type: top.type,
    confidence: clamp01(confidence),
    evidence: top.evidence,
    needsReview: false,
    selectedPipeline: pipelineFor(top.type),
  };
}

export const classifyBatchIntakeSourceType = classifyBatchIntakeSource;
