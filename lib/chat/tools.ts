import { tool } from "ai";
import { z } from "zod";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { listProducts } from "@/lib/products";
import { proposeProduct } from "@/lib/proposals";
import { saveInspirationUrl } from "@/lib/inspiration";
import { classifyUrl } from "@/lib/linkRouter";
import { tavilySearch } from "@/lib/tavily";
import { searchMemory } from "@/lib/chat/memory";
import { processBulkUrls } from "@/lib/bulk/pipeline";
import { reconcileBulkSummary } from "@/lib/bulk/reconcile";
import { importReport } from "@/lib/bulk/report";
import { isImportable, triageLink } from "@/lib/linkTriage";
import type { Inspiration, LinkChoice, Product, ProductProposal } from "@/lib/types";

export interface ToolCtx {
  projectId: string;
  shownProducts: Product[];
  shownInspirations: Inspiration[];
  proposals: ProductProposal[];
  linkChoices: LinkChoice[];
  /** Set by an import; replaces the model's own account of what happened. */
  importReport?: string;
  conversationId: string;
}

function primaryImageUrl(p: Product): string | null {
  const img = p.images?.find((i) => i.is_primary && i.status === "stored") ?? p.images?.[0];
  return img?.status === "stored" ? img.public_url ?? null : null;
}

function summarizeProduct(p: Product) {
  return {
    id: p.id,
    name: p.name,
    brand: p.brand?.name ?? null,
    category: p.category?.name ?? null,
    hasImage: Boolean(primaryImageUrl(p)),
    sourceUrl: p.source_url,
  };
}

function summarizeInspiration(i: Inspiration) {
  return {
    id: i.id,
    title: i.title,
    platform: i.platform,
    hasImage: i.image_status === "stored",
    sourceUrl: i.source_url,
  };
}

function pushShown(ctx: ToolCtx, products: Product[]) {
  for (const p of products) {
    if (!ctx.shownProducts.find((existing) => existing.id === p.id)) ctx.shownProducts.push(p);
  }
}

function pushShownInspiration(ctx: ToolCtx, items: Inspiration[]) {
  for (const i of items) {
    if (!ctx.shownInspirations.find((existing) => existing.id === i.id)) ctx.shownInspirations.push(i);
  }
}

export function buildChatTools(ctx: ToolCtx) {
  const tools = {
    search_catalog: tool({
      description:
        "Search the ACTIVE PROJECT's product catalogue by name, description, category or brand. Always try this before researching the web.",
      inputSchema: z.object({
        query: z.string().describe("Free-text search, e.g. 'Italian lounge chair'"),
        categorySlug: z
          .string()
          .nullable()
          .describe(
            "One of: sofas, armchairs, lounge-chairs, dining-chairs, desks, tables, dining-tables, consoles, coffee-tables, side-tables, beds, lighting, accessories, rugs, storage, outdoor, other"
          ),
        brandSlug: z.string().nullable().describe("Filter by brand slug if known"),
        limit: z.number().int().min(1).max(12).default(6),
      }),
      execute: async ({ query, categorySlug, brandSlug, limit }) => {
        const { products, total } = await listProducts({
          projectId: ctx.projectId,
          q: query,
          categorySlug: categorySlug ?? undefined,
          brandSlug: brandSlug ?? undefined,
          limit,
        });
        pushShown(ctx, products);
        return { total, results: products.map(summarizeProduct) };
      },
    }),

    save_link: tool({
      description:
        "Handles ANY URL the client pastes - a product page, a Pinterest pin/board, an Instagram post/reel, or a brand site. Automatically detects the link type and routes it correctly: product pages are read and shown to the user for approval (NOT saved yet); other pages (brand sites, listings, maker directories, galleries, articles) show a card asking where to save them; Pinterest/Instagram links go to its Inspiration library. Use this for every URL - don't try to guess the platform yourself.",
      inputSchema: z.object({ url: z.string().describe("The URL the client shared") }),
      execute: async ({ url }) => {
        const linkType = classifyUrl(url);

        if (linkType === "pinterest" || linkType === "instagram") {
          const result = await saveInspirationUrl(ctx.projectId, url, linkType);
          if (result.inspiration) pushShownInspiration(ctx, [result.inspiration]);
          return {
            linkType,
            status: result.status,
            message: result.message,
            inspiration: result.inspiration ? summarizeInspiration(result.inspiration) : null,
          };
        }

        const triage = await triageLink(ctx.projectId, url).catch(() => null);
        if (triage?.kind === "choice") {
          ctx.linkChoices.push(triage.choice);
          return {
            linkType: triage.pageType,
            status: "awaiting_choice",
            message: `NOT saved. This is ${triage.choice.pageLabel}. A card asks the user where to save it.`,
          };
        }

        const result = await proposeProduct(ctx.projectId, triage?.url ?? url);
        if (!result.ok) return { linkType: "product", status: "failed", message: result.message };
        ctx.proposals.push(result.proposal);
        const { name, brandName, flags } = result.proposal;
        return {
          linkType: "product",
          status: "awaiting_approval",
          message: "NOT saved. A review card is shown; it is saved only if the user approves it.",
          product: { name, brandName, flags },
        };
      },
    }),

    save_inspiration_explicit: tool({
      description:
        "Save a URL to the active project's Inspiration library specifically (not the product catalogue), even if it's a manufacturer/brand link. Use only when the client explicitly asks to save something as inspiration rather than as a catalogue product.",
      inputSchema: z.object({ url: z.string() }),
      execute: async ({ url }) => {
        const result = await saveInspirationUrl(ctx.projectId, url);
        if (result.inspiration) pushShownInspiration(ctx, [result.inspiration]);
        return {
          status: result.status,
          message: result.message,
          inspiration: result.inspiration ? summarizeInspiration(result.inspiration) : null,
        };
      },
    }),

    web_research: tool({
      description:
        "Search the public web for brands or products that are not already in the active project's catalogue. Use only when the catalogue search didn't return enough results, or the user asked about a brand/topic directly.",
      inputSchema: z.object({
        query: z.string(),
        maxResults: z.number().int().min(1).max(10).default(6),
      }),
      execute: async ({ query, maxResults }) => {
        const res = await tavilySearch(query, { maxResults });
        return {
          results: res.results.map((r) => ({
            title: r.title,
            url: r.url,
            snippet: r.content.slice(0, 280),
          })),
        };
      },
    }),

    list_brands: tool({
      description: "List brands already in the active project's catalogue, with how many products each has.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(50).default(25) }),
      execute: async ({ limit }) => {
        const supabase = getSupabaseAdmin();
        const { data } = await supabase
          .rpc("brands_with_counts_for_project", { p_project_id: ctx.projectId })
          .order("name", { ascending: true })
          .limit(limit);
        return { brands: (data ?? []).map((b: { name: string; slug: string; product_count: number }) => b) };
      },
    }),

    remember_preference: tool({
      description:
        "Persist a short fact about the client's taste or preferences (e.g. favorite brands, styles, budget range) for this project so future conversations in it can use it. Keep keys short and stable, e.g. 'style_preference'.",
      inputSchema: z.object({ key: z.string(), value: z.string() }),
      execute: async ({ key, value }) => {
        const supabase = getSupabaseAdmin();
        await supabase
          .from("assistant_memory")
          .upsert(
            { project_id: ctx.projectId, key, value, updated_at: new Date().toISOString() },
            { onConflict: "project_id,key" }
          );
        return { ok: true };
      },
    }),

    recall_memory: tool({
      description:
        "Search this project's earlier conversations and saved long-term facts for something relevant to what the client is asking now - e.g. a brand or preference they mentioned in a previous session. Only use when the current conversation's own context doesn't already answer it. Never surfaces another project's data.",
      inputSchema: z.object({ query: z.string() }),
      execute: async ({ query }) => {
        const result = await searchMemory(ctx.projectId, query, ctx.conversationId);
        return result;
      },
    }),

    add_brand_catalogue: tool({
      description:
        "Import a brand's discovered product catalogue into the active project's catalogue in controlled batches. Use when the user asks to add all products from a brand, import its catalogue, or get everything from its website. The result reports actual discovered, added, duplicate and failed counts; never claim the whole catalogue was added when work remains.",
      inputSchema: z.object({
        brandUrl: z
          .string()
          .describe("The brand's homepage or main website URL, e.g. https://pianca.com"),
        brandName: z
          .string()
          .describe("The brand's display name, e.g. Pianca"),
      }),
      execute: async ({ brandUrl, brandName }) => {
        const triage = await triageLink(ctx.projectId, brandUrl).catch(() => null);
        if (triage?.kind === "choice" && !isImportable(triage.pageType)) {
          ctx.linkChoices.push(triage.choice);
          return {
            status: "not_imported",
            added: 0,
            message: `Nothing imported. This is ${triage.choice.pageLabel}, not one brand's catalogue. A card asks the user where to save it.`,
          };
        }
        const summary = await reconcileBulkSummary(ctx.projectId, await processBulkUrls(ctx.projectId, [brandUrl]));
        ctx.importReport = importReport(summary);
        const result = summary.results[0];
        return {
          brand: brandName,
          discovered: result?.discovered?.length ?? 0,
          added: summary.counts.productsAdded,
          duplicates: summary.counts.duplicates,
          failed: summary.counts.failed,
          remaining: result?.pendingProducts ?? 0,
          message: result?.message ?? `No product pages were discovered for ${brandName}.`,
        };
      },
    }),
  };
  // Brand-wide import writes many records without review, so the public demo does not offer it.
  if (process.env.DEMO_MODE === "true") {
    const { add_brand_catalogue: disabled, ...demoTools } = tools;
    void disabled;
    return demoTools as unknown as typeof tools;
  }
  return tools;
}
