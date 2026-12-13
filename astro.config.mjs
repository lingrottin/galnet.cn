import { defineConfig } from "astro/config";
import cloudflare from "@astrojs/cloudflare";
import tailwindcss from "@tailwindcss/vite";

// The archive is rendered per-request from D1, not at build time: publishing
// happens when the pipeline inserts a row, and a rebuild is not part of that
// path. Article pages are still cheap because a published article never
// changes — see the cache headers in src/pages/article/[id].astro.
//
// `output: 'static'` is Astro 5+'s name for what used to be called hybrid; it
// means "prerender by default, opt out per route". Everything here opts out
// except the handful of pages that genuinely have no data dependency.
export default defineConfig({
  output: "static",
  adapter: cloudflare({
    // No image service: banners are already WebP at final size, and the R2
    // objects are content-addressed, so there is nothing to transform. Naming
    // the binding explicitly keeps the adapter from claiming "IMAGES" for
    // Cloudflare Images, which is a different product from our R2 bucket.
    imageService: undefined,
    imagesBindingName: "IMAGES_TRANSFORM",
  }),
  vite: {
    plugins: [tailwindcss()],
  },
  // Slugs are ASCII (derived from the Frontier URL) and dates are numeric, so
  // there is no trailing-slash ambiguity worth preserving.
  trailingSlash: "ignore",
});
