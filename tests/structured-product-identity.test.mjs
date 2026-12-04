import assert from "node:assert/strict";
import test from "node:test";
import { extractStructuredProductIdentity } from "../lib/structuredProductIdentity.ts";

test("extracts product identifiers, model, dimensions, variants, and alternate URLs from structured data", () => {
  const identity = extractStructuredProductIdentity(
    [{
      "@graph": [
        {
          "@type": "ProductGroup",
          "productGroupID": "LEVANTE-LOUNGE",
          "hasVariant": [{
            "@type": ["Product", "IndividualProduct"],
            "name": "Levante Lounge Armchair",
            "sku": "LEVANTE-01",
            "mpn": "LEVANTE-MODEL",
            "gtin13": "8001234567890",
            "model": "Levante Lounge",
            "category": "Armchairs",
            "material": "Walnut",
            "color": "Natural",
            "isVariantOf": { "@id": "#product-group", "productGroupID": "LEVANTE-LOUNGE" },
            "width": { "@type": "QuantitativeValue", "value": "92", "unitText": "cm" },
          }],
        },
      ],
    }],
    `<link rel="alternate" hreflang="it" href="/it/prodotti/levante-lounge/">
     <meta itemprop="productID" content="PIANCA-L-92">`,
    "https://pianca.com/en/products/levante-lounge/",
  );

  assert.equal(identity.identifiers?.sku, "LEVANTE-01");
  assert.equal(identity.identifiers?.mpn, "LEVANTE-MODEL");
  assert.equal(identity.identifiers?.gtin13, "8001234567890");
  assert.equal(identity.identifiers?.productid, "PIANCA-L-92");
  assert.equal(identity.modelName, "Levante Lounge");
  assert.equal(identity.productGroupId, "LEVANTE-LOUNGE");
  assert.deepEqual(identity.dimensions, { width: "92 cm" });
  assert.equal(identity.variantAttributes?.material, "Walnut");
  assert.deepEqual(identity.alternateUrls, ["https://pianca.com/it/prodotti/levante-lounge/"]);
});

test("keeps product identity fields empty when page structure has no product data", () => {
  const identity = extractStructuredProductIdentity(
    [{ "@type": "WebSite", "name": "Furniture Example" }],
    "<html><head></head><body>Catalog</body></html>",
    "https://example.com/",
  );
  assert.deepEqual(identity.identifiers, {});
  assert.equal(identity.modelName, null);
  assert.deepEqual(identity.alternateUrls, []);
});
