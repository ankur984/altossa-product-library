// Rules for the public demo (DEMO_MODE=true). Local use is unaffected.

const ALLOWED_DELETE = [/^\/api\/projects\/[^/]+\/presentation$/];
const LOCKED_CHANGE = [/^\/api\/(projects|brands|products|inspirations)\/[^/]+$/];
const LOCKED_POST = [
  /^\/api\/batch-intake(\/(?!worker$).*)?$/,
  /^\/api\/brand-catalogue(\/.*)?$/,
  /^\/api\/products\/category$/,
  /^\/api\/library\/(import|from-project)$/,
  /^\/api\/products\/(recover-images|audit-images)$/,
  /^\/api\/products\/[^/]+\/recover-image$/,
];
const RATE_LIMITED = /^\/api\/(chat|ingest|vision|proposals|presentations|inspirations|products|projects|conversations)(\/|$)/;

export function demoBlockReason(method: string, pathname: string): string | null {
  const verb = method.toUpperCase();
  if (verb === "GET" || verb === "HEAD" || verb === "OPTIONS") return null;
  const matches = (rules: RegExp[]) => rules.some((rule) => rule.test(pathname));
  const locked =
    (verb === "DELETE" && !matches(ALLOWED_DELETE)) ||
    ((verb === "PATCH" || verb === "PUT") && matches(LOCKED_CHANGE)) ||
    matches(LOCKED_POST);
  return locked ? "This action is switched off in the public demo." : null;
}

export function isRateLimited(method: string, pathname: string): boolean {
  return method.toUpperCase() === "POST" && RATE_LIMITED.test(pathname);
}

export function createRateLimiter(limit: number, windowMs: number) {
  const hits = new Map<string, number[]>();
  return (key: string, now = Date.now()): boolean => {
    const recent = (hits.get(key) ?? []).filter((time) => now - time < windowMs);
    const allowed = recent.length < limit;
    if (allowed) recent.push(now);
    hits.set(key, recent);
    if (hits.size > 5_000) hits.clear();
    return allowed;
  };
}
