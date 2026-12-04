// Review cards are stored with the message that showed them, with what was decided.
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { cardKey } from "@/lib/cardKey";
import type { LinkChoice, ProductProposal } from "@/lib/types";

export interface StoredCards {
  proposals?: ProductProposal[];
  linkChoices?: LinkChoice[];
  decisions?: Record<string, string>;
}

export async function recordDecision(projectId: string, messageId: unknown, token: string, note: string): Promise<void> {
  if (typeof messageId !== "string" || !messageId) return;
  const supabase = getSupabaseAdmin();
  const { data } = await supabase
    .from("messages")
    .select("tool_calls, conversation:conversations!inner(project_id)")
    .eq("id", messageId)
    .eq("conversation.project_id", projectId)
    .maybeSingle();
  if (!data) return;
  const cards = (data.tool_calls ?? {}) as StoredCards;
  await supabase
    .from("messages")
    .update({ tool_calls: { ...cards, decisions: { ...cards.decisions, [cardKey(token)]: note } } })
    .eq("id", messageId);
}
