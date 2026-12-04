import * as cheerio from "cheerio";
import type { ProductIdentityAttributes } from "@/lib/bulk/productIdentityResolution";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonRecord : null;
}

function textValue(value: unknown): string | null {
  if (typeof value === "string" || typeof value === "number") {
    const result = String(value).trim();
    return result || null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const result = textValue(item);
      if (result) return result;
    }
    return null;
  }
  const record = asRecord(value);
  if (!record) return null;
  return textValue(record.name) ?? textValue(record.value) ?? textValue(record["@id"]);
}

function nodeTypes(node: JsonRecord): string[] {
  const raw = node["@type"];
  return (Array.isArray(raw) ? raw : [raw])
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.split(/[\/#]/).pop()?.toLowerCase() ?? "");
}

function structuredNodes(input: unknown[]): JsonRecord[] {
  const result: JsonRecord[] = [];
  const visit = (value: unknown) => {
    const record = asRecord(value);
    if (!record) {
      if (Array.isArray(value)) value.forEach(visit);
      return;
    }
    result.push(record);
    for (const key of ["@graph", "@included", "hasVariant", "isVariantOf", "mainEntity"]) {
      const nested = record[key];
      if (Array.isArray(nested)) nested.forEach(visit);
      else if (nested && typeof nested === "object") visit(nested);
    }
  };
  input.forEach(visit);
  return result;
}

function addIdentifier(
  identifiers: Record<string, string | string[]>,
  type: string,
  value: string | null,
): void {
  if (!value) return;
  const existing = identifiers[type];
  if (!existing) identifiers[type] = value;
  else if (Array.isArray(existing)) {
    if (!existing.includes(value)) existing.push(value);
  } else if (existing !== value) {
    identifiers[type] = [existing, value];
  }
}

function dimensionsFrom(node: JsonRecord): Record<string, string> | undefined {
  const dimensions: Record<string, string> = {};
  for (const key of ["width", "height", "depth", "weight"]) {
    const raw = asRecord(node[key]);
    const value = raw?.value ?? node[key];
    if (value === undefined || value === null) continue;
    const unit = textValue(raw?.unitText) ?? textValue(raw?.unitCode);
    dimensions[key] = [String(value).trim(), unit].filter(Boolean).join(" ");
  }
  return Object.keys(dimensions).length ? dimensions : undefined;
}

function variantAttributesFrom(node: JsonRecord): Record<string, string | string[]> {
  const result: Record<string, string | string[]> = {};
  for (const key of ["color", "size", "material", "pattern", "configuration", "style"]) {
    const value = textValue(node[key]);
    if (value) result[key] = value;
  }
  return result;
}

function collectMetaIdentifiers(html: string, identifiers: Record<string, string | string[]>): void {
  const $ = cheerio.load(html);
  const selectors: Record<string, string[]> = {
    sku: ['meta[itemprop="sku"]', 'meta[property="product:retailer_item_id"]', 'meta[name="sku"]'],
    mpn: ['meta[itemprop="mpn"]', 'meta[name="mpn"]'],
    gtin: ['meta[itemprop="gtin"]', 'meta[name="gtin"]'],
    gtin8: ['meta[itemprop="gtin8"]'],
    gtin12: ['meta[itemprop="gtin12"]'],
    gtin13: ['meta[itemprop="gtin13"]'],
    gtin14: ['meta[itemprop="gtin14"]'],
    productid: ['meta[itemprop="productID"]', 'meta[name="product_id"]'],
  };
  for (const [type, selectorList] of Object.entries(selectors)) {
    for (const selector of selectorList) {
      const value = $(selector).first().attr("content") ?? $(selector).first().attr("value");
      if (value?.trim()) {
        addIdentifier(identifiers, type, value.trim());
        break;
      }
    }
  }
}

export function extractStructuredProductIdentity(
  jsonLd: unknown[],
  html: string,
  baseUrl: string,
): ProductIdentityAttributes {
  const nodes = structuredNodes(jsonLd);
  const product = nodes.find((node) => nodeTypes(node).some((type) =>
    ["product", "individualproduct", "productmodel"].includes(type))) ?? {};
  const group = nodes.find((node) => nodeTypes(node).includes("productgroup")) ?? {};
  const identifiers: Record<string, string | string[]> = {};

  for (const type of ["sku", "mpn", "gtin", "gtin8", "gtin12", "gtin13", "gtin14", "productID", "serialNumber"]) {
    addIdentifier(identifiers, type.toLowerCase(), textValue(product[type]));
  }
  const additional = Array.isArray(product.additionalProperty) ? product.additionalProperty : [product.additionalProperty];
  for (const item of additional) {
    const property = asRecord(item);
    const key = textValue(property?.propertyID) ?? textValue(property?.name);
    const value = textValue(property?.value);
    if (key && value && /sku|mpn|gtin|ean|upc|product.?id|manufacturer.?id/i.test(key)) {
      addIdentifier(identifiers, key.toLowerCase().replace(/[^a-z0-9]/g, ""), value);
    }
  }
  collectMetaIdentifiers(html, identifiers);

  const linkedProductGroup = asRecord(product.isVariantOf);
  const groupId =
    textValue(product.productGroupID) ??
    textValue(linkedProductGroup?.productGroupID) ??
    textValue(linkedProductGroup?.["@id"]) ??
    textValue(group.productGroupID) ??
    textValue(group["@id"]);
  const modelName = textValue(product.model) ?? textValue(product.modelNumber);
  const collectionName = textValue(product.isPartOf) ?? textValue(product.collection);
  const brandName = textValue(product.brand) ?? textValue(product.manufacturer);
  const designerName = textValue(product.creator) ?? textValue(product.designer);
  const productType = textValue(product.category) ?? textValue(product.additionalType);
  const materials = textValue(product.material);
  const dimensions = dimensionsFrom(product);
  const variantAttributes = variantAttributesFrom(product);
  if (groupId) variantAttributes.productGroupId = groupId;

  const alternateUrls = new Set<string>();
  const $ = cheerio.load(html);
  $('link[rel~="alternate"][hreflang][href]').each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    try {
      alternateUrls.add(new URL(href, baseUrl).toString());
    } catch {
      return;
    }
  });

  return {
    identifiers,
    modelName,
    productGroupId: groupId,
    collectionName,
    brandName,
    designerName,
    productType,
    dimensions,
    materials,
    variantAttributes,
    alternateUrls: [...alternateUrls],
  };
}
