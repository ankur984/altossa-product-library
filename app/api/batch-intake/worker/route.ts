import { after, NextRequest, NextResponse } from "next/server";
import { recoverNextBatchIntakeWork } from "@/lib/bulk/batchIntakeService";

export const maxDuration = 300;

export async function GET(request: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (!secret || request.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "Unauthorized." }, { status: 401 });
  }
  after(async () => recoverNextBatchIntakeWork());
  return NextResponse.json({ scheduled: true });
}

