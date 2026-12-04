// Signed, expiring tokens so a reviewed proposal cannot be altered by the browser.
import { createHmac, timingSafeEqual } from "node:crypto";

export const PROPOSAL_TTL_MS = 7 * 24 * 60 * 60_000;

function sign(body: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(body).digest();
}

export function createToken<T>(payload: T, secret: string, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ payload, expires: now + PROPOSAL_TTL_MS })).toString("base64url");
  return `${body}.${sign(body, secret).toString("base64url")}`;
}

export function readToken<T>(token: string, secret: string, now = Date.now()): T | null {
  const [body, signature] = token.split(".");
  if (!body || !signature) return null;
  const expected = sign(body, secret);
  const given = Buffer.from(signature, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { payload: T; expires: number };
  return parsed.expires > now ? parsed.payload : null;
}
