// Writes a link to the section the person chose.
import { saveInspirationUrl } from "@/lib/inspiration";
import { resolveBrandDetailed } from "@/lib/catalog";
import { logActivity } from "@/lib/products";
import { getSupabaseAdmin } from "@/lib/supabase/server";
import { directoryTag, type Destination } from "@/lib/linkKinds";
import type { LinkChoicePayload } from "@/lib/linkTriage";

export async function saveLinkChoice(
  choice: LinkChoicePayload,
  destination: Exclude<Destination, "catalogue">,
  name: string,
): Promise<{ ok: boolean; message: string }> {
  const { projectId, url, pageType, summary, location, craft } = choice;
  const log = (entity: string, id: string) =>
    logActivity("link_saved", entity, id, { project_id: projectId, source_url: url, destination });

  if (destination === "brands") {
    const brand = await resolveBrandDetailed(projectId, name, url);
    if (!brand) return { ok: false, message: "Couldn't save that brand." };
    if (summary) {
      await getSupabaseAdmin().from("brands").update({ description: summary }).eq("id", brand.id).is("description", null);
    }
    await log("brand", brand.id);
    return { ok: true, message: brand.created ? `Saved "${name}" to Brands.` : `"${name}" is already in Brands. It is linked to this project.` };
  }

  const toInspiration = destination === "inspiration";
  const result = await saveInspirationUrl(projectId, url, undefined, null, [directoryTag(pageType)], {
    title: name,
    caption: toInspiration ? summary : location,
    description: toInspiration ? summary : craft ?? summary,
    platform: toInspiration ? "other" : "manufacturer",
  });
  if (!result.inspiration) return { ok: false, message: result.message };
  const section = result.inspiration.platform === "manufacturer" ? "Manufacturers" : "Inspiration";
  await log("inspiration", result.inspiration.id);
  return {
    ok: true,
    message: result.status === "duplicate" ? `This link is already saved in ${section}.` : `Saved "${name}" to ${section}.`,
  };
}
