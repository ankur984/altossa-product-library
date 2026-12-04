import assert from "node:assert/strict";
import test from "node:test";
import {
  extractCanonicalBrandName,
  resolveCanonicalBrandName,
} from "../lib/brandIdentity.ts";

function signals({ url, title = null, html = "", links = [], jsonLd = [] }) {
  return {
    html,
    finalUrl: url,
    title,
    metaDescription: null,
    canonicalUrl: null,
    alternateUrls: [],
    ogImages: [],
    galleryImages: [],
    jsonLd,
    jsonLdTypes: [],
    links,
    textSnippet: "",
    byline: { brandName: null, designerName: null },
  };
}

test("resolves the official brand from its About page instead of the homepage tagline", async () => {
  const homepageUrl = "https://gianfrancoferrehome.com/";
  const aboutUrl = "https://gianfrancoferrehome.com/about/the-brand";
  const homepage = signals({
    url: homepageUrl,
    title: "Heritage, elegance, and emotion",
    html: `
      <html><head>
        <meta property="og:site_name" content="Gianfranco Ferre Home">
        <title>Heritage, elegance, and emotion</title>
      </head></html>`,
    links: [{ href: aboutUrl, text: "The Brand" }],
    jsonLd: [{ "@type": "Organization", name: "Gianfranco Ferre Home" }],
  });
  const about = signals({
    url: aboutUrl,
    title: "The Brand | Gianfranco Ferré Home",
    html: "<main><h1>Gianfranco Ferré Home</h1></main>",
  });
  const fetchedUrls = [];

  const brandName = await resolveCanonicalBrandName(homepageUrl, homepage, async (url) => {
    fetchedUrls.push(url);
    return url === aboutUrl ? about : null;
  });

  assert.equal(brandName, "Gianfranco Ferré Home");
  assert.ok(fetchedUrls.includes(aboutUrl));
});

test("prefers official organization metadata and logo identity over collection titles", () => {
  const url = "https://www.ditreitalia.com/";
  const homepage = signals({
    url,
    title: "Sofas and Sectional Sofas | Ditre Italia",
    html: `
      <html><head>
        <meta property="og:site_name" content="Ditre Italia">
        <title>Sofas and Sectional Sofas | Ditre Italia</title>
      </head>
      <body><header><img class="site-logo" alt="Ditre Italia"></header></body></html>`,
    jsonLd: [{ "@type": "Organization", name: "Ditre Italia" }],
  });

  assert.equal(extractCanonicalBrandName(url, homepage), "Ditre Italia");
});
