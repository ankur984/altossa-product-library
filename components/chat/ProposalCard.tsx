"use client";

import { useState } from "react";
import { useChat } from "@/components/chat/ChatContext";
import { useProject } from "@/components/project/ProjectContext";
import type { ProductProposal } from "@/lib/types";

export function ProposalCard({ proposal, messageId, decision: saved }: { proposal: ProductProposal; messageId: string; decision?: string }) {
  const { projectId } = useProject();
  const { bumpCatalog, markDecided } = useChat();
  const [name, setName] = useState(proposal.name);
  const [brandName, setBrandName] = useState(proposal.brandName ?? "");
  const [busy, setBusy] = useState(false);
  const [reviewed, setDone] = useState(false);
  const [note, setStatus] = useState<string | null>(null);
  // A decision already made stays made, wherever the card is shown again.
  const done = reviewed || Boolean(saved);
  const status = saved ?? note;

  const decide = async (decision: "approve" | "reject", addToPresentation = false) => {
    setBusy(true);
    setStatus(null);
    try {
      const response = await fetch("/api/proposals", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: proposal.token, decision, name, brandName, messageId }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok || data?.status === "failed") throw new Error(data?.error ?? data?.message ?? "Request failed.");
      let message: string = data.message;
      if (addToPresentation && data.product) {
        const added = await fetch(`/api/projects/${projectId}/presentation`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ items: [{ type: "product", id: data.product.id }] }),
        });
        message += added.ok ? " Added to the presentation." : " Could not add it to the presentation.";
      }
      setStatus(message);
      setDone(true);
      markDecided(messageId, proposal.token, message);
      if (decision === "approve") bumpCatalog();
    } catch (error) {
      setStatus((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const input =
    "w-full rounded-lg border border-border bg-background px-2 py-1 text-sm text-foreground outline-none focus:border-accent disabled:opacity-60";
  const button = "rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50";

  return (
    <div className="min-w-0 space-y-2 rounded-lg border border-accent/50 bg-surface p-3">
      <p className="text-[11px] font-medium text-accent">
        {done ? "Reviewed" : "Waiting for your approval"}
      </p>
      <div className="flex min-w-0 gap-3">
        {proposal.imageUrl && (
          // eslint-disable-next-line @next/next/no-img-element -- unapproved remote preview, not stored yet
          <img src={proposal.imageUrl} alt="" referrerPolicy="no-referrer" className="h-20 w-20 shrink-0 rounded-lg bg-white object-contain" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <input aria-label="Product name" className={input} value={name} disabled={busy || done} onChange={(e) => setName(e.target.value)} />
          <input aria-label="Brand" placeholder="Brand" className={input} value={brandName} disabled={busy || done} onChange={(e) => setBrandName(e.target.value)} />
          <a href={proposal.url} target="_blank" rel="noopener noreferrer" className="block truncate text-xs text-muted underline">
            {proposal.url}
          </a>
        </div>
      </div>
      {proposal.flags.length > 0 && (
        <ul className="list-inside list-disc text-xs text-muted">
          {proposal.flags.map((flag) => (
            <li key={flag}>{flag}</li>
          ))}
        </ul>
      )}
      {!done && (
        <div className="flex flex-wrap gap-2">
          <button className={`${button} bg-accent text-accent-foreground hover:bg-accent-hover`} disabled={busy || !name.trim()} onClick={() => decide("approve")}>
            {busy ? "Working…" : "Approve"}
          </button>
          <button className={`${button} border border-accent text-foreground`} disabled={busy || !name.trim()} onClick={() => decide("approve", true)}>
            Approve + add to PPT
          </button>
          <button className={`${button} border border-border text-muted hover:text-foreground`} disabled={busy} onClick={() => decide("reject")}>
            Reject
          </button>
        </div>
      )}
      {status && <p role="status" className="text-xs text-foreground">{status}</p>}
    </div>
  );
}
