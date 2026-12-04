import { after, NextRequest, NextResponse } from "next/server";
import {
  createBatchIntake,
  listBatchIntakes,
  processBatchIntakeRun,
} from "@/lib/bulk/batchIntakeService";

export const maxDuration = 300;

function messageOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (/batch_intake_|schema cache|relation .* does not exist/i.test(message)) {
    return "Batch Intake database schema is not current. Apply migrations 0020 through 0025 in order, then retry.";
  }
  return message;
}

export async function GET(request: NextRequest) {
  const projectId = request.nextUrl.searchParams.get("projectId")?.trim();
  if (!projectId) return NextResponse.json({ error: "Missing projectId." }, { status: 400 });
  try {
    return NextResponse.json({ runs: await listBatchIntakes(projectId) });
  } catch (error) {
    return NextResponse.json({ error: messageOf(error) }, { status: 500 });
  }
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  if (typeof body?.projectId !== "string" || !body.projectId.trim()) {
    return NextResponse.json({ error: "Missing projectId." }, { status: 400 });
  }
  if (typeof body?.urls !== "string") {
    return NextResponse.json({ error: "Paste a list of URLs to start Batch Intake." }, { status: 400 });
  }
  try {
    const result = await createBatchIntake({
      projectId: body.projectId,
      name: typeof body.name === "string" ? body.name : "",
      text: body.urls,
    });
    after(async () => processBatchIntakeRun(result.run.id as string));
    return NextResponse.json(result, { status: 202 });
  } catch (error) {
    return NextResponse.json({ error: messageOf(error) }, { status: 400 });
  }
}
