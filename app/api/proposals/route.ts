import { NextRequest, NextResponse } from "next/server";
import { ingestProductUrl } from "@/lib/ingest";
import { readProposal } from "@/lib/proposals";
import { logActivity } from "@/lib/products";
import { recordDecision } from "@/lib/chat/cards";

export const maxDuration = 120;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, 200) : null;
}

/** Where a product proposed in chat gets written: only after a person decides. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const decision = body?.decision;
  if (typeof body?.token !== "string" || (decision !== "approve" && decision !== "reject")) {
    return NextResponse.json({ error: "token and decision are required" }, { status: 400 });
  }
  try {
    const proposal = readProposal(body.token);
    if (!proposal) {
      return NextResponse.json({ error: "This review expired. Paste the link again." }, { status: 410 });
    }
    const { projectId, url, data } = proposal;
    if (decision === "reject") {
      await logActivity("proposal_rejected", "product", undefined, { project_id: projectId, source_url: url });
      await recordDecision(projectId, body.messageId, body.token, "Rejected. Nothing was saved.");
      return NextResponse.json({ status: "rejected", product: null, message: "Rejected. Nothing was saved." });
    }
    const edits = { name: text(body.name) ?? data.name, brandName: text(body.brandName) ?? data.brandName };
    const result = await ingestProductUrl(projectId, url, null, undefined, [], { ...data, ...edits });
    await logActivity("proposal_approved", "product", result.product?.id, {
      project_id: projectId,
      source_url: url,
      outcome: result.status,
      edited: edits.name !== data.name || edits.brandName !== data.brandName,
    });
    if (result.status !== "failed") await recordDecision(projectId, body.messageId, body.token, result.message);
    return NextResponse.json(result);
  } catch (error) {
    console.error("approval failed", error);
    return NextResponse.json({ error: "Could not save. Please try again." }, { status: 500 });
  }
}
