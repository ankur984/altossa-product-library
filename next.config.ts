import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // playwright-core reads files such as browsers.json at run time, which file
  // tracing misses; without them the API routes crash on a hosted deployment.
  outputFileTracingIncludes: {
    "/api/**": ["./node_modules/playwright-core/**/*"],
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
