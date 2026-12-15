import { defineConfig } from "astro/config";
import node from "@astrojs/node";
import tailwindcss from "@tailwindcss/vite";

// The archive is rendered per-request from PostgreSQL, not at build time:
// publishing happens when the pipeline inserts a row, and a rebuild is not
// part of that path. `output: 'static'` is Astro 5+'s name for hybrid; every
// data-dependent route opts out with `export const prerender = false`.
export default defineConfig({
  // Build-time origin used by the two prerendered Markdown pages. Every
  // dynamic page derives canonical/RSS/sitemap URLs from the request's own
  // origin.
  site: "https://galnet.cn",

  output: "static",
  adapter: node({ mode: "standalone" }),
  vite: {
    plugins: [tailwindcss()],
    // Vite's SSR build externalises packages by default, which would require
    // shipping node_modules with the function. Bundle the two runtime data
    // libraries into the server chunks instead.
    ssr: { noExternal: ["linkedom", "@astrojs/rss"] },
  },
  // Slugs are ASCII and dates are numeric, so there is no trailing-slash
  // ambiguity worth preserving.
  trailingSlash: "ignore",
  // Behind CloudBase's gateway the upstream Host is the environment's gateway
  // domain (and later the custom domain); without this list @astrojs/node falls
  // back to localhost:9000 for Astro.url.origin, which breaks canonical,
  // RSS/sitemap/robots and image URLs. Keep localhost for local runs.
  security: {
    allowedDomains: [
      { hostname: "galnet.cn", protocol: "https" },
      { hostname: "www.galnet.cn", protocol: "https" },
      { hostname: "galnet.enita.cn", protocol: "https" },
      { hostname: "**.tcloudbase.com", protocol: "https" },
      { hostname: "localhost" },
      { hostname: "127.0.0.1" },
    ],
  },
});
