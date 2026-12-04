"use client";

import type { ChatMessageVM } from "@/components/chat/ChatContext";
import { BulkProgressCard } from "@/components/chat/BulkProgressCard";
import { ChatProductCard } from "@/components/chat/ChatProductCard";
import { InspirationChatCard } from "@/components/chat/InspirationChatCard";
import { ProposalCard } from "@/components/chat/ProposalCard";
import { LinkChoiceCard } from "@/components/chat/LinkChoiceCard";
import { useChat } from "@/components/chat/ChatContext";
import { cardKey } from "@/lib/cardKey";
import { LinkifiedText } from "@/components/chat/LinkifiedText";
import type { Product } from "@/lib/types";

export function MessageBubble({
  message,
  onOpenProduct,
}: {
  message: ChatMessageVM;
  onOpenProduct: (p: Product) => void;
}) {
  const isUser = message.role === "user";
  const { sendMessage, editMessage } = useChat();
  const action = "rounded-md border border-border px-2 py-0.5 text-[11px] text-muted hover:text-foreground";

  if (message.pending) {
    return (
      <div className="flex justify-start">
        <div className="flex items-center gap-1 rounded-lg bg-surface px-4 py-3">
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted [animation-delay:-0.2s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted [animation-delay:-0.1s]" />
          <span className="h-1.5 w-1.5 animate-bounce rounded-full bg-muted" />
        </div>
      </div>
    );
  }

  return (
    <div className={`flex w-full min-w-0 ${isUser ? "justify-end" : "justify-start"}`}>
      <div className={`min-w-0 max-w-[88%] space-y-2 ${isUser ? "items-end" : "items-start"}`}>
        {message.bulk && (
          <BulkProgressCard
            total={message.bulk.total}
            lines={message.bulk.lines}
            inProgress={message.bulk.inProgress}
            failedUrls={message.bulk.failedUrls}
          />
        )}
        {Boolean(message.content) && (
          <div
            className={`min-w-0 overflow-hidden whitespace-pre-wrap break-words rounded-lg px-4 py-2.5 text-sm leading-relaxed [overflow-wrap:anywhere] ${
              isUser ? "bg-accent text-accent-foreground" : "bg-surface text-foreground"
            }`}
          >
            <LinkifiedText text={message.content} isUser={isUser} />
          </div>
        )}
        {isUser && (
          <div className="flex justify-end gap-1.5">
            <button type="button" className={action} onClick={() => sendMessage(message.content)} title="Send this message again">
              Retry
            </button>
            <button type="button" className={action} onClick={() => editMessage(message.content)} title="Edit and send again">
              Edit
            </button>
          </div>
        )}
        {message.failed && <p className="text-[11px] text-danger">No complete reply. Use Retry or Edit on your message.</p>}
        {message.proposals?.map((proposal) => (
          <ProposalCard key={proposal.token} proposal={proposal} messageId={message.id} decision={message.decisions?.[cardKey(proposal.token)]} />
        ))}
        {message.linkChoices?.map((choice) => (
          <LinkChoiceCard key={choice.token} choice={choice} messageId={message.id} decision={message.decisions?.[cardKey(choice.token)]} />
        ))}
        {Boolean(message.products?.length || message.inspirations?.length) && (
          <div className="flex min-w-0 flex-col gap-2">
            {message.products?.map((p) => (
              <ChatProductCard key={p.id} product={p} onOpen={onOpenProduct} />
            ))}
            {message.inspirations?.map((i) => (
              <InspirationChatCard key={i.id} item={i} />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
