import { NextRequest } from "next/server";
import { streamText, isStepCount, type LanguageModel } from "ai";
import { createGroq } from "@ai-sdk/groq";
import { config } from "@/lib/config";
import {
  getGroqKeyManager,
  classifyGroqError,
  groqRetryAfterMilliseconds,
} from "@/lib/groq/keyManager";
import { buildChatTools, type ToolCtx } from "@/lib/chat/tools";
import {
  getLastShownProductIds,
  getOrCreateConversation,
  getPreferences,
  getRecentMemoryItems,
  getRecentMessages,
  getSummary,
  maybeSummarizeConversation,
  saveMessage,
  updateLastShownProducts,
} from "@/lib/chat/memory";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { missingProjectIdResponse } from "@/lib/http";
import { extractAllUrls } from "@/lib/bulk/urlExtract";
import { processBulkUrls } from "@/lib/bulk/pipeline";
import { reconcileBulkSummary } from "@/lib/bulk/reconcile";
import { describeResult, getFailedUrls, importReport, uiStatus } from "@/lib/bulk/report";
import { findListingProducts } from "@/lib/listingProducts";
import { LISTING_BATCH, parseListingCommand, type ListingRequest } from "@/lib/listingRequest";
import { createToken } from "@/lib/approvalToken";
import { isImportable, triageLink } from "@/lib/linkTriage";
import { proposeProduct } from "@/lib/proposals";
import { classifyUrl } from "@/lib/linkRouter";
import { saveInspirationUrl } from "@/lib/inspiration";
import type { Inspiration, LinkChoice, Product, ProductProposal } from "@/lib/types";

const SYSTEM_PROMPT = `You are the Altossa Product Library assistant, an interior-design research assistant with direct access to a product catalogue and an Inspiration library.

Style: short, confident, concise replies. No long explanations, no unnecessary confirmations, no filler. Talk like a knowledgeable design consultant, not a chatbot.

Behavior:
- If the user's message contains a URL, call save_link on it - don't try to guess the platform yourself (save_link detects it). Product pages are NOT saved by this: the user gets a review card and must approve it. Never say a product was added or saved unless it already was; mention what needs checking.
- save_link routes automatically: product pages go to the catalogue, Pinterest/Instagram links go to the Inspiration library. If extraction was limited (e.g. a platform blocked access), say so briefly - never pretend it fully worked.
- If the user asks to "add all products from [brand]", "import [brand]'s catalogue", or anything that means bulk-importing an entire brand, call add_brand_catalogue with the brand's homepage URL and name. Never use save_link for this - it only handles single pages. The catalogue crawler discovers product URLs first, processes in controlled batches, and reports actual counts; do not claim all products were added if work remains.
- If asked to find/research products, call search_catalog first. Only call web_research if the catalogue doesn't have enough. Don't import every result you find - only save_link the specific products worth adding, and say so briefly.
- Only use save_link for an individual product detail page (names and shows a single specific item). NEVER use save_link for a category/collection page, a brand homepage, or a search-results page - it has no reliable single name+image pairing. For brand homepages, use add_brand_catalogue instead. If web_research only turns up listing pages, run a more specific query (brand + model name) or just describe the findings in text without saving anything.
- After research/ingestion, briefly name what you did (e.g. which products/inspiration you added vs. which you only found) - never just say "Done."
- When the user refers to earlier products ("the second one", "more like that"), use the "Previously shown products" list below to resolve the reference - don't ask them to repeat themselves.
- Use remember_preference when the client states a durable preference (favorite brand, style, budget). Use recall_memory when the client references something from an earlier session that isn't already in your context below - don't ask them to repeat information you can look up.
- Links that are not a single product (brand sites, listings, maker directories, galleries, articles) are not saved automatically: a card asks the user where to put them. Say that briefly.
- Never say anything is queued, processing or being imported in the background: all work finishes before you reply. If a tool added nothing, say so and why.
- Never invent product data - only state what tools returned.`;

function requestsBrandCatalogue(message: string): boolean {
  return (
    /\b(?:all|every|entire|whole|complete|full|everything)\b[\s\S]{0,60}\b(?:products?|catalog(?:ue)?|range|collection)\b/i.test(message) ||
    /\b(?:import|add|get|fetch)\b[\s\S]{0,50}\b(?:catalog(?:ue)?|full range|entire range)\b/i.test(message)
  );
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  const message = body?.message;
  if (!message || typeof message !== "string") {
    return new Response(JSON.stringify({ error: "message is required" }), { status: 400 });
  }
  const projectId = body?.projectId;
  if (!projectId || typeof projectId !== "string") {
    return missingProjectIdResponse();
  }

  const conversation = await getOrCreateConversation(projectId, body?.conversationId);
  if (!conversation) {
    return new Response(JSON.stringify({ error: "Could not open conversation" }), { status: 500 });
  }

  await saveMessage(conversation.id as string, "user", message);

  const listing = parseListingCommand(message);
  if (listing) return handleListing({ projectId, conversation, listing, encoder: new TextEncoder() });

  // Two or more URLs in one message go through the dedicated bulk pipeline
  // instead of the LLM's tool-calling loop - reliable (every URL gets
  // processed and reported, none silently dropped by a step-count budget),
  // faster (no per-URL LLM round-trip to decide to call a tool), and skips
  // building conversation-history/memory context the bulk path never uses.
  const bulkUrls = extractAllUrls(message);
  const brandCatalogueIntent = requestsBrandCatalogue(message);
  if (brandCatalogueIntent && bulkUrls.length === 0) {
    const bareDomain = message.match(/(?:https?:\/\/)?(?:www\.)?(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?:\/[^\s]*)?/i)?.[0];
    if (bareDomain) {
      const url = /^https?:\/\//i.test(bareDomain) ? bareDomain : `https://${bareDomain}`;
      try {
        new URL(url);
        bulkUrls.push(url);
      } catch {
        // Leave malformed domain-like text to the normal chat flow.
      }
    }
  }
  const encoder = new TextEncoder();

  const demo = process.env.DEMO_MODE === "true";
  if (brandCatalogueIntent && bulkUrls.length >= 1 && !demo) {
    // A directory, gallery or article is not a catalogue, even when asked to import it.
    const single = bulkUrls.length === 1 ? await triageLink(projectId, bulkUrls[0]).catch(() => null) : null;
    if (!(single?.kind === "choice" && !isImportable(single.pageType))) {
      return handleBulkUrls({ projectId, conversation, bulkUrls, encoder });
    }
  }
  // Pasted links are handled by fixed rules, so they still work if the chat model is down,
  // and no product reaches the catalogue without approval.
  if (bulkUrls.length >= 1) {
    return handleLinkReview({ projectId, conversation, urls: bulkUrls, encoder });
  }

  const [recent, summary, prefs, memoryItems, lastShownIds] = await Promise.all([
    getRecentMessages(conversation.id as string),
    getSummary(conversation.id as string),
    getPreferences(projectId),
    getRecentMemoryItems(projectId),
    getLastShownProductIds(conversation.id as string),
  ]);

  let lastShownLine = "";
  if (lastShownIds.length > 0) {
    const supabase = getSupabaseAdmin();
    const { data: shown } = await supabase
      .from("products")
      .select("id,name,brand:brands(name)")
      .in("id", lastShownIds);
    if (shown && shown.length > 0) {
      const ordered = lastShownIds
        .map((id) => shown.find((s) => s.id === id))
        .filter(Boolean) as typeof shown;
      lastShownLine = `\n\nPreviously shown products, in order:\n${ordered
        .map((p, i) => {
          const row = p as unknown as { id: string; name: string; brand: { name: string }[] | { name: string } | null };
          const brandName = Array.isArray(row.brand) ? row.brand[0]?.name : row.brand?.name;
          return `${i + 1}. ${row.name}${brandName ? ` by ${brandName}` : ""} (id: ${row.id})`;
        })
        .join("\n")}`;
    }
  }

  const prefsLine =
    Object.keys(prefs).length > 0
      ? `\n\nKnown client preferences:\n${Object.entries(prefs)
          .map(([k, v]) => `- ${k}: ${v}`)
          .join("\n")}`
      : "";

  const memoryLine =
    memoryItems.length > 0
      ? `\n\nOther things learned about the client:\n${memoryItems.map((m) => `- ${m.content}`).join("\n")}`
      : "";

  const summaryLine = summary ? `\n\nConversation summary so far:\n${summary}` : "";

  const system = `${SYSTEM_PROMPT}${summaryLine}${prefsLine}${memoryLine}${lastShownLine}`;
  const history = recent.map((m) => ({ role: m.role as "user" | "assistant", content: m.content }));

  const ctx: ToolCtx = {
    projectId,
    shownProducts: [],
    shownInspirations: [],
    proposals: [],
    linkChoices: [],
    conversationId: conversation.id as string,
  };

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      send("meta", { conversationId: conversation.id });

      let fullText = "";
      try {
        fullText = await streamWithRetry(system, [...history, { role: "user", content: message }], ctx, (delta) => {
          fullText += delta;
          send("delta", { text: delta });
        });
      } catch (err) {
        console.error("chat failed", err);
        fullText = "The AI service is unavailable right now. Nothing was changed. Please try again, or paste a product link.";
        send("delta", { text: fullText });
      }

      // After an import, report exactly what was written rather than the model's wording.
      fullText = ctx.importReport ?? fullText.trim();
      if (!fullText) {
        fullText = ctx.shownProducts.length || ctx.shownInspirations.length
          ? `Found: ${[...ctx.shownProducts.map((p) => p.name), ...ctx.shownInspirations.map((i) => i.title ?? "inspiration")].join(", ")}.`
          : "No results for that.";
        send("delta", { text: fullText });
      }

      const productIds = ctx.shownProducts.map((p) => p.id);
      const inspirationIds = ctx.shownInspirations.map((i) => i.id);
      const messageId = await saveMessage(conversation.id as string, "assistant", fullText, productIds, inspirationIds, {
        proposals: ctx.proposals,
        linkChoices: ctx.linkChoices,
      });
      if (productIds.length > 0) {
        await updateLastShownProducts(conversation.id as string, productIds);
      }
      await maybeSummarizeConversation(projectId, conversation.id as string).catch(() => {});

      send("done", {
        conversationId: conversation.id,
        reply: fullText,
        products: ctx.shownProducts.slice(0, 8),
        inspirations: ctx.shownInspirations.slice(0, 8),
        proposals: ctx.proposals,
        linkChoices: ctx.linkChoices,
        messageId,
      });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

/** Reads the next few products linked from a listing and shows a review card for each. */
async function handleListing({
  projectId,
  conversation,
  listing,
  encoder,
}: {
  projectId: string;
  conversation: NonNullable<Awaited<ReturnType<typeof getOrCreateConversation>>>;
  listing: ListingRequest;
  encoder: TextEncoder;
}): Promise<Response> {
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      send("meta", { conversationId: conversation.id });
      const proposals: ProductProposal[] = [];
      const linkChoices: LinkChoice[] = [];
      let reply: string;
      try {
        const links = await findListingProducts(listing.url);
        const batch = links.slice(listing.from - 1, listing.from - 1 + LISTING_BATCH);
        const results = await Promise.all(batch.map((url) => proposeProduct(projectId, url, listing.brand)));
        for (const result of results) if (result.ok) proposals.push(result.proposal);
        const failed = results.length - proposals.length;
        const next = listing.from + batch.length;
        if (!links.length) {
          reply = "I found no product links in that page. It may load them with JavaScript. Paste a product link directly.";
        } else if (!batch.length) {
          reply = `That page has ${links.length} product links; there are no more to show.`;
        } else {
          reply = `Found ${links.length} product links. Here are ${listing.from}-${next - 1}. Nothing is saved yet - approve the ones you want.`;
          if (failed) reply += ` ${failed} could not be read.`;
        }
        if (next <= links.length) {
          linkChoices.push({
            token: createToken({ type: "more", projectId, url: listing.url, next }, process.env.APPROVAL_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || ""),
            url: listing.url,
            name: listing.brand ?? "More products",
            summary: `${links.length - next + 1} more on this page.`,
            pageLabel: "a listing with more products",
            imageUrl: null,
            note: null,
            options: [{ id: "products", label: `Show next ${Math.min(LISTING_BATCH, links.length - next + 1)}`, recommended: true }],
            from: next,
            brand: listing.brand,
          });
        }
      } catch (err) {
        console.error("listing failed", err);
        reply = `Couldn't read ${listing.url}. Nothing was saved.`;
      }
      send("delta", { text: reply });
      const messageId = await saveMessage(conversation.id as string, "assistant", reply, [], [], { proposals, linkChoices });
      send("done", { conversationId: conversation.id, reply, products: [], inspirations: [], proposals, linkChoices, messageId });
      controller.close();
    },
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive" },
  });
}

const MAX_REVIEW_LINKS = 5;

async function handleLinkReview({
  projectId,
  conversation,
  urls,
  encoder,
}: {
  projectId: string;
  conversation: NonNullable<Awaited<ReturnType<typeof getOrCreateConversation>>>;
  urls: string[];
  encoder: TextEncoder;
}): Promise<Response> {
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      send("meta", { conversationId: conversation.id });

      const proposals: ProductProposal[] = [];
      const linkChoices: LinkChoice[] = [];
      const inspirations: Inspiration[] = [];
      const notes: string[] = [];
      for (const url of urls.slice(0, MAX_REVIEW_LINKS)) {
        try {
          const type = classifyUrl(url);
          if (type === "product") {
            const triage = await triageLink(projectId, url).catch(() => null);
            if (triage?.kind === "choice") {
              linkChoices.push(triage.choice);
              notes.push(`${triage.choice.url} is ${triage.choice.pageLabel}, not a single product. Choose where it should go below. Nothing is saved yet.`);
              continue;
            }
            const result = await proposeProduct(projectId, triage?.url ?? url);
            if (result.ok) proposals.push(result.proposal);
            else notes.push(result.message);
          } else {
            const result = await saveInspirationUrl(projectId, url, type);
            if (result.inspiration) inspirations.push(result.inspiration);
            notes.push(result.message);
          }
        } catch (err) {
          console.error("link review failed", err);
          notes.push(`Couldn't process ${url}.`);
        }
      }
      if (urls.length > MAX_REVIEW_LINKS) {
        notes.push(`Only the first ${MAX_REVIEW_LINKS} links were read. Send the other ${urls.length - MAX_REVIEW_LINKS} separately.`);
      }
      if (proposals.length) {
        notes.unshift(`I read ${proposals.length} product page${proposals.length === 1 ? "" : "s"}. Nothing is saved yet - check the details below, then approve or reject.`);
      }
      const reply = notes.join("\n");
      send("delta", { text: reply });
      const messageId = await saveMessage(conversation.id as string, "assistant", reply, [], inspirations.map((i) => i.id), { proposals, linkChoices });
      send("done", { conversationId: conversation.id, reply, products: [], inspirations, proposals, linkChoices, messageId });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

/**
 * Handles a message that's mostly/entirely pasted links: runs the bulk
 * ingestion pipeline directly (no LLM orchestration) and streams the same
 * meta/delta/done SSE protocol the normal chat path uses, so the frontend
 * needs no special handling for this case.
 */
async function handleBulkUrls({
  projectId,
  conversation,
  bulkUrls,
  encoder,
}: {
  projectId: string;
  conversation: Awaited<ReturnType<typeof getOrCreateConversation>>;
  bulkUrls: string[];
  encoder: TextEncoder;
}): Promise<Response> {
  const stream = new ReadableStream({
    async start(controller) {
      const send = (event: string, data: unknown) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      send("meta", { conversationId: conversation?.id });
      send("bulk_start", { total: bulkUrls.length });

      const bulkSummaryRaw = await processBulkUrls(
        projectId,
        bulkUrls,
        (r) => {
          send("bulk_progress", { text: describeResult(r), status: uiStatus(r.status) });
          for (const d of r.discovered ?? []) {
            send("bulk_progress", { text: describeResult(d, "  ↳ "), status: uiStatus(d.status) });
          }
        },
        (_url, text) => {
          send("bulk_progress", { text, status: "pending" });
        }
      );

      // Verify every claimed write against the database before telling the
      // user anything was saved - the response must describe what's
      // actually persisted, not just what each step believed it did.
      const bulkSummary = await reconcileBulkSummary(projectId, bulkSummaryRaw);

      const shownProducts: Product[] = [];
      const shownInspirations: Inspiration[] = [];
      for (const r of bulkSummary.results) {
        if (r.status === "product_created" && r.product) shownProducts.push(r.product);
        if ((r.status === "manufacturer_saved" || r.status === "inspiration_saved") && r.inspiration) {
          shownInspirations.push(r.inspiration);
        }
        for (const d of r.discovered ?? []) {
          if (d.status === "product_created" && d.product) shownProducts.push(d.product);
        }
      }

      const summaryText = importReport(bulkSummary);
      const failedUrls = getFailedUrls(bulkSummary);
      send("delta", { text: summaryText });

      const productIds = shownProducts.map((p) => p.id);
      const inspirationIds = shownInspirations.map((i) => i.id);
      await saveMessage(conversation.id as string, "assistant", summaryText, productIds, inspirationIds);
      if (productIds.length > 0) {
        await updateLastShownProducts(conversation.id as string, productIds);
      }
      await maybeSummarizeConversation(projectId, conversation.id as string).catch(() => {});

      send("done", {
        conversationId: conversation?.id,
        reply: summaryText,
        products: shownProducts.slice(0, 8),
        inspirations: shownInspirations.slice(0, 8),
        failedUrls,
      });
      controller.close();
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}

/**
 * Starts a streaming generation, rotating Groq keys if the connection
 * itself fails (bad/rate-limited key) before any text has reached the
 * client. Once streaming begins, a mid-stream failure just ends the
 * response rather than retrying - nothing has been sent back to retry
 * cleanly, matching how ChatGPT/Claude surface a provider hiccup.
 */
async function streamWithRetry(
  system: string,
  messages: { role: "user" | "assistant"; content: string }[],
  ctx: ToolCtx,
  onDelta: (text: string) => void
): Promise<string> {
  const manager = getGroqKeyManager();
  const attempts = Math.max(1, Math.min(4, manager.size()));
  let lastErr: unknown;

  for (let i = 0; i < attempts; i++) {
    const { key, index } = manager.acquire();
    const provider = createGroq({ apiKey: key });
    const model: LanguageModel = provider(config.groq.textModel);

    const result = streamText({
      model,
      system,
      messages,
      tools: buildChatTools(ctx),
      stopWhen: isStepCount(9),
    });

    const iterator = result.textStream[Symbol.asyncIterator]();
    let first: IteratorResult<string>;
    try {
      first = await iterator.next();
    } catch (err) {
      lastErr = err;
      const kind = classifyGroqError(err);
      manager.reportFailure(index, kind, groqRetryAfterMilliseconds(err) ?? undefined);
      if (kind === "other") throw err;
      continue;
    }

    manager.reportSuccess(index);
    let text = "";
    if (!first.done) {
      text += first.value;
      onDelta(first.value);
    }
    try {
      while (true) {
        const next = await iterator.next();
        if (next.done) break;
        text += next.value;
        onDelta(next.value);
      }
    } catch {
      // Mid-stream failure after a successful start - stop here rather
      // than retrying into a second, overlapping generation.
    }
    return text;
  }

  throw lastErr;
}
