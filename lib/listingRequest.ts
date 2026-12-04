// The chat command behind "Review its products" and a brand's "Find products".
export interface ListingRequest {
  url: string;
  from: number;
  brand: string | null;
}

export const LISTING_BATCH = 5;

export function listingCommand(url: string, options: { from?: number; brand?: string | null } = {}): string {
  const from = options.from && options.from > 1 ? ` from ${options.from}` : "";
  const brand = options.brand ? ` for brand ${options.brand}` : "";
  return `Show products from ${url}${from}${brand}`;
}

export function parseListingCommand(message: string): ListingRequest | null {
  const match = message.trim().match(/^show products from (https?:\/\/\S+?)(?: from (\d{1,3}))?(?: for brand (.{1,200}))?$/i);
  return match ? { url: match[1], from: Math.max(1, Number(match[2] ?? 1)), brand: match[3]?.trim() || null } : null;
}
