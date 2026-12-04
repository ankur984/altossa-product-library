const TRACKING_PARAMETERS = new Set([
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "ref",
  "source",
  "campaign",
  "mc_cid",
  "mc_eid",
  "_ga",
]);

const LOCALE_SEGMENTS = new Set([
  "ar", "bg", "ca", "cs", "da", "de", "el", "en", "es", "et", "fa", "fi",
  "fr", "he", "hi", "hr", "hu", "id", "is", "it", "ja", "ko", "lt", "lv",
  "ms", "nb", "nl", "pl", "pt", "ro", "ru", "sk", "sl", "sr", "sv", "th",
  "tr", "uk", "vi", "zh",
]);

function isTrackingParameter(name: string): boolean {
  const lower = name.toLowerCase();
  return (
    TRACKING_PARAMETERS.has(lower) ||
    lower.startsWith("utm_") ||
    lower.startsWith("pk_") ||
    lower.startsWith("vero_") ||
    lower.startsWith("oly_")
  );
}

function normalizeUrl(url: string, removeLocale: boolean): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;

    parsed.hash = "";
    parsed.hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if ((parsed.protocol === "https:" && parsed.port === "443") || (parsed.protocol === "http:" && parsed.port === "80")) {
      parsed.port = "";
    }

    const segments = parsed.pathname.split("/").filter(Boolean);
    let normalizedSegments = segments;
    if (removeLocale && segments.length > 1) {
      const locale = segments[0].toLowerCase();
      const baseLocale = locale.split("-")[0];
      if (LOCALE_SEGMENTS.has(baseLocale) && /^[a-z]{2,3}(?:-[a-z]{2})?$/i.test(locale)) {
        normalizedSegments = segments.slice(1);
      }
    }

    const path = normalizedSegments
      .filter((segment, index, all) => !(index === all.length - 1 && /^index\.(?:html?|php)$/i.test(segment)))
      .join("/")
      .replace(/\/{2,}/g, "/");
    parsed.pathname = path ? `/${path}` : "/";

    const keptParams = [...parsed.searchParams.entries()]
      .filter(([name]) => !isTrackingParameter(name))
      .sort(([aKey, aValue], [bKey, bValue]) => aKey.localeCompare(bKey) || aValue.localeCompare(bValue));
    parsed.search = "";
    for (const [name, value] of keptParams) parsed.searchParams.append(name, value);

    if (parsed.pathname.length > 1) parsed.pathname = parsed.pathname.replace(/\/+$/, "");
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Normalizes a source URL without discarding parameters that may identify a
 * product variant (for example `variant`, `sku`, `size`, or `color`).
 */
export function canonicalSourceUrl(canonicalUrl: string | null | undefined, sourceUrl: string): string {
  const candidates = [canonicalUrl, sourceUrl].filter((value): value is string => Boolean(value));
  for (const candidate of candidates) {
    const normalized = normalizeUrl(candidate, false);
    if (normalized) return normalized;
  }
  return sourceUrl;
}

/**
 * URL key for identity candidate generation. Locale prefixes are omitted only
 * here; stored source URLs retain their original locale and variant parameters.
 */
export function normalizedIdentityUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return normalizeUrl(url, true);
}
