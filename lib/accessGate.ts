// Shared-password access to the whole app. The password comes from APP_PASSWORD,
// never from the code.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const SESSION_COOKIE = "altossa_session";
export const SESSION_SECONDS = 30 * 24 * 60 * 60;

/** Routes reachable without signing in. The cron worker checks CRON_SECRET itself. */
const OPEN_PATHS = new Set(["/login", "/api/login", "/api/batch-intake/worker"]);

export function isOpenPath(pathname: string): boolean {
  return OPEN_PATHS.has(pathname);
}

function same(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

export function passwordMatches(given: string, password: string): boolean {
  return same(given, password);
}

/** Changing the password or the secret signs everyone out. */
export function createSession(password: string, secret: string, now = Date.now()): string {
  const expires = now + SESSION_SECONDS * 1000;
  return `${expires}.${createHmac("sha256", `${secret}:${password}`).update(String(expires)).digest("base64url")}`;
}

export function isValidSession(token: string | undefined, password: string, secret: string, now = Date.now()): boolean {
  const expires = Number(token?.split(".")[0]);
  if (!token || !Number.isSafeInteger(expires) || expires <= now) return false;
  return same(token, createSession(password, secret, expires - SESSION_SECONDS * 1000));
}
