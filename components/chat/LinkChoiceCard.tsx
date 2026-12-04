"use client";

import { useState } from "react";
import { useChat } from "@/components/chat/ChatContext";
import type { LinkChoice } from "@/lib/types";
import { listingCommand } from "@/lib/listingRequest";

export function LinkChoiceCard({ choice, messageId, decision: saved }: { choice: LinkChoice; messageId: string; decision?: string }) {
  const { bumpCatalog, sendMessage, markDecided } = useChat();
  const [name, setName] = useState(choice.name);
  const [busy, setBusy] = useState(false);
  const [reviewed, setDone] = useState(false);
  const [note, setStatus] = useState<string | null>(null);
  const done = reviewed || Boolean(saved);
  const status = saved ?? note;

  const pick = async (destination: string) => {
    setStatus(null);
    if (destination === "products") {
      // Leaves the card open, so the page can still be saved to a section.
      await sendMessage(listingCommand(choice.url, { from: choice.from, brand: choice.brand }));
      return;
    }
    if (destination === "catalogue") {
      setDone(true);
      await sendMessage(`Import the full catalogue from ${choice.url}`);
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/proposals/link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token: choice.token, destination, name, messageId }),
      });
      const data = await response.json().catch(() => null);
      if (!response.ok) throw new Error(data?.error ?? data?.message ?? "Request failed.");
      setStatus(data.message);
      setDone(true);
      markDecided(messageId, choice.token, data.message);
      bumpCatalog();
    } catch (error) {
      setStatus((error as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const button = "rounded-md px-3 py-1.5 text-xs font-medium transition-colors disabled:opacity-50";

  return (
    <div className="min-w-0 space-y-2 rounded-lg border border-accent/50 bg-surface p-3">
      <p className="text-[11px] font-medium text-accent">{done ? "Reviewed" : "Where should this go?"}</p>
      <p className="text-xs text-muted">This looks like {choice.pageLabel}.</p>
      <div className="flex min-w-0 gap-3">
        {choice.imageUrl && (
          // eslint-disable-next-line @next/next/no-img-element -- unapproved remote preview, not stored yet
          <img src={choice.imageUrl} alt="" referrerPolicy="no-referrer" className="h-16 w-16 shrink-0 rounded-lg bg-white object-cover" />
        )}
        <div className="min-w-0 flex-1 space-y-1">
          <input
            aria-label="Name"
            className="w-full rounded-lg border border-border bg-background px-2 py-1 text-sm text-foreground outline-none focus:border-accent disabled:opacity-60"
            value={name}
            disabled={busy || done}
            onChange={(e) => setName(e.target.value)}
          />
          <a href={choice.url} target="_blank" rel="noopener noreferrer" className="block truncate text-xs text-muted underline">
            {choice.url}
          </a>
        </div>
      </div>
      {choice.summary && <p className="line-clamp-2 text-xs text-muted">{choice.summary}</p>}
      {choice.note && <p className="text-xs text-foreground">{choice.note}</p>}
      {!done && (
        <div className="flex flex-wrap gap-2">
          {choice.options.map((option) => (
            <button
              key={option.id}
              className={`${button} ${option.recommended ? "bg-accent text-accent-foreground hover:bg-accent-hover" : "border border-border text-foreground"}`}
              disabled={busy || !name.trim()}
              onClick={() => pick(option.id)}
            >
              {option.label}
            </button>
          ))}
          <button
            className={`${button} border border-border text-muted hover:text-foreground`}
            disabled={busy}
            onClick={() => (choice.from ? setDone(true) : pick("skip"))}
          >
            Skip
          </button>
        </div>
      )}
      {status && <p role="status" className="text-xs text-foreground">{status}</p>}
    </div>
  );
}
