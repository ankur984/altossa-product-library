import { extractProductFromUrl } from "@/lib/extraction";
import { findDuplicateProduct } from "@/lib/catalog";
import { logActivity } from "@/lib/products";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { createToken, readToken } from "@/lib/approvalToken";
import { reviewFlags } from "@/lib/reviewFlags";
import { assertPublicUrl, BlockedUrlError } from "@/lib/netGuard";
import type { ExtractedProductData, ProductProposal } from "@/lib/types";

export interface ProposalPayload {
  projectId: string;
  url: string;
  data: ExtractedProductData;
}

export type ProposalResult = { ok: true; proposal: ProductProposal } | { ok: false; message: string };

function secret(): string {
  const value = process.env.APPROVAL_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!value) throw new Error("APPROVAL_SECRET is not configured.");
  return value;
}

export function readProposal(token: string): ProposalPayload | null {
  return readToken<ProposalPayload>(token, secret());
}

/** Reads a product page and checks for duplicates. Writes nothing to the catalogue. */
export async function proposeProduct(projectId: string, url: string, brandName?: string | null): Promise<ProposalResult> {
  try {
    await assertPublicUrl(url);
    if (new URL(url).pathname.replace(/\/+$/, "") === "") {
      return { ok: false, message: `${url} is a home page, not a product page. Paste a direct product link.` };
    }
    const extracted = await extractProductFromUrl(url);
    const data = brandName ? { ...extracted, brandName } : extracted;
    if (!data.name.trim()) return { ok: false, message: `No specific product found on ${url}.` };

    let brandId: string | null = null;
    if (data.brandName) {
      const { data: brands } = await getSupabaseAdmin()
        .from("brands")
        .select("id")
        .ilike("name", data.brandName.replace(/[%_\\]/g, "\\$&"))
        .limit(1);
      brandId = (brands?.[0]?.id as string | undefined) ?? null;
    }
    const duplicate = await findDuplicateProduct({
      projectId,
      sourceUrl: url,
      canonicalUrl: data.canonicalUrl,
      name: data.name,
      brandId,
      brandName: data.brandName,
      designerName: data.designerName,
      categoryName: data.categoryHint,
      description: data.description,
      materials: data.materials,
      dimensions: data.dimensions,
      identityAttributes: data.identityAttributes,
      imageUrls: data.imageUrls,
    });
    const flags = reviewFlags(data);
    if (duplicate?.decision === "auto_merge") flags.unshift("Already in the catalogue - approving will not create a copy");
    else if (duplicate) flags.unshift("Looks similar to a saved product - check before approving");

    return {
      ok: true,
      proposal: {
        token: createToken<ProposalPayload>({ projectId, url, data }, secret()),
        url,
        name: data.name,
        brandName: data.brandName,
        category: data.categoryHint,
        imageUrl: data.imageUrls[0] ?? null,
        flags,
      },
    };
  } catch (error) {
    console.error("proposal failed", error);
    const message = error instanceof BlockedUrlError
      ? "That address is not allowed. Paste a public product page."
      : `Couldn't read ${url}. Nothing was saved - please check the link or add it manually.`;
    await logActivity("proposal_failed", "product", undefined, { project_id: projectId, source_url: url }).catch(() => {});
    return { ok: false, message };
  }
}
