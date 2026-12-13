/**
 * Cloudflare Worker configuration.
 *
 * @astrojs/cloudflare 15 no longer reads wrangler.jsonc — the Vite-based
 * plugin takes over bindings and the entrypoint, so this file is the single
 * source of truth for the deployed Worker. Astro provides the entrypoint
 * itself; only bindings and compatibility settings are declared here.
 *
 * The D1 `id` is filled in after `wrangler d1 create galnet`. Before that,
 * local development works without it (see the dev override below), and a
 * deploy fails loudly rather than silently creating a fresh empty database.
 */
import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  worker: {
    name: "galnet-cn",
    compatibilityDate: "2026-12-13",
    // Intl.Segmenter is used by scripts/import.ts at build time, not at
    // runtime, but nodejs_compat is still required for the adapter's own
    // Node built-in use during SSR.
    compatibilityFlags: ["nodejs_compat"],

    observability: { enabled: true },

    env: {
      DB: bindings.d1({
        name: "galnet",
        // Local development uses the emulated D1 that `wrangler d1 execute
        // --local` writes to; the id is only needed for deploys.
        id: process.env.GALNET_D1_ID || undefined,
      }),
      IMAGES: bindings.r2({
        name: "galnet-images",
      }),
    },
  },
});
