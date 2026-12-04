import { NextRequest, NextResponse } from "next/server";
import { isOpenPath, isValidSession, SESSION_COOKIE } from "@/lib/accessGate";
import { createRateLimiter, demoBlockReason, isRateLimited } from "@/lib/demoGuard";

// In-memory, so the limit applies per server instance.
const allow = createRateLimiter(30, 10 * 60_000);

function requireSignIn(request: NextRequest): NextResponse | null {
  const { pathname } = request.nextUrl;
  if (isOpenPath(pathname)) return null;
  const password = process.env.APP_PASSWORD;
  if (!password) {
    // Open for local development; a hosted copy without a password stays closed.
    return process.env.VERCEL ? new NextResponse("Set APP_PASSWORD to open this app.", { status: 503 }) : null;
  }
  const session = request.cookies.get(SESSION_COOKIE)?.value;
  if (isValidSession(session, password, process.env.APPROVAL_SECRET ?? "")) return null;
  return pathname.startsWith("/api/")
    ? NextResponse.json({ error: "Please sign in." }, { status: 401 })
    : NextResponse.redirect(new URL("/login", request.url));
}

export function proxy(request: NextRequest) {
  const denied = requireSignIn(request);
  if (denied) return denied;
  const { pathname } = request.nextUrl;
  if (process.env.DEMO_MODE !== "true" || !pathname.startsWith("/api/")) return NextResponse.next();
  const reason = demoBlockReason(request.method, pathname);
  if (reason) return NextResponse.json({ error: reason }, { status: 403 });
  if (isRateLimited(request.method, pathname)) {
    const client = request.headers.get("x-forwarded-for")?.split(",")[0].trim() || "unknown";
    if (!allow(client)) {
      return NextResponse.json({ error: "Demo limit reached. Please try again in a few minutes." }, { status: 429 });
    }
  }
  return NextResponse.next();
}

export const config = { matcher: ["/((?!_next/static|_next/image|icon.svg|\\.well-known/workflow/).*)"] };
