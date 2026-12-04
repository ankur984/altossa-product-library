import { NextRequest, NextResponse } from "next/server";
import { createRateLimiter, demoBlockReason, isRateLimited } from "@/lib/demoGuard";

// In-memory, so the limit applies per server instance.
const allow = createRateLimiter(30, 10 * 60_000);

export function proxy(request: NextRequest) {
  if (process.env.DEMO_MODE !== "true") return NextResponse.next();
  const { pathname } = request.nextUrl;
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

export const config = { matcher: "/api/:path*" };
