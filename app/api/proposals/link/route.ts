import { NextRequest, NextResponse } from "next/server";
import { readLinkChoice } from "@/lib/linkTriage";
import { saveLinkChoice } from "@/lib/linkSave";
import { recordDecision } from "@/lib/chat/cards";
import { destinationsFor, type Destination } from "@/lib/linkKinds";

export const maxDuration = 60;

/** Saves a pasted non-product link, only to the section the person picked. */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const destination = body?.destination as Destination | "skip" | undefined;
  if (typeof body?.token !== "string" || !destination) {
    return NextResponse.json({ error: "token and destination are required" }, { status: 400 });
  }
  try {
    const choice = readLinkChoice(body.token);
    if (!choice) return NextResponse.json({ error: "This card expired. Paste the link again." }, { status: 410 });
    if (destination === "skip") {
      await recordDecision(choice.projectId, body.messageId, body.token, "Skipped. Nothing was saved.");
      return NextResponse.json({ ok: true, message: "Skipped. Nothing was saved." });
    }
    if (destination === "catalogue" || !destinationsFor(choice.pageType).includes(destination)) {
      return NextResponse.json({ error: "That destination is not available for this link." }, { status: 400 });
    }
    const name = typeof body.name === "string" && body.name.trim() ? body.name.trim().slice(0, 200) : choice.name;
    const result = await saveLinkChoice(choice, destination, name);
    if (result.ok) await recordDecision(choice.projectId, body.messageId, body.token, result.message);
    return NextResponse.json(result, { status: result.ok ? 200 : 500 });
  } catch (error) {
    console.error("saving link failed", error);
    return NextResponse.json({ error: "Could not save. Please try again." }, { status: 500 });
  }
}
