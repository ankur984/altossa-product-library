import { NextRequest, NextResponse } from "next/server";
import { createSession, passwordMatches, SESSION_COOKIE, SESSION_SECONDS } from "@/lib/accessGate";
import { createRateLimiter } from "@/lib/demoGuard";

// In-memory, so the limit applies per server instance.
const allow = createRateLimiter(10, 10 * 60_000);

export async function POST(request: NextRequest) {
  const to = (path: string) => NextResponse.redirect(new URL(path, request.url), 303);
  const password = process.env.APP_PASSWORD;
  if (!password) return to("/");

  const client = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
  if (!allow(client)) return to("/login?error=limit");

  const form = await request.formData().catch(() => null);
  const given = form?.get("password");
  if (typeof given !== "string" || !passwordMatches(given, password)) return to("/login?error=1");

  const response = to("/");
  response.cookies.set(SESSION_COOKIE, createSession(password, process.env.APPROVAL_SECRET ?? ""), {
    httpOnly: true,
    sameSite: "lax",
    secure: request.nextUrl.protocol === "https:",
    path: "/",
    maxAge: SESSION_SECONDS,
  });
  return response;
}
