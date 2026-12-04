import * as cheerio from "cheerio";
import type { PageSignals } from "@/lib/pageSignals";

export type BrandSignalsFetcher = (url: string) => Promise<PageSignals | null>;

type BrandNameCandidate = {
  name: string;
  source: "organization" | "site-metadata" | "logo" | "about-heading" | "title";
};

const GENERIC_IDENTITY_LABELS = new Set([
  "about",
  "about us",
  "brand",
  "the brand",
  "company",
  "home",
  "homepage",
  "welcome",
  "products",
  "collections",
  "our story",
  "our history",
]);
const GENERIC_HOST_LABELS = new Set([
  "www", "shop", "store", "online", "official", "com", "co", "net", "org", "it", "fr", "de", "es",
]);
const IDENTITY_PAGE_PATH = /(?:about|brand|company|our[-_/]?story|history|who[-_/]?we[-_/]?are)/i;
const MARKETING_PHRASE = /\b(?:heritage,\s*elegance|elegance,\s*and\s*emotion|defining\s+a\s+new\s+dimension|a\s+collection\s+where|where\s+architecture|discover\s+more)\b/i;

function normalizedName(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLocaleLowerCase().replace(/[^a-z0-9]+/g, "");
}

function normalizedHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLocaleLowerCase().replace(/^www\./, "");
  } catch {
    return null;
  }
}

function hostLabels(url: string): string[] {
  const host = normalizedHost(url);
  if (!host) return [];
  return host.split(".").filter((label) => label.length > 1 && !GENERIC_HOST_LABELS.has(label));
}

function cleanCandidate(value: string | null | undefined): string | null {
  const cleaned = value
    ?.replace(/[\u00ae\u2122]/g, "")
    .replace(/\s+/g, " ")
    .replace(/\s+(?:logo|official website|official site)$/i, "")
    .trim();
  if (!cleaned || cleaned.length > 70 || GENERIC_IDENTITY_LABELS.has(cleaned.toLocaleLowerCase())) return null;
  if (MARKETING_PHRASE.test(cleaned) || /[.!?]/.test(cleaned) || cleaned.split(/\s+/).length > 7) return null;
  return cleaned;
}

function collectOrganizationNames(value: unknown, output: BrandNameCandidate[]) {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item) => collectOrganizationNames(item, output));
    return;
  }
  const node = value as Record<string, unknown>;
  const types = Array.isArray(node["@type"]) ? node["@type"] : [node["@type"]];
  if (
    types.some((type) => typeof type === "string" && /^(organization|brand|website|corporation|localbusiness)$/i.test(type)) &&
    typeof node.name === "string"
  ) {
    output.push({ name: node.name, source: "organization" });
  }
  Object.values(node).forEach((child) => collectOrganizationNames(child, output));
}

function collectPageCandidates(
  signals: PageSignals,
  isAboutPage: boolean,
): BrandNameCandidate[] {
  const $ = cheerio.load(signals.html);
  const candidates: BrandNameCandidate[] = [];

  const add = (name: string | undefined, source: BrandNameCandidate["source"]) => {
    const cleaned = cleanCandidate(name);
    if (cleaned) candidates.push({ name: cleaned, source });
  };

  $('meta[property="og:site_name"], meta[name="application-name"], meta[name="apple-mobile-web-app-title"]').each((_, element) => {
    add($(element).attr("content"), "site-metadata");
  });
  collectOrganizationNames(signals.jsonLd, candidates);

  $(
    'header img[alt], [role="banner"] img[alt], header [class*="logo"] [aria-label], ' +
      '[role="banner"] [class*="logo"] [aria-label], header svg title, [role="banner"] svg title',
  ).each((_, element) => {
    add($(element).attr("alt") ?? $(element).attr("aria-label") ?? $(element).text(), "logo");
  });

  if (isAboutPage) {
    $("h1, h2, h3").each((_, element) => add($(element).text(), "about-heading"));
  }

  const titleParts = (signals.title ?? "").split(/\s+(?:\||[-–—])\s+/).map((part) => part.trim());
  for (const part of titleParts) add(part, "title");
  return candidates;
}

function candidateScore(url: string, candidate: BrandNameCandidate): number {
  const name = normalizedName(candidate.name);
  if (!name) return Number.NEGATIVE_INFINITY;
  const labels = hostLabels(url);
  const exactHostMatch = labels.some((label) => normalizedName(label) === name);
  const containedHostMatch = labels.some((label) => {
    const normalizedLabel = normalizedName(label);
    return normalizedLabel.length >= 5 && (normalizedLabel.includes(name) || name.includes(normalizedLabel));
  });
  const sourceScore: Record<BrandNameCandidate["source"], number> = {
    organization: 105,
    "site-metadata": 100,
    logo: 90,
    "about-heading": 85,
    title: 35,
  };
  if (candidate.source === "title" && !exactHostMatch && !containedHostMatch) return Number.NEGATIVE_INFINITY;
  return sourceScore[candidate.source] + (exactHostMatch ? 180 : containedHostMatch ? 100 : 0);
}

function domainFallback(url: string): string {
  const label = hostLabels(url)[0];
  if (!label) return "Unknown brand";
  return label
    .replace(/[-_]+/g, " ")
    .replace(/\b[a-z]/g, (letter) => letter.toLocaleUpperCase());
}

export function extractCanonicalBrandName(
  url: string,
  homepage: PageSignals | null,
  aboutPages: PageSignals[] = [],
): string {
  const candidates = [
    ...(homepage ? collectPageCandidates(homepage, false) : []),
    ...aboutPages.flatMap((page) => collectPageCandidates(page, true)),
  ];
  const best = candidates
    .map((candidate) => ({ candidate, score: candidateScore(url, candidate) }))
    .filter((entry) => Number.isFinite(entry.score))
    .sort((a, b) => b.score - a.score)[0];
  if (!best) return domainFallback(url);

  const identity = normalizedName(best.candidate.name);
  const equivalentNames = candidates
    .filter((candidate) => normalizedName(candidate.name) === identity)
    .sort((a, b) => {
      const aHasDiacritics = Number(a.name !== a.name.normalize("NFKD").replace(/[\u0300-\u036f]/g, ""));
      const bHasDiacritics = Number(b.name !== b.name.normalize("NFKD").replace(/[\u0300-\u036f]/g, ""));
      return bHasDiacritics - aHasDiacritics ||
        candidateScore(url, b) - candidateScore(url, a);
    });
  return equivalentNames[0]?.name ?? best.candidate.name;
}

function aboutPageUrls(url: string, homepage: PageSignals | null, includeFallback = true): string[] {
  let base: URL;
  try {
    base = new URL(url);
  } catch {
    return [];
  }
  const host = normalizedHost(url);
  const linked = (homepage?.links ?? [])
    .filter((link) => {
      try {
        const target = new URL(link.href);
        return (
          ["http:", "https:"].includes(target.protocol) &&
          normalizedHost(target.href) === host &&
          IDENTITY_PAGE_PATH.test(`${target.pathname} ${link.text}`)
        );
      } catch {
        return false;
      }
    })
    .sort((a, b) => Number(/the[-_/]?brand/i.test(new URL(b.href).pathname)) - Number(/the[-_/]?brand/i.test(new URL(a.href).pathname)))
    .map((link) => link.href);

  if (linked.length > 0 || !includeFallback) return [...new Set(linked)].slice(0, 2);
  const fallback = ["/about", "/about-us", "/about/the-brand", "/the-brand"]
    .map((path) => new URL(path, base.origin).href);
  return fallback.slice(0, 3);
}

export async function resolveCanonicalBrandName(
  url: string,
  homepage: PageSignals | null,
  fetchSignals: BrandSignalsFetcher,
): Promise<string> {
  const fetchWithTimeout = async (targetUrl: string): Promise<PageSignals | null> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        fetchSignals(targetUrl).catch(() => null),
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), 5000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };
  const homepageSignals = homepage ?? await fetchWithTimeout(url);
  const homepageHasOfficialIdentity = homepageSignals
    ? collectPageCandidates(homepageSignals, false).some((candidate) =>
        ["organization", "site-metadata", "logo"].includes(candidate.source) &&
        candidateScore(url, candidate) >= 260,
      )
    : false;
  const linkedAboutPages = aboutPageUrls(url, homepageSignals, false);
  const aboutUrls = linkedAboutPages.length > 0
    ? linkedAboutPages
    : homepageHasOfficialIdentity ? [] : aboutPageUrls(url, homepageSignals);
  const aboutSignals = await Promise.all(aboutUrls.map(fetchWithTimeout));
  const sameSiteAboutSignals = aboutSignals.filter(
    (signals): signals is PageSignals => Boolean(signals && normalizedHost(signals.finalUrl) === normalizedHost(url)),
  );
  return extractCanonicalBrandName(url, homepageSignals, sameSiteAboutSignals);
}

export function brandNameFromUrl(url: string): string {
  return domainFallback(url);
}
