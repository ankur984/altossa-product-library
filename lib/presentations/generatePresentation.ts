import { guardedFetch } from "../netGuard.ts";
import PptxGenJS from "pptxgenjs";
import sharp from "sharp";

export interface PresentationProduct {
  id: string;
  name: string;
  source_url: string | null;
  category_name: string | null;
  brand_name: string | null;
  notes?: string | null;
  imageUrls: string[];
}

async function imageData(urls: string[]): Promise<string | null> {
  for (const url of [...new Set(urls.filter(isPublicImageUrl))].slice(0, 2)) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 6_000);
    try {
      const response = await guardedFetch(url, {
        signal: controller.signal,
        headers: { Accept: "image/avif,image/webp,image/png,image/jpeg,image/*;q=0.8" },
      });
      if (!response.ok || !response.headers.get("content-type")?.startsWith("image/")) continue;
      const bytes = Buffer.from(await response.arrayBuffer());
      if (bytes.length === 0 || bytes.length > 20 * 1024 * 1024) continue;
      const image = sharp(bytes).rotate();
      const metadata = await image.metadata();
      if (!metadata.width || !metadata.height) continue;
      const converted = metadata.hasAlpha
        ? await image.png().toBuffer({ resolveWithObject: true })
        : await image.jpeg({ quality: 90 }).toBuffer({ resolveWithObject: true });
      const dataType = metadata.hasAlpha ? "image/png" : "image/jpeg";
      return `data:${dataType};base64,${converted.data.toString("base64")}`;
    } catch {
      // An unavailable remote image should not block the rest of the deck.
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

function isPublicImageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return !(
      host === "localhost" ||
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host === "0.0.0.0" ||
      host === "::1" ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    );
  } catch {
    return false;
  }
}

async function mapWithConcurrency<T, R>(items: T[], concurrency: number, mapper: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index]);
    }
  }));
  return results;
}

export async function generatePresentation(products: PresentationProduct[]) {
  const pptx = new PptxGenJS();
  pptx.layout = "LAYOUT_WIDE";
  pptx.author = "Altossa Product Library";
  pptx.subject = "Product selection";
  pptx.title = "Altossa Product Library Selection";
  pptx.company = "Altossa";
  pptx.theme = { headFontFace: "Aptos Display", bodyFontFace: "Aptos" };

  let missingImages = 0;
  const imageDataByProduct = await mapWithConcurrency(products, 8, async (product) => imageData(product.imageUrls));
  for (const [index, product] of products.entries()) {
    const slide = pptx.addSlide();
    const notes = product.notes?.trim();
    const imageFrameHeight = notes ? 3.95 : 4.65;
    const imageMaxHeight = imageFrameHeight - 0.45;
    slide.background = { color: "FBFAF7" };
    slide.addText([product.category_name || "PRODUCT", product.brand_name].filter(Boolean).join("  ·  ").toUpperCase(), {
      x: 0.75, y: 0.35, w: 8.5, h: 0.3,
      fontFace: "Aptos", fontSize: 10, bold: true, charSpacing: 1.5, color: "8B7655",
      margin: 0,
    });
    slide.addShape(pptx.ShapeType.rect, {
      x: 0.75, y: 0.78, w: 11.83, h: imageFrameHeight,
      line: { color: "E8E3DA", width: 0.8 },
      fill: { color: "FFFFFF" },
    });

    const data = imageDataByProduct[index];
    if (data) {
      const base64 = data.slice(data.indexOf(",") + 1);
      const imageBuffer = Buffer.from(base64, "base64");
      const meta = await sharp(imageBuffer).metadata();
      const maxW = 11.3;
      const maxH = imageMaxHeight;
      const scale = Math.min(maxW / (meta.width ?? maxW), maxH / (meta.height ?? maxH));
      const width = (meta.width ?? maxW) * scale;
      const height = (meta.height ?? maxH) * scale;
      slide.addImage({ data, x: (13.333 - width) / 2, y: 0.78 + (imageFrameHeight - height) / 2, w: width, h: height });
    } else {
      missingImages++;
      slide.addText("Product image unavailable", {
        x: 1, y: 2.85, w: 11.3, h: 0.4,
        fontFace: "Aptos", fontSize: 14, color: "9A8F7E", align: "center", margin: 0,
      });
    }

    slide.addText(product.name, {
      x: 0.8, y: notes ? 4.89 : 5.68, w: 11.7, h: 0.45,
      fontFace: "Aptos Display", fontSize: 23, bold: true, color: "25221D", margin: 0,
      breakLine: false,
    });
    slide.addText(product.brand_name || "Brand not identified", {
      x: 0.8, y: notes ? 5.36 : 6.2, w: 11.7, h: 0.25,
      fontFace: "Aptos", fontSize: 12, color: "6F685D", margin: 0,
    });
    slide.addText(product.source_url || "Original product link unavailable", {
      x: 0.8, y: notes ? 5.72 : 6.58, w: 11.7, h: 0.25,
      fontFace: "Aptos", fontSize: 9, color: product.source_url ? "8B7655" : "9A8F7E",
      margin: 0,
      ...(product.source_url ? { hyperlink: { url: product.source_url, tooltip: "Open original product page" } } : {}),
    });
    if (notes) {
      slide.addShape(pptx.ShapeType.rect, {
        x: 0.75, y: 6.08, w: 11.83, h: 1.07,
        line: { color: "E4D8C4", width: 0.8 },
        fill: { color: "F3EEE4" },
      });
      slide.addShape(pptx.ShapeType.rect, {
        x: 0.75, y: 6.08, w: 0.06, h: 1.07,
        line: { color: "B08D57", transparency: 100 },
        fill: { color: "B08D57" },
      });
      slide.addText("CLIENT NOTE", {
        x: 0.98, y: 6.21, w: 11.3, h: 0.17,
        fontFace: "Aptos", fontSize: 9, bold: true, charSpacing: 1, color: "70583B", margin: 0,
      });
      slide.addText(notes, {
        x: 0.98, y: 6.43, w: 11.3, h: 0.65,
        fontFace: "Aptos", fontSize: 11, color: "352F27", margin: 0, valign: "top",
      });
    }
  }

  const output = await pptx.write({ outputType: "uint8array", compression: true });
  const bytes = output instanceof Uint8Array ? output : new Uint8Array(output as ArrayBuffer);
  return { bytes, missingImages };
}
