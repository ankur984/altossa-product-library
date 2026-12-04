// Blocks server-side requests to private/internal addresses (SSRF protection).
// Known limit: the address is checked before fetch resolves it again (DNS rebinding).
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) blocked.addSubnet(network, prefix, "ipv4");
blocked.addAddress("::", "ipv6");
blocked.addAddress("::1", "ipv6");
blocked.addSubnet("fc00::", 7, "ipv6");
blocked.addSubnet("fe80::", 10, "ipv6");
blocked.addSubnet("ff00::", 8, "ipv6");

// One lookup per host per minute: avoids repeat DNS delays and keeps parallel requests in order.
const lookups = new Map<string, { at: number; addresses: Promise<string[]> }>();

function resolveHost(host: string): Promise<string[]> {
  const cached = lookups.get(host);
  if (cached && Date.now() - cached.at < 60_000) return cached.addresses;
  // An unresolvable name is left to fetch, which fails on its own.
  const addresses = lookup(host, { all: true }).then((found) => found.map((entry) => entry.address), () => []);
  if (lookups.size > 1_000) lookups.clear();
  lookups.set(host, { at: Date.now(), addresses });
  return addresses;
}

export class BlockedUrlError extends Error {
  constructor(reason: string) {
    super(`Blocked URL: ${reason}`);
    this.name = "BlockedUrlError";
  }
}

export function isPrivateAddress(address: string): boolean {
  const family = isIP(address);
  if (!family) return false;
  return blocked.check(address, family === 4 ? "ipv4" : "ipv6");
}

export async function assertPublicUrl(value: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new BlockedUrlError("not a valid address");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedUrlError("only http and https are allowed");
  if (url.username || url.password) throw new BlockedUrlError("addresses with credentials are not allowed");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (host === "localhost" || /\.(localhost|local|internal)$/.test(host)) throw new BlockedUrlError("private host");
  const addresses = isIP(host) ? [host] : await resolveHost(host);
  if (addresses.some(isPrivateAddress)) throw new BlockedUrlError("private network address");
  return url;
}

/** fetch() that validates the address and every redirect hop. */
export async function guardedFetch(value: string, init: RequestInit = {}, maxRedirects = 5): Promise<Response> {
  let current = value;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    await assertPublicUrl(current);
    const response = await fetch(current, { ...init, redirect: "manual" });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (!location) return response;
    // Never await this: Next.js tees fetch bodies, and cancelling one branch
    // does not settle until the other is cancelled too.
    void response.body?.cancel().catch(() => {});
    current = new URL(location, current).toString();
  }
  throw new BlockedUrlError("too many redirects");
}
