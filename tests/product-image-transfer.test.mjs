import assert from "node:assert/strict";
import test from "node:test";
import {
  getBrandCatalogueImageCandidates,
  getProductImageUrl,
  getStoredBrandCatalogueImage,
} from "../lib/productImages.ts";

test("keeps image candidates distinct across products from different brands", () => {
  const pianca = getBrandCatalogueImageCandidates({
    primary_image_url: "https://cdn.pianca.example/levante-main.jpg",
    images: ["https://cdn.pianca.example/levante-main.jpg", "https://cdn.pianca.example/levante-side.jpg"],
  });
  const ditre = getBrandCatalogueImageCandidates({
    primary_image_url: "https://cdn.ditre.example/sofa-main.jpg",
    images: ["https://cdn.ditre.example/sofa-main.jpg"],
  });

  assert.deepEqual(pianca, [
    "https://cdn.pianca.example/levante-main.jpg",
    "https://cdn.pianca.example/levante-side.jpg",
  ]);
  assert.deepEqual(ditre, ["https://cdn.ditre.example/sofa-main.jpg"]);
});

test("uses a primary image URL even when the image list is empty", () => {
  assert.deepEqual(
    getBrandCatalogueImageCandidates({ primary_image_url: "https://cdn.example/product.webp", images: [] }),
    ["https://cdn.example/product.webp"],
  );
});

test("preserves durable storage references only when both path and public URL exist", () => {
  assert.deepEqual(
    getStoredBrandCatalogueImage({
      image_status: "stored",
      image_storage_path: "products/primary.jpg",
      image_public_url: "https://storage.example/products/primary.jpg",
    }),
    {
      storage_path: "products/primary.jpg",
      public_url: "https://storage.example/products/primary.jpg",
    },
  );
  assert.equal(getStoredBrandCatalogueImage({
    image_status: "stored",
    image_storage_path: null,
    image_public_url: "https://storage.example/products/primary.jpg",
  }), null);
});

test("renders a pending primary from its original URL and prefers stored images", () => {
  const pending = [{
    id: "image-pending",
    product_id: "product-1",
    original_url: "https://cdn.example/original.jpg",
    storage_path: null,
    public_url: null,
    is_primary: true,
    status: "pending",
  }];
  const stored = [{
    ...pending[0],
    original_url: "https://cdn.example/original.jpg",
    storage_path: "products/product-1.jpg",
    public_url: "https://storage.example/products/product-1.jpg",
    status: "stored",
  }];

  assert.equal(getProductImageUrl(pending), "https://cdn.example/original.jpg");
  assert.equal(getProductImageUrl(stored), "https://storage.example/products/product-1.jpg");
});
